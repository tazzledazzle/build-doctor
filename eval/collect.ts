// Pulls real failed runs from a GitHub repo into the corpus, unlabeled. Needs `gh auth login`.
// Usage: npm run eval:collect -- owner/repo [limit]
import { execFileSync } from "node:child_process";
import { appendFileSync, existsSync, writeFileSync } from "node:fs";
import { redact } from "../src/redact";

const [repo, limit = "20"] = process.argv.slice(2).filter((a) => a !== "--");
if (!repo || !/^[\w.-]+\/[\w.-]+$/.test(repo)) {
  console.error("Usage: npm run eval:collect -- owner/repo [limit]");
  process.exit(2);
}

const gh = (...args: string[]) => execFileSync("gh", args, { encoding: "utf8", maxBuffer: 64 * 1024 * 1024 });
const root = new URL("../", import.meta.url);
const runs = JSON.parse(
  gh("run", "list", "-R", repo, "--status", "failure", "--limit", limit, "--json", "databaseId"),
) as { databaseId: number }[];

let added = 0;
for (const { databaseId } of runs) {
  const id = `${repo.replace("/", "-")}-${databaseId}`;
  const path = `eval/logs/${id}.txt`;
  if (existsSync(new URL(path, root))) continue;
  try {
    const log = gh("run", "view", String(databaseId), "-R", repo, "--log-failed").slice(-200_000);
    if (!log.trim()) continue;
    writeFileSync(new URL(path, root), redact(log));
    const entry = { id, source: "real", log: path, expected: { category: null, fixMentions: [] } };
    appendFileSync(new URL("eval/cases.jsonl", root), `${JSON.stringify(entry)}\n`);
    added++;
  } catch (err) {
    console.warn(`skipped run ${databaseId}: ${(err as Error).message.split("\n")[0]}`); // logs expire
  }
}
console.log(`Added ${added} unlabeled case(s). Review each log for secrets, then set category and fixMentions.`);
