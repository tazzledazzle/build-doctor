// Parses Gradle Build Scan data as JSON from the Develocity API. Scans have no downloadable file, so
// accepted input is any of: /api/builds/{id}?models=…, the individual model endpoints,
// /api/failures/builds/{id}, or several of those in one array or concatenated, one per line.
import { arr, clip, num, obj, ReportBuilder, str, tail, type BuildReport } from "./report";

type Doc = Record<string, unknown>;

/** Read one JSON value, or one per line. Returns null if neither works. */
export function readDocuments(text: string): Doc[] | null {
  const parse = (s: string): unknown => {
    try {
      return JSON.parse(s);
    } catch {
      return undefined;
    }
  };
  const whole = parse(text);
  const values = whole !== undefined ? [whole] : text.split("\n").filter((l) => l.trim()).map(parse);
  if (values.includes(undefined)) return null;
  const docs = values.flat().map(obj).filter((d) => Object.keys(d).length);
  return docs.length ? docs : null;
}

/** Does this document look like something the Develocity API returns for a Gradle build? */
export function isDevelocityDoc(d: Doc): boolean {
  return (
    ("gradleVersion" in d && "requestedTasks" in d) ||
    ("buildToolType" in d && ("models" in d || "gradle" in d || "availableAt" in d)) ||
    ("taskExecution" in d && "avoidanceSavingsSummary" in d) ||
    Object.keys(obj(d.models)).some((k) => k.startsWith("gradle"))
  );
}

export function parseDevelocity(docs: Doc[]): BuildReport {
  const b = new ReportBuilder("gradle");

  for (const doc of docs) {
    const r = b.report;
    if (str(doc.id)) r.buildId ??= str(doc.id);
    r.toolVersion ??= str(doc.buildToolVersion) || str(doc.gradleVersion) || undefined;
    let used = false;

    if (doc.models) {
      used = true;
      for (const [name, wrapper] of Object.entries(obj(doc.models))) {
        const { model, problem } = obj(wrapper);
        if (problem) b.warn(`${name} unavailable: ${clip(str(obj(problem).detail) || str(obj(problem).title, "unknown problem"), 200)}`);
        if (!model) continue;
        if (name === "gradleAttributes") attributes(b, obj(model));
        else if (name === "gradleBuildCachePerformance") cachePerformance(b, obj(model));
        else if (name === "gradleConfigurationCache") configurationCache(b, obj(model));
        else if (name === "gradleDeprecations") deprecations(b, obj(model));
        else if (name === "gradleTestPerformance") testPerformance(b, obj(model));
        else b.warn(`model "${clip(name, 60)}" is not used for triage`);
      }
    }
    // The same models fetched from their own endpoints, recognised by shape
    if ("requestedTasks" in doc) (attributes(b, doc), (used = true));
    if ("taskExecution" in doc) (cachePerformance(b, doc), (used = true));
    if ("result" in doc && "outcome" in obj(doc.result)) (configurationCache(b, doc), (used = true));
    if ("deprecations" in doc) (deprecations(b, doc), (used = true));
    if ("testTasks" in doc) (testPerformance(b, doc), (used = true));
    if ("gradle" in doc) (failures(b, obj(doc.gradle)), (used = true));
    if ("buildFailures" in doc || "testFailures" in doc) (failures(b, doc), (used = true));
    if (!used && !("availableAt" in doc)) b.warn(`unrecognized document with keys: ${clip(Object.keys(doc).join(", "), 120)}`);
  }

  if (b.report.status === "unknown" && b.hasFailures) b.report.status = "failed";
  return b.build();
}

/** Every entry of an object becomes a variable, so options added by newer Gradle versions come through. */
function variables(b: ReportBuilder, namespace: string, source: unknown) {
  for (const [key, value] of Object.entries(obj(source)))
    if (value !== null && value !== undefined) b.variable(namespace, key, Array.isArray(value) ? value.map((v) => str(v)).join(",") : value);
}

