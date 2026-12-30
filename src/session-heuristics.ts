/** Heuristic: is this message a build log rather than a question? (Kept separate so it is unit-testable outside the Workers runtime.) */
export function looksLikeLog(text: string): boolean {
  const lines = text.split("\n").length;
  const hasMarkers = /(FAILURE:|BUILD FAILED|ERROR:|Exception|Caused by|##\[error\]|exit code)/i.test(text);
  return text.length > 300 && (lines >= 8 || hasMarkers);
}
