// The build-system-neutral shape both parsers produce, plus helpers for reading untrusted JSON.
import { redact } from "../redact";

export type Status = "success" | "failed" | "incomplete" | "unknown";

export interface Failure {
  kind: "action" | "target" | "test" | "task" | "build" | "aborted";
  subject: string; // target label, task path or test id
  message: string;
  type?: string; // action mnemonic or task type
  exitCode?: number;
}

/**
 * Any named setting, built-in or user-defined. `namespace` says where it came from, so
 * `define:env` and `value:env` stay distinct; namespace + name is the unique key.
 */
export interface Variable {
  namespace: string;
  name: string;
  values: string[]; // every occurrence, in order (flags and custom values can repeat)
  value: string; // the last one
  explicit?: boolean; // set by the user, as opposed to a default or rc file; unset if unknown
}

export interface BuildReport {
  tool: "bazel" | "gradle";
  buildId?: string;
  toolVersion?: string;
  command?: string; // "test //..." or requested tasks
  status: Status;
  exitCode?: number;
  exitName?: string;
  durationMs?: number;
  failures: Failure[];
  cache: string[]; // human-readable cache and execution facts
  variables: Variable[];
  output: string[]; // error lines from the console
  warnings: string[]; // what the parser could not use, so nothing disappears silently
}

const MAX_FAILURES = 50;
const MAX_VARIABLES = 3000;
const MAX_VALUE = 500;
export const MAX_MESSAGE = 1500;

const SECRET_NAME = /pass(word|wd|phrase)?|secret|token|api[._-]?key|access[._-]?key|private[._-]?key|credential|auth|cookie/i;

export const obj = (v: unknown): Record<string, unknown> =>
  v && typeof v === "object" && !Array.isArray(v) ? (v as Record<string, unknown>) : {};
export const arr = (v: unknown): unknown[] => (Array.isArray(v) ? v : []);
export const str = (v: unknown, fallback = ""): string =>
  typeof v === "string" ? v : typeof v === "number" || typeof v === "boolean" ? String(v) : fallback;
/** Protobuf JSON writes int64 as a string. */
export const num = (v: unknown): number | undefined => {
  const n = typeof v === "string" && v.trim() !== "" ? Number(v) : v;
  return typeof n === "number" && Number.isFinite(n) ? n : undefined;
};

export const clip = (text: string, max = MAX_MESSAGE) =>
  text.length > max ? `${text.slice(0, max)}… [${text.length - max} more chars]` : text;

/** Keep the end, where the cause usually is. */
export const tail = (text: string, max = MAX_MESSAGE) => (text.length > max ? `…${text.slice(-max)}` : text);

export class ReportBuilder {
  private variables = new Map<string, Variable>();
  private failures = new Map<string, Failure>();
  private warnings = new Map<string, number>();
  private dropped = { variables: 0, failures: 0 };
  readonly report: BuildReport;

  constructor(tool: BuildReport["tool"]) {
    this.report = { tool, status: "unknown", failures: [], cache: [], variables: [], output: [], warnings: [] };
  }

  /** Secrets are removed here, so no parser can store one by accident. */
  variable(namespace: string, name: string, raw: unknown, explicit?: boolean) {
    if (!name) return;
    const value = SECRET_NAME.test(name) ? "<redacted>" : clip(redact(str(raw)), MAX_VALUE);
    const key = JSON.stringify([namespace, name]);
    const existing = this.variables.get(key);
    if (existing) {
      existing.values.push(value);
      existing.value = value;
      if (explicit) existing.explicit = true;
    } else if (this.variables.size < MAX_VARIABLES) {
      this.variables.set(key, { namespace, name, values: [value], value, ...(explicit === undefined ? {} : { explicit }) });
    } else this.dropped.variables++;
  }

  has(namespace: string, name: string): boolean {
    return this.variables.has(JSON.stringify([namespace, name]));
  }

  get hasFailures(): boolean {
    return this.failures.size > 0;
  }

  failure(f: Failure) {
    // One entry per thing that failed: later reports fill in gaps, and the more detailed message wins
    const key = JSON.stringify([f.kind, f.subject]);
    const next = { ...f, message: redact(f.message) };
    const seen = this.failures.get(key);
    if (seen) {
      seen.type ??= next.type;
      seen.exitCode ??= next.exitCode;
      if (next.message.length > seen.message.length) seen.message = next.message;
    } else if (this.failures.size < MAX_FAILURES) this.failures.set(key, next);
    else this.dropped.failures++;
  }

  warn(message: string) {
    this.warnings.set(message, (this.warnings.get(message) ?? 0) + 1);
  }

  build(): BuildReport {
    for (const [kind, count] of Object.entries(this.dropped)) if (count) this.warn(`${count} ${kind} over the limit dropped`);
    return {
      ...this.report,
      command: this.report.command && redact(this.report.command),
      failures: [...this.failures.values()],
      variables: [...this.variables.values()],
      output: this.report.output.map(redact),
      warnings: [...this.warnings].map(([m, n]) => (n > 1 ? `${m} (×${n})` : m)),
    };
  }
}
