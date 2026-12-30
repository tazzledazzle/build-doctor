import { describe, expect, it } from "vitest";
import { readFileSync } from "node:fs";
import { chunkLog, selectChunks } from "../src/chunk";
import { fingerprint, normalizeLine } from "../src/fingerprint";
import { looksLikeLog } from "../src/session-heuristics";

const sample = (name: string) => readFileSync(new URL(`../samples/${name}.txt`, import.meta.url), "utf8");

describe("normalizeLine", () => {
  it("strips timestamps, hashes and runner paths so the same failure hashes the same", () => {
    const a = normalizeLine("2026-12-29T18:02:25.807Z error at /home/runner/work/acme/acme/x.kt:12 digest 3fa9c1e");
    const b = normalizeLine("2027-01-02T04:11:00.001Z error at /home/runner/work/other/other/x.kt:99 digest 81b24d7");
    expect(a).toBe(b);
  });
});

describe("fingerprint", () => {
  it("is stable across runs with different timestamps", async () => {
    const log = sample("gradle-dependency-conflict");
    const shifted = log.replaceAll("2026-12-29", "2027-03-14");
    expect((await fingerprint(log)).fingerprint).toBe((await fingerprint(shifted)).fingerprint);
  });
  it("differs between different failures", async () => {
    const a = await fingerprint(sample("flaky-test"));
    const b = await fingerprint(sample("gradle-oom-killed"));
    expect(a.fingerprint).not.toBe(b.fingerprint);
  });
});

describe("chunking", () => {
  it("splits big logs and keeps head, tail and error-dense chunks", () => {
    const noise = Array.from({ length: 4000 }, (_, i) => `line ${i} routine output`).join("\n");
    const big = `${noise}\nERROR: boom\n${noise}\n${noise}\nBUILD FAILED`;
    const chunks = selectChunks(chunkLog(big, 4000), 4);
    expect(chunks.length).toBeLessThanOrEqual(4);
    expect(chunks[0]).toContain("line 0 ");
    expect(chunks.at(-1)).toContain("BUILD FAILED");
    expect(chunks.join("\n")).toContain("ERROR: boom");
  });
});

describe("looksLikeLog", () => {
  it("treats the samples as logs and short questions as chat", () => {
    expect(looksLikeLog(sample("flaky-test"))).toBe(true);
    expect(looksLikeLog("why did you pick OOM?")).toBe(false);
  });
});
