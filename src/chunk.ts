// Lines that usually carry the signal in a build log.
export const ERROR_RE =
  /(error|fail(ed|ure)?|exception|caused by|killed|outofmemory|exit code|timed? ?out|cannot|could not|unresolved|FLAKY|exceeded)/i;

/** Split a log into ~maxChars chunks on line boundaries, with a small line overlap for context. */
export function chunkLog(log: string, maxChars = 6000, overlapLines = 4): string[] {
  const lines = log.split("\n");
  const chunks: string[] = [];
  let current: string[] = [];
  let size = 0;

  for (const line of lines) {
    // Start a new chunk when adding this line would overflow the budget
    if (size + line.length + 1 > maxChars && current.length > 0) {
      chunks.push(current.join("\n"));
      current = current.slice(-overlapLines); // carry trailing lines forward as overlap
      size = current.reduce((n, l) => n + l.length + 1, 0);
    }
    current.push(line);
    size += line.length + 1;
  }
  if (current.length > 0) chunks.push(current.join("\n"));
  return chunks;
}

/**
 * Keep the most error-dense chunks (plus the first and last, which hold setup and the final failure)
 * so a 50k-line log still fits in a bounded number of LLM calls. Original order is preserved.
 */
export function selectChunks(chunks: string[], max = 6): string[] {
  if (chunks.length <= max) return chunks;

  const scored = chunks.map((text, index) => ({
    index,
    score: text.split("\n").filter((l) => ERROR_RE.test(l)).length,
  }));

  const keep = new Set<number>([0, chunks.length - 1]); // always keep head and tail
  scored
    .filter((c) => !keep.has(c.index))
    .sort((a, b) => b.score - a.score) // densest error chunks first
    .slice(0, max - keep.size)
    .forEach((c) => keep.add(c.index));

  return [...keep].sort((a, b) => a - b).map((i) => chunks[i]);
}
