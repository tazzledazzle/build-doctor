// Parses Bazel's Build Event Protocol as written by --build_event_json_file (one JSON event per line).
// Proto3 JSON omits default values: a missing `success` means false and a missing `code` means 0.
import { arr, clip, num, obj, ReportBuilder, str, tail, type BuildReport } from "./report";

/** Repeatable KEY=VALUE flags that carry user-defined variables. Any other flag lands in "option". */
const KEY_VALUE_FLAGS: Record<string, string> = {
  define: "define",
  build_metadata: "build_metadata",
  action_env: "action_env",
  host_action_env: "host_action_env",
  test_env: "test_env",
  repo_env: "repo_env",
  client_env: "client_env",
  remote_default_exec_properties: "exec_property",
};

const ANSI = /\u001b\[[0-9;?]*[A-Za-z]/g;
const CONSOLE_ERROR = /^(ERROR|FAIL|FAILED|FATAL)\b|error:|Exception/;
const MAX_OUTPUT_LINES = 80;
const TEST_OUTPUT = /^=+ Test output for (\S+):\r?\n([\s\S]*?)\r?\n=+$/gm;

function flag(b: ReportBuilder, namespace: string, raw: string, explicit?: boolean) {
  const match = raw.match(/^--?([^=]+)(?:=([\s\S]*))?$/);
  if (!match) return;
  const [, name, value] = match;

  // Starlark flags: --//pkg:name=value or --@repo//pkg:name=value, entirely user-defined
  if (name.startsWith("//") || name.startsWith("@") || name.startsWith("no//") || name.startsWith("no@")) {
    const negated = name.startsWith("no");
    return b.variable("build_flag", negated ? name.slice(2) : name, value ?? String(!negated), explicit);
  }

  const target = Object.hasOwn(KEY_VALUE_FLAGS, name) ? KEY_VALUE_FLAGS[name] : undefined;
  if (target && value !== undefined) {
    const eq = value.indexOf("=");
    const key = eq === -1 ? value : value.slice(0, eq);
    // client_env is the caller's whole shell environment: record the names, never the values
    const v = target === "client_env" ? "<hidden>" : eq === -1 ? "<inherited>" : value.slice(eq + 1);
    return b.variable(target, key, v, explicit);
  }
  b.variable(namespace, name, value ?? "true", explicit);
}

/** Starlark flags (--//pkg:name) are missing from optionsParsed; only the canonical command line lists them. */
function starlarkFlags(b: ReportBuilder, commandLine: Record<string, unknown>) {
  if (commandLine.commandLineLabel !== "canonical") return;
  for (const section of arr(commandLine.sections)) {
    for (const option of arr(obj(obj(section).optionList).option)) {
      const raw = str(obj(option).combinedForm);
      if (/^--(no)?(\/\/|@)/.test(raw)) flag(b, "option", raw);
    }
  }
}

export function parseBazelBep(text: string): BuildReport {
  const b = new ReportBuilder("bazel");
  const r = b.report;
  const actionFailed = new Set<string>();
  const targetFailures: { label: string; message: string }[] = [];
  const patterns: string[] = [];
  let finished = false;
  let consoleTail = "";
  let stdout = "";
  const metadata: Record<string, unknown> = {};

  const output = (chunk: string) => {
    const lines = (consoleTail + chunk).split("\n");
    consoleTail = tail(lines.pop() ?? "", 2000); // a line can span two progress events
    for (const line of lines) {
      const clean = line.replace(ANSI, "").replace(/\r/g, "").trim();
      if (CONSOLE_ERROR.test(clean)) r.output.push(clip(clean, 600));
    }
    if (r.output.length > MAX_OUTPUT_LINES) r.output.splice(0, r.output.length - MAX_OUTPUT_LINES);
  };

  for (const line of text.split("\n")) {
    if (!line.trim()) continue;
    let event: Record<string, unknown>;
    try {
      event = obj(JSON.parse(line));
    } catch {
      b.warn("unreadable line (truncated file?)");
      continue;
    }
    const id = obj(event.id);
    const kind = Object.keys(id)[0];
    const idOf = obj(id[kind]);
    const label = str(idOf.label);

    if (event.aborted) {
      const a = obj(event.aborted);
      const reason = str(a.reason, "UNKNOWN");
      if (reason !== "SKIPPED")
        b.failure({ kind: "aborted", subject: label || kind || "build", type: reason, message: clip(str(a.description)) });
      continue;
    }

    if (event.started) {
      const s = obj(event.started);
      r.buildId = str(s.uuid) || undefined;
      r.toolVersion = str(s.buildToolVersion) || undefined;
      r.command = str(s.command) || undefined;
    } else if (event.progress) {
      const p = obj(event.progress);
      output(str(p.stderr));
      output(str(p.stdout));
      stdout = (stdout + str(p.stdout)).slice(-200_000);
    } else if (event.expanded) {
      patterns.push(...arr(obj(id.pattern).pattern).map((x) => str(x)));
    } else if (event.optionsParsed) {
      const o = obj(event.optionsParsed);
      // cmdLine is every non-default option (including rc files); explicit* is what the user typed
      for (const [all, explicit, namespace] of [
        ["startupOptions", "explicitStartupOptions", "startup_option"],
        ["cmdLine", "explicitCmdLine", "option"],
      ]) {
        const typed = arr(o[explicit]).map((x) => str(x));
        for (const raw of arr(o[all]).map((x) => str(x))) {
          const at = typed.indexOf(raw);
          if (at !== -1) typed.splice(at, 1);
          flag(b, namespace, raw, at !== -1);
        }
      }
    } else if (event.workspaceStatus) {
      for (const item of arr(obj(event.workspaceStatus).item)) {
        const { key, value } = obj(item);
        b.variable("workspace_status", str(key), str(value));
      }
    } else if (event.buildMetadata) {
      Object.assign(metadata, obj(obj(event.buildMetadata).metadata));
    } else if (event.structuredCommandLine) {
      starlarkFlags(b, obj(event.structuredCommandLine));
    } else if (event.configuration) {
      const c = obj(event.configuration);
      const mnemonic = str(c.mnemonic, "default");
      for (const [key, value] of Object.entries(obj(c.makeVariable))) b.variable(`make_variable[${mnemonic}]`, key, value);
    } else if (event.action) {
      const a = obj(event.action);
      if (a.success === true) continue;
      const detail = obj(a.failureDetail);
      actionFailed.add(label);
      b.failure({
        kind: "action",
        subject: label || str(idOf.primaryOutput, "unknown action"),
        type: str(a.type) || undefined,
        exitCode: num(obj(detail.spawn).spawnExitCode) ?? num(a.exitCode),
        message: clip(str(detail.message)),
      });
    } else if (event.completed) {
      const c = obj(event.completed);
      if (c.success !== true) targetFailures.push({ label, message: clip(str(obj(c.failureDetail).message)) });
    } else if (event.testResult) {
      const t = obj(event.testResult);
      const status = str(t.status, "NO_STATUS");
      if (status !== "PASSED" && str(t.statusDetails))
        b.failure({ kind: "test", subject: label, type: status, message: clip(str(t.statusDetails)) });
    } else if (event.testSummary) {
      const t = obj(event.testSummary);
      const status = str(t.overallStatus, "NO_STATUS");
      if (status !== "PASSED") {
        const counts = [`attempts ${num(t.attemptCount) ?? 1}`, `runs ${num(t.runCount) ?? 1}`, `shards ${num(t.shardCount) ?? 1}`];
        b.failure({ kind: "test", subject: label, type: status, message: counts.join(", ") });
      }
    } else if (event.finished) {
      finished = true;
      const f = obj(event.finished);
      const exit = obj(f.exitCode);
      r.exitCode = num(exit.code) ?? 0;
      r.exitName = str(exit.name) || undefined;
      r.status = r.exitCode === 0 ? "success" : "failed";
      const detail = str(obj(f.failureDetail).message);
      if (detail) b.failure({ kind: "build", subject: "build", message: clip(detail) });
    } else if (event.buildMetrics) {
      readMetrics(r, obj(event.buildMetrics));
    } else if (!KNOWN_UNUSED.has(kind)) {
      b.warn(`ignored event kind "${clip(kind ?? "none", 60)}"`);
    }
  }
  output("\n");

  // Same namespace as --build_metadata flags, so only add what optionsParsed did not already record
  for (const [key, value] of Object.entries(metadata))
    if (!b.has("build_metadata", key)) b.variable("build_metadata", key, value);

  // With --test_output=errors or all, the assertion message is only here
  for (const [, label, log] of stdout.replace(ANSI, "").matchAll(TEST_OUTPUT))
    b.failure({ kind: "test", subject: label, message: tail(log.trim()) });

  // A failed action already explains its target; only report targets that failed some other way
  for (const t of targetFailures)
    if (!actionFailed.has(t.label)) b.failure({ kind: "target", subject: t.label, message: t.message });

  if (!finished) {
    r.status = "incomplete";
    b.warn("no buildFinished event: the build was killed or the file is cut off");
  }
  if (patterns.length) r.command = `${r.command ?? "build"} ${patterns.join(" ")}`;
  return b.build();
}

const KNOWN_UNUSED = new Set([
  "unstructuredCommandLine",
  "fetch",
  "namedSet",
  "targetConfigured",
  "testProgress",
  "targetSummary",
  "workspace",
  "buildToolLogs",
  "convenienceSymlinksIdentified",
  "execRequest",
  "skyValueUploaded",
]);

function readMetrics(r: BuildReport, metrics: Record<string, unknown>) {
  const actions = obj(metrics.actionSummary);
  if (num(actions.actionsExecuted) !== undefined) r.cache.push(`actions executed: ${num(actions.actionsExecuted)}`);
  const stats = obj(actions.actionCacheStatistics);
  if (Object.keys(stats).length) {
    const reasons = arr(stats.missDetails)
      .map(obj)
      .filter((m) => num(m.count))
      .map((m) => `${str(m.reason, "DIFFERENT_ACTION_KEY")}=${num(m.count)}`);
    r.cache.push(`action cache: ${num(stats.hits) ?? 0} hits, ${num(stats.misses) ?? 0} misses ${reasons.join(" ")}`.trim());
  }
  const runners = arr(actions.runnerCount)
    .map(obj)
    .filter((x) => str(x.name) !== "total")
    .map((x) => `${str(x.name)}=${num(x.count) ?? 0}`);
  if (runners.length) r.cache.push(`runners: ${runners.join(", ")}`);
  r.durationMs = num(obj(metrics.timingMetrics).wallTimeInMs);
}
