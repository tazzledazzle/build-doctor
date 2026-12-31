// The LLM stages of a triage. The Workflow runs each one as a durable step; the eval harness
// runs them back to back. Both go through this file, so an eval score describes production behavior.
import { chunkLog, selectChunks } from "./chunk";
import { fingerprint } from "./fingerprint";
import { llmJson, llmText, type LlmEnv } from "./llm";
import { prepareLog } from "./parsers";
import {
  CLASSIFY_SCHEMA,
  CLASSIFY_SYSTEM,
  CRITIC_SCHEMA,
  CRITIC_SYSTEM,
  FIX_SCHEMA,
  FIX_SYSTEM,
  SUMMARIZE_SYSTEM,
} from "./prompts";
import type { Classification, Fix, SimilarFailure } from "./types";

export const summarizeChunk = (env: LlmEnv, chunk: string) => llmText(env, SUMMARIZE_SYSTEM, chunk);

export function classify(env: LlmEnv, summaries: string[], signature: string[]) {
  const user = `Chunk summaries:\n${summaries.map((s, i) => `--- chunk ${i + 1} ---\n${s}`).join("\n")}\n\nNormalized error signature:\n${signature.join("\n")}`;
  return llmJson<Classification>(env, CLASSIFY_SYSTEM, user, CLASSIFY_SCHEMA);
}

export function proposeFixes(env: LlmEnv, c: Classification, similar: SimilarFailure[], criticNotes?: string) {
  const past = similar.length
    ? `\n\nSimilar past failures:\n${similar.map((s) => `- [${s.match}, seen ${s.seenCount}x] ${s.rootCause} → fix: ${s.fixSummary}`).join("\n")}`
    : "";
  const critique = criticNotes ? `\n\nA reviewer rejected the previous draft: ${criticNotes}\nAddress that.` : "";
  const user = `Category: ${c.category}\nRoot cause: ${c.rootCause}\nEvidence:\n${c.evidence.join("\n")}${past}${critique}`;
  return llmJson<{ fixes: Fix[] }>(env, FIX_SYSTEM, user, FIX_SCHEMA, 900);
}

export function critiqueFixes(env: LlmEnv, c: Classification, fixes: Fix[]) {
  const user = `Root cause: ${c.rootCause}\nEvidence:\n${c.evidence.join("\n")}\n\nProposed fixes:\n${JSON.stringify(fixes, null, 2)}`;
  return llmJson<{ passed: boolean; notes: string }>(env, CRITIC_SYSTEM, user, CRITIC_SCHEMA, 300);
}

/** The whole pipeline without durability or memory, so eval results don't depend on case order. */
export async function triageOnce(env: LlmEnv, input: string) {
  const log = prepareLog(input);
  const { signature } = await fingerprint(log);
  const chunks = selectChunks(chunkLog(log));
  const summaries = await Promise.all(chunks.map(async (c) => (await summarizeChunk(env, c)).data));
  const classification = (await classify(env, summaries, signature)).data;
  let fixes = (await proposeFixes(env, classification, [])).data.fixes;
  const check = (await critiqueFixes(env, classification, fixes)).data;
  if (!check.passed) fixes = (await proposeFixes(env, classification, [], check.notes)).data.fixes;
  return { classification, fixes };
}
