// Runs every labeled case through the production pipeline and fails if quality drops.
// Usage: CLOUDFLARE_ACCOUNT_ID=… CLOUDFLARE_API_TOKEN=… npm run eval
import { readFileSync, writeFileSync } from "node:fs";
import { DEFAULT_MODEL, type LlmEnv } from "../src/llm";
import { triageOnce } from "../src/pipeline";
import { fixIsRelevant, summarize, type CaseResult, type EvalCase } from "./score";

const MIN_ACCURACY = Number(process.env.EVAL_MIN_ACCURACY ?? 0.75);
const MIN_RELEVANCE = Number(process.env.EVAL_MIN_RELEVANCE ?? 0.6);

const { CLOUDFLARE_ACCOUNT_ID: account, CLOUDFLARE_API_TOKEN: token } = process.env;
if (!account || !token) {
  console.error("Set CLOUDFLARE_ACCOUNT_ID and CLOUDFLARE_API_TOKEN (a token with Workers AI access).");
  process.exit(2);
}

/** The `env.AI.run` surface the pipeline uses, backed by the Workers AI REST API. */
const env = {
  MODEL: process.env.MODEL,
  AI: {
    async run(model: string, input: unknown) {
      const url = `https://api.cloudflare.com/client/v4/accounts/${account}/ai/run/${model}`;
      for (let attempt = 1; ; attempt++) {
        const res = await fetch(url, {
          method: "POST",
          headers: { authorization: `Bearer ${token}` },
          body: JSON.stringify(input),
        });
        if (res.ok) return ((await res.json()) as { result: unknown }).result;
        if (attempt >= 3 || (res.status < 500 && res.status !== 429)) throw new Error(`Workers AI returned ${res.status}`);
        await new Promise((r) => setTimeout(r, attempt * 2000));
      }
    },
  },
} as unknown as LlmEnv;

const root = new URL("../", import.meta.url);
const read = (path: string) => readFileSync(new URL(path, root), "utf8");
const all = read("eval/cases.jsonl")
  .split("\n")
  .filter((l) => l.trim())
  .map((l) => JSON.parse(l) as EvalCase);
const cases = all.filter((c) => c.expected.category !== null);

const results: CaseResult[] = [];
for (const c of cases) {
  const expected = c.expected.category!;
  try {
    const { classification, fixes } = await triageOnce(env, read(c.log));
    const fixRelevant = c.expected.fixMentions.length ? fixIsRelevant(fixes, c.expected.fixMentions) : null;
    results.push({ id: c.id, expected, actual: classification.category, fixRelevant });
  } catch (err) {
    console.error(`${c.id}: ${err}`);
    results.push({ id: c.id, expected, actual: "ERROR", fixRelevant: c.expected.fixMentions.length ? false : null });
  }
  const r = results.at(-1)!;
  console.log(`${r.actual === expected ? "✓" : "✗"} ${c.id}: ${r.actual} (want ${expected}), fix relevant: ${r.fixRelevant ?? "n/a"}`);
}

const summary = summarize(results);
console.log(
  `\n${summary.cases} cases (${all.length - cases.length} unlabeled skipped), ` +
    `category ${(summary.categoryAccuracy * 100).toFixed(0)}% (min ${MIN_ACCURACY * 100}%), ` +
    `fix relevance ${(summary.fixRelevance * 100).toFixed(0)}% (min ${MIN_RELEVANCE * 100}%), ${summary.errors} errors`,
);
writeFileSync(new URL("eval/results.json", root), JSON.stringify({ model: env.MODEL ?? DEFAULT_MODEL, summary, results }, null, 2));

const passed = summary.cases > 0 && summary.categoryAccuracy >= MIN_ACCURACY && summary.fixRelevance >= MIN_RELEVANCE;
process.exit(passed ? 0 : 1);
