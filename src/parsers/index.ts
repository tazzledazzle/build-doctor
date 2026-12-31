// Detects structured build output and turns it into a short, secret-free digest for the pipeline.
import { parseBazelBep } from "./bazel";
import { isDevelocityDoc, parseDevelocity, readDocuments } from "./gradle";
import { clip, type BuildReport, type Variable } from "./report";

export type { BuildReport, Failure, Variable } from "./report";

/** Returns null for plain text logs, which go through the pipeline unchanged. */
export function parseBuildReport(input: string): BuildReport | null {
  const text = input.replace(/^\uFEFF/, "").trim();
  if (!text.startsWith("{") && !text.startsWith("[")) return null;

  const newline = text.indexOf("\n");
  const first = newline === -1 ? text : text.slice(0, newline);
  // Every BEP event has an `id` object holding exactly one event kind
  if (/^\{"id":\s*\{"\w+":/.test(first)) return parseBazelBep(text);

  const docs = readDocuments(text);
  return docs?.some(isDevelocityDoc) ? parseDevelocity(docs) : null;
}

// User-defined namespaces are listed in full first; built-in settings fill whatever room is left.
const CUSTOM = ["value", "tag", "define", "build_flag", "build_metadata", "workspace_status", "action_env", "test_env", "exec_property"];
const NEVER_SHOWN = new Set(["client_env", "startup_option"]);
const MAX_DIGEST = 20_000;

const rank = (v: Variable) => {
  const custom = CUSTOM.indexOf(v.namespace);
  if (custom !== -1) return custom;
  return v.explicit ? CUSTOM.length : CUSTOM.length + 1;
};

export function renderDigest(r: BuildReport): string {
  const exit = r.exitCode === undefined ? "" : ` exit ${r.exitCode} ${r.exitName ?? ""}`;
  const lines = [
    `Structured ${r.tool} build report (${r.toolVersion ?? "unknown version"}): ${r.status.toUpperCase()}${exit}`.trim(),
  ];
  if (r.command) lines.push(`command: ${clip(r.command, 500)}`);
  if (r.durationMs !== undefined) lines.push(`duration: ${Math.round(r.durationMs / 1000)}s`);

  // Failures come first: the fingerprint is taken from the first error lines
  for (const f of r.failures) {
    const code = f.exitCode === undefined ? "" : ` (exit code ${f.exitCode})`;
    lines.push(`FAILED ${f.kind} ${f.type ? `${f.type} ` : ""}${f.subject}${code}`);
    if (f.message) lines.push(...f.message.split("\n").map((l) => `    ${l}`));
  }
  if (r.output.length) lines.push("console errors:", ...r.output.slice(-20).map((l) => `    ${l}`));
  if (r.cache.length) lines.push("cache and execution:", ...r.cache.map((c) => `    ${c}`));

  const shown = r.variables.filter((v) => !NEVER_SHOWN.has(v.namespace)).sort((a, b) => rank(a) - rank(b));
  if (shown.length) {
    lines.push("variables:");
    for (const v of shown) {
      const history = new Set(v.values).size > 1 ? ` (all: ${v.values.join(" | ")})` : "";
      lines.push(`    ${v.namespace}:${v.name} = ${clip(v.value + history, 200)}`);
    }
  }
  if (r.warnings.length) lines.push("parser notes:", ...r.warnings.map((w) => `    ${w}`));
  return clip(lines.join("\n"), MAX_DIGEST);
}

export function prepareLog(input: string): string {
  const report = parseBuildReport(input);
  return report ? renderDigest(report) : input;
}
