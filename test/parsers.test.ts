import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import { fingerprint } from "../src/fingerprint";
import { parseBuildReport, prepareLog, type BuildReport } from "../src/parsers";

const read = (path: string) => readFileSync(new URL(path, import.meta.url), "utf8");
const bep = read("./fixtures/bazel-bep.ndjson"); // real `bazel test` output, paths and names sanitized
const scan = read("./fixtures/develocity-build.json"); // hand-written from the 2026.4 API spec
const failures = read("./fixtures/develocity-failures.json");

const get = (r: BuildReport, namespace: string, name: string) =>
  r.variables.find((v) => v.namespace === namespace && v.name === name);
const events = (...list: object[]) => list.map((e) => JSON.stringify(e)).join("\n");

describe("Bazel BEP", () => {
  const r = parseBuildReport(bep)!;

  it("reads the result, command and failures", () => {
    expect(r).toMatchObject({ tool: "bazel", status: "failed", exitCode: 1, command: "test //..." });
    expect(r.failures).toContainEqual(expect.objectContaining({ kind: "action", subject: "//:broken", type: "Genrule", exitCode: 3 }));
    expect(r.failures).toContainEqual(expect.objectContaining({ kind: "test", subject: "//:fail_test", type: "FAILED" }));
    expect(r.failures.filter((f) => f.subject === "//:broken")).toHaveLength(1); // not repeated as a target failure
    expect(r.failures.some((f) => f.subject.includes("pass_test"))).toBe(false);
    expect(r.failures.find((f) => f.subject === "//:fail_test")?.message).toBe("assertion failed: expected 1 got 2");
  });

  it("collects every kind of user-defined variable under its own namespace", () => {
    expect(get(r, "define", "variant")).toMatchObject({ values: ["release", "debug"], value: "debug", explicit: true });
    expect(get(r, "define", "empty")?.value).toBe("");
    expect(get(r, "build_flag", "//:flavor")?.value).toBe("spicy");
    expect(get(r, "build_metadata", "TEAM")?.values).toEqual(["payments"]);
    expect(get(r, "build_metadata", "ROLE")?.values).toEqual(["CI"]);
    expect(get(r, "workspace_status", "BUILD_HOST_ROLE")?.value).toBe("ci runner two");
    expect(get(r, "action_env", "CUSTOM_MODE")?.value).toBe("fast");
    expect(get(r, "test_env", "API_TOKEN")).toBeDefined();
    expect(get(r, "option", "keep_going")?.value).toBe("true");
    expect(get(r, "make_variable[darwin_arm64-fastbuild]", "variant")?.value).toBe("debug");
  });

  it("never lets secrets or the shell environment through", () => {
    const everything = JSON.stringify(r) + prepareLog(bep);
    for (const secret of ["hunter2", "supersecretvalue"]) expect(everything).not.toContain(secret);
    expect(r.variables.filter((v) => v.namespace === "client_env").every((v) => ["<hidden>", "<redacted>"].includes(v.value))).toBe(true);
    expect(prepareLog(bep)).not.toContain("client_env:");
  });

  it("treats omitted protobuf defaults correctly", () => {
    const ok = parseBuildReport(events({ id: { buildFinished: {} }, finished: { exitCode: { name: "SUCCESS" } } }))!;
    expect(ok).toMatchObject({ status: "success", exitCode: 0 });
    const failed = parseBuildReport(events({ id: { actionCompleted: { label: "//a" } }, action: {} }))!;
    expect(failed.failures).toHaveLength(1); // `success` absent means false
  });

  it("survives truncation and unknown or aborted events", () => {
    const cut = parseBuildReport(
      events(
        { id: { started: {} }, started: { command: "build" } },
        { id: { brandNewThing: {} }, brandNew: {} },
        { id: { targetCompleted: { label: "//x" } }, aborted: { reason: "ANALYSIS_FAILURE", description: "no such target" } },
      ) + '\n{"id": {"progress',
    )!;
    expect(cut.status).toBe("incomplete");
    expect(cut.failures[0]).toMatchObject({ kind: "aborted", subject: "//x" });
    expect(cut.warnings.join()).toMatch(/brandNewThing.*|unreadable line/);
  });

  it("gives the same failure the same fingerprint across invocations", async () => {
    const again = bep.replaceAll(/\d+\.\d+s\b/g, "99.9s").replaceAll("1798759", "1888888").replaceAll("/tmp/bazel/", "/tmp/elsewhere/");
    expect((await fingerprint(prepareLog(again))).fingerprint).toBe((await fingerprint(prepareLog(bep))).fingerprint);
  });
});

describe("Gradle Build Scan (Develocity API)", () => {
  const r = parseBuildReport(`[${scan},${failures}]`)!;

  it("merges models and failures", () => {
    expect(r).toMatchObject({ tool: "gradle", status: "failed", toolVersion: "9.2.0", command: "clean check", durationMs: 84000 });
    const tasks = r.failures.filter((f) => f.kind === "task");
    expect(tasks).toHaveLength(1); // reported by two models, listed once
    expect(tasks[0]).toMatchObject({ subject: ":app:test", type: "Test", message: expect.stringContaining("OutOfMemoryError") });
    expect(r.failures.find((f) => f.kind === "test")?.subject).toBe(":app:test shop.PayTest.charges");
    expect(r.cache).toContain("remote build cache: enabled, DISABLED DUE TO ERROR");
    expect(r.warnings.join()).toContain("model not captured");
  });

  it("keeps custom values, repeats, defaults and options it has never heard of", () => {
    expect(get(r, "value", "Git branch")?.value).toBe("feature/pay");
    expect(get(r, "value", "shard")?.values).toEqual(["1", "2"]);
    expect(get(r, "value", "__proto__")?.value).toBe("odd but legal");
    expect(get(r, "tag", "nightly")).toBeDefined();
    expect(get(r, "build_option", "buildCacheEnabled")?.value).toBe("false");
    expect(get(r, "build_option", "aFutureOption")?.value).toBe("on");
    expect(get(r, "value", "deployToken")?.value).toBe("<redacted>");
  });

  it("accepts a single endpoint response or one document per line", () => {
    const model = JSON.stringify(JSON.parse(scan).models.gradleAttributes.model);
    expect(parseBuildReport(model)?.command).toBe("clean check");
    expect(parseBuildReport(`${model}\n${JSON.stringify(JSON.parse(failures))}`)?.failures).toHaveLength(2);
  });
});

describe("plain text and unrelated JSON", () => {
  it("passes through untouched", () => {
    for (const input of ["BUILD FAILED\nwhy?", '{"name":"package"}', "[INFO] maven output", "{not json"]) {
      expect(parseBuildReport(input)).toBeNull();
      expect(prepareLog(input)).toBe(input);
    }
  });
});
