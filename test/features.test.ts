import { createHmac, generateKeyPairSync, createVerify } from "node:crypto";
import { describe, expect, it } from "vitest";
import { redact } from "../eval/redact";
import { fixIsRelevant, summarize } from "../eval/score";
import { inert, renderComment } from "../src/comment";
import { appJwt, verifySignature } from "../src/github";
import { MIN_SCORE, recallSimilar } from "../src/recall";
import type { Env, TriageResult } from "../src/types";
import { handleGithubWebhook } from "../src/webhook";

const sign = (body: string) => `sha256=${createHmac("sha256", "s3cret").update(body).digest("hex")}`;

describe("eval scoring", () => {
  const fixes = [{ title: "Raise heap", steps: ["Set -Xmx4g"], risk: "low" as const }];
  it("requires one term from every group", () => {
    expect(fixIsRelevant(fixes, [["xmx", "heap"]])).toBe(true);
    expect(fixIsRelevant(fixes, [["xmx"], ["workers"]])).toBe(false);
  });
  it("counts errors as misses and ignores cases without fix terms", () => {
    const s = summarize([
      { id: "a", expected: "X", actual: "X", fixRelevant: true },
      { id: "b", expected: "X", actual: "ERROR", fixRelevant: null },
    ]);
    expect(s).toMatchObject({ categoryAccuracy: 0.5, fixRelevance: 1, errors: 1 });
  });
  it("redacts common secrets", () => {
    const out = redact("token=abc123 Authorization: Bearer xyz ghp_aaaaaaaaaaaaaaaaaaaaaaaa a@b.com https://u:p@host");
    for (const secret of ["abc123", "xyz", "ghp_", "a@b.com", "u:p@"]) expect(out).not.toContain(secret);
  });
});

describe("GitHub auth", () => {
  it("accepts only a correct webhook signature", async () => {
    expect(await verifySignature("s3cret", "{}", sign("{}"))).toBe(true);
    expect(await verifySignature("s3cret", "{ }", sign("{}"))).toBe(false);
    expect(await verifySignature("s3cret", "{}", null)).toBe(false);
  });

  it.each(["pkcs1", "pkcs8"] as const)("signs an app JWT with a %s key", async (type) => {
    const { privateKey, publicKey } = generateKeyPairSync("rsa", {
      modulusLength: 2048,
      privateKeyEncoding: { type, format: "pem" },
      publicKeyEncoding: { type: "spki", format: "pem" },
    });
    const [h, p, s] = (await appJwt("42", privateKey as string, 1000)).split(".");
    expect(createVerify("RSA-SHA256").update(`${h}.${p}`).verify(publicKey as string, s, "base64url")).toBe(true);
    expect(JSON.parse(Buffer.from(p, "base64url").toString())).toEqual({ iat: 940, exp: 1540, iss: "42" });
  });
});

describe("webhook", () => {
  const event = {
    action: "completed",
    installation: { id: 7 },
    repository: { id: 99, name: "shop", owner: { login: "acme" } },
    workflow_run: {
      id: 5,
      run_attempt: 2,
      conclusion: "failure",
      html_url: "https://github.com/acme/shop/actions/runs/5",
      pull_requests: [{ number: 12, base: { repo: { id: 99 } } }],
    },
  };
  const deliver = async (payload: object, signature?: string, create = async (_: any) => {}) => {
    const body = JSON.stringify(payload);
    const env = { GITHUB_WEBHOOK_SECRET: "s3cret", TRIAGE_WORKFLOW: { create } } as unknown as Env;
    const request = new Request("https://x/api/github/webhook", {
      method: "POST",
      body,
      headers: { "x-github-event": "workflow_run", "x-hub-signature-256": signature ?? sign(body) },
    });
    return handleGithubWebhook(request, env);
  };

  it("starts a repo-scoped run with a deterministic id", async () => {
    let created: any;
    const res = await deliver(event, undefined, async (o) => void (created = o));
    expect(res.status).toBe(202);
    expect(created.id).toBe("gh-99-5-2");
    expect(created.params).toMatchObject({ scope: "gh:99", github: { prNumber: 12 } });
  });
  it("rejects bad signatures, ignores successes and tolerates redelivery", async () => {
    expect((await deliver(event, sign("other"))).status).toBe(401);
    const ok = { ...event, workflow_run: { ...event.workflow_run, conclusion: "success" } };
    expect((await deliver(ok)).status).toBe(200);
    const dup = await deliver(event, undefined, async () => {
      throw new Error("(instance.already_exists)");
    });
    expect(await dup.json()).toEqual({ duplicate: "gh-99-5-2" });
  });
});

describe("PR comment", () => {
  it("neutralizes mentions, links and HTML from the log", () => {
    const out = inert("@team see [x](https://evil.test) <img> #12 www.evil.test");
    for (const live of ["@team", "https://", "#12", "www.e"]) expect(out).not.toContain(live);
    for (const unescaped of [/(^|[^\\])\]\(/, /(^|[^\\])<img/]) expect(out).not.toMatch(unescaped);
  });
  it("keeps evidence inside its code fence", () => {
    const result = {
      classification: { category: "UNKNOWN", confidence: 0.5, rootCause: "r", evidence: ["``` @team"] },
      fixes: [],
      similar: [],
      selfCheck: { passed: true },
    } as unknown as TriageResult;
    expect(renderComment(result, "https://github.com/a/b")).toContain("````text\n``` @team\n````");
  });
});

describe("semantic recall", () => {
  const row = (fingerprint: string) => ({ fingerprint, category: "C", rootCause: "r", fixSummary: "f", seenCount: 1 });
  const fakeEnv = (vectorize: unknown, scopes: unknown[] = []) =>
    ({
      AI: { run: async () => ({ data: [[0.1]] }) },
      VECTORIZE: vectorize,
      DB: {
        prepare: (sql: string) => ({
          bind: (scope: string, fp: string) => {
            scopes.push(scope);
            return {
              all: async () => ({ results: sql.includes("category =") ? [row("cat")] : [] }),
              first: async () => row(fp),
            };
          },
        }),
      },
    }) as unknown as Env;

  it("keeps close neighbours, drops weak ones and self, and stays in scope", async () => {
    const scopes: unknown[] = [];
    const matches = [
      { score: 0.99, metadata: { fingerprint: "me" } },
      { score: MIN_SCORE, metadata: { fingerprint: "near" } },
      { score: MIN_SCORE - 0.01, metadata: { fingerprint: "far" } },
    ];
    const env = fakeEnv({ query: async () => ({ matches }) }, scopes);
    const { similar } = await recallSimilar(env, "gh:1", "me", ["error"], "C");
    expect(similar.map((s) => [s.fingerprint, s.match])).toEqual([["near", "semantic"]]);
    expect(new Set(scopes)).toEqual(new Set(["gh:1"]));
  });
  it("falls back to category matches when Vectorize fails", async () => {
    const env = fakeEnv({
      query: async () => {
        throw new Error("down");
      },
    });
    const { similar, note } = await recallSimilar(env, "public", "me", ["error"], "C");
    expect(similar.map((s) => s.match)).toEqual(["category"]);
    expect(note).toContain("unavailable");
  });
});
