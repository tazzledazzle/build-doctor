// Pure scoring, so it can be unit-tested without calling a model.
import type { Fix } from "../src/types";

export interface EvalCase {
  id: string;
  source: "sample" | "synthetic" | "real";
  log: string; // path relative to the repository root
  expected: {
    category: string | null; // null = collected but not yet labeled; skipped
    /** Each inner list is a set of alternatives; a good fix mentions at least one from every list. */
    fixMentions: string[][];
  };
}

/**
 * Stand-in for "did the fix work", which needs real outcome data: does any single proposed fix
 * name everything a working fix would have to touch?
 */
export function fixIsRelevant(fixes: Fix[], mentions: string[][]): boolean {
  return fixes.some((fix) => {
    const text = [fix.title, ...fix.steps].join(" ").toLowerCase();
    return mentions.every((anyOf) => anyOf.some((term) => text.includes(term.toLowerCase())));
  });
}

export interface CaseResult {
  id: string;
  expected: string;
  actual: string; // category, or "ERROR"
  fixRelevant: boolean | null; // null when the case lists no expected terms
}

export function summarize(results: CaseResult[]) {
  const scoredFixes = results.filter((r) => r.fixRelevant !== null);
  const rate = (hits: number, total: number) => (total ? hits / total : 0);
  return {
    cases: results.length,
    categoryAccuracy: rate(results.filter((r) => r.actual === r.expected).length, results.length),
    fixRelevance: rate(scoredFixes.filter((r) => r.fixRelevant).length, scoredFixes.length),
    errors: results.filter((r) => r.actual === "ERROR").length,
  };
}
