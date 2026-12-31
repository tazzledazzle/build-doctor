// Best-effort secret scrub for collected logs and build reports. It does not replace reading a log.
export function redact(log: string): string {
  return log
    .replace(/-----BEGIN [A-Z ]*PRIVATE KEY-----[\s\S]*?-----END [A-Z ]*PRIVATE KEY-----/g, "<private-key>")
    .replace(/\b(gh[pousr]_[A-Za-z0-9]{20,}|github_pat_\w{20,}|AKIA[0-9A-Z]{16}|xox[baprs]-[\w-]{10,})\b/g, "<token>")
    .replace(/\beyJ[\w-]+\.[\w-]+\.[\w-]+/g, "<jwt>")
    .replace(/((?:password|passwd|secret|token|api[_-]?key|authorization)["']?\s*[:=]\s*)(?:(?:bearer|basic)\s+)?\S+/gi, "$1<redacted>")
    .replace(/(:\/\/)[^/\s:@]+:[^/\s@]+@/g, "$1<credentials>@")
    .replace(/[\w.+-]+@[\w-]+\.[\w.-]+/g, "<email>");
}
