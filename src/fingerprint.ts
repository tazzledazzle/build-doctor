import { ERROR_RE } from "./chunk";

/** Strip volatile tokens (timestamps, hashes, paths, numbers) so the same failure hashes identically across runs. */
export function normalizeLine(line: string): string {
  return line
    .replace(/\d{4}-\d{2}-\d{2}[T ]\d{2}:\d{2}:\d{2}(\.\d+)?Z?/g, "<ts>") // ISO timestamps
    .replace(/\b[0-9a-f]{7,40}\b/gi, "<hex>") // commit SHAs, action digests
    .replace(/(\/[\w.@-]+){3,}/g, "<path>") // absolute paths (runner dirs differ per job)
    .replace(/\d+(\.\d+)?\s?(ms|s|sec|secs|m|mb|gb|kb)\b/gi, "<dur>") // durations and sizes
    .replace(/\b\d+\b/g, "<n>") // remaining bare numbers
    .replace(/\s+/g, " ")
    .trim();
}

/** The first N unique normalized error lines: the log's "signature". */
export function signatureLines(log: string, limit = 8): string[] {
  const seen = new Set<string>();
  for (const raw of log.split("\n")) {
    if (!ERROR_RE.test(raw)) continue;
    const norm = normalizeLine(raw);
    if (norm.length > 0) seen.add(norm);
    if (seen.size >= limit) break;
  }
  return [...seen];
}

/** 16-hex-char SHA-256 prefix of the signature. Short enough to read, long enough to avoid collisions here. */
export async function fingerprint(log: string): Promise<{ fingerprint: string; signature: string[] }> {
  const signature = signatureLines(log);
  const bytes = new TextEncoder().encode(signature.join("\n"));
  const digest = await crypto.subtle.digest("SHA-256", bytes);
  const hex = [...new Uint8Array(digest)].map((b) => b.toString(16).padStart(2, "0")).join("");
  return { fingerprint: hex.slice(0, 16), signature };
}