function attributes(b: ReportBuilder, a: Doc) {
  const r = b.report;
  r.toolVersion ??= str(a.gradleVersion) || undefined;
  r.command ??= arr(a.requestedTasks).map((t) => str(t)).join(" ") || undefined;
  r.durationMs ??= num(a.buildDuration);
  if (typeof a.hasFailed === "boolean") r.status = a.hasFailed ? "failed" : "success";

  if (str(a.rootProjectName)) b.variable("project", "rootProjectName", a.rootProjectName);
  // Custom values and tags are whatever the build's authors chose to record
  for (const v of arr(a.values).map(obj)) b.variable("value", str(v.name), v.value, true);
  for (const t of arr(a.tags)) b.variable("tag", str(t), "true", true);
  for (const l of arr(a.links).map(obj)) b.variable("link", str(l.label), l.url, true);
  variables(b, "build_option", a.buildOptions);
  variables(b, "environment", a.environment);
  variables(b, "develocity_setting", a.develocitySettings ?? a.gradleEnterpriseSettings);
}

function failures(b: ReportBuilder, f: Doc) {
  for (const x of arr(f.buildFailures).map(obj)) {
    const causes = str(x.stacktrace).split("\n").filter((l) => l.startsWith("Caused by:")).slice(-3);
    const parts = [str(x.message).trim(), str(x.location), ...causes, tail(str(x.relevantLog).trim(), 800)];
    b.failure({
      kind: str(x.taskPath) ? "task" : "build",
      subject: str(x.taskPath) || str(x.header, "build"),
      message: clip(parts.filter(Boolean).join("\n"), 2500),
    });
  }
  for (const x of arr(f.testFailures).map(obj)) {
    const id = obj(x.id);
    b.failure({
      kind: "test",
      subject: [str(id.workUnitName), [str(id.suiteName), str(id.testName)].filter(Boolean).join(".")].filter(Boolean).join(" "),
      message: clip(str(x.message).trim()),
    });
  }
}

function cachePerformance(b: ReportBuilder, m: Doc) {
  const outcomes = new Map<string, number>();
  for (const t of arr(m.taskExecution).map(obj)) {
    const outcome = str(t.avoidanceOutcome, "unknown");
    outcomes.set(outcome, (outcomes.get(outcome) ?? 0) + 1);
    if (t.hasFailed === true)
      b.failure({ kind: "task", subject: str(t.taskPath), type: str(t.taskType) || undefined, message: "task failed" });
  }
  if (outcomes.size) b.report.cache.push(`task outcomes: ${[...outcomes].map(([k, n]) => `${k}=${n}`).join(", ")}`);
  const caches = obj(m.buildCaches);
  for (const side of ["local", "remote"]) {
    const c = obj(caches[side]);
    if (!Object.keys(c).length) continue;
    const state = [c.isEnabled ? "enabled" : "disabled", c.isPushEnabled ? "push" : "", c.isDisabledDueToError ? "DISABLED DUE TO ERROR" : ""];
    b.report.cache.push(`${side} build cache: ${state.filter(Boolean).join(", ")}`);
  }
}

function configurationCache(b: ReportBuilder, m: Doc) {
  const result = obj(m.result);
  if (!str(result.outcome)) return;
  const reasons = arr(result.missReasons).map((x) => clip(str(x), 200)).slice(0, 5);
  b.report.cache.push([`configuration cache: ${str(result.outcome)}`, ...reasons].join("; "));
}

function deprecations(b: ReportBuilder, m: Doc) {
  const list = arr(m.deprecations).map(obj);
  if (list.length) b.report.cache.push(`deprecations: ${list.length} (${list.slice(0, 3).map((d) => clip(str(d.summary), 120)).join("; ")})`);
}

function testPerformance(b: ReportBuilder, m: Doc) {
  for (const task of arr(m.testTasks).map(obj)) {
    const failed = num(obj(task.tests).failedTestClassesCount);
    if (failed) b.failure({ kind: "test", subject: str(task.taskPath), message: `${failed} test class(es) failed` });
  }
}
