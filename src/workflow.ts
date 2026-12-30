import { WorkflowEntrypoint, WorkflowStep, WorkflowEvent, type WorkflowStepConfig } from "cloudflare:workers";
import { chunkLog, selectChunks } from "./chunk";
import { fingerprint } from "./fingerprint";
import { llmJson, llmText } from "./llm";
import {
  CLASSIFY_SCHEMA,
  CLASSIFY_SYSTEM,
  CRITIC_SCHEMA,
  CRITIC_SYSTEM,
  FIX_SCHEMA,
  FIX_SYSTEM,
  SUMMARIZE_SYSTEM,
} from "./prompts";
import type { Classification, Env, Fix, SelfCheck, SimilarFailure, TriageParams, TriageResult } from "./types";

const MAX_LOG_CHARS = 400_000; // hard cap so a giant log cannot blow up the pipeline

// Retry policy for steps that call the LLM: transient Workers AI errors are expected.
const LLM_STEP: WorkflowStepConfig = {
  retries: { limit: 3, delay: "2 seconds", backoff: "exponential" },
  timeout: "2 minutes",
};
const DB_STEP: WorkflowStepConfig = {
  retries: { limit: 3, delay: "1 second", backoff: "linear" },
  timeout: "30 seconds",
};

/** What each step body returns: the durable value plus optional observability data. */
interface StepOut<T> {
  value: T;
  tokens?: number;
  detail?: string;
}

export class TriageWorkflow extends WorkflowEntrypoint<Env, TriageParams> {
  /** Append a row to the run timeline that the UI streams. */
  private async emit(
    runId: string,
    step: string,
    status: "started" | "done" | "error",
    extra: { durationMs?: number; tokens?: number; detail?: string } = {},
  ) {
    await this.env.DB.prepare(
      "INSERT INTO run_events (run_id, step, status, duration_ms, tokens, detail) VALUES (?, ?, ?, ?, ?, ?)",
    )
      .bind(runId, step, status, extra.durationMs ?? null, extra.tokens ?? null, extra.detail ?? null)
      .run();
  }

  async run(event: WorkflowEvent<TriageParams>, step: WorkflowStep): Promise<TriageResult> {
    const { runId, sessionId, repo } = event.payload;
    const log = event.payload.log.slice(0, MAX_LOG_CHARS);

    await this.env.DB.prepare("INSERT OR REPLACE INTO runs (run_id, session_id, status) VALUES (?, ?, 'running')")
      .bind(runId, sessionId)
      .run();

    /**
     * Wrap every step: emit started/done/error events with timing + token counts.
     * step.do persists the return value, so a retry after a crash skips completed steps.
     */
    const timed = <T>(name: string, config: WorkflowStepConfig, body: () => Promise<StepOut<T>>) =>
      step.do(name, config, async () => {
        const t0 = Date.now();
        await this.emit(runId, name, "started");
        try {
          const out = await body();
          await this.emit(runId, name, "done", {
            durationMs: Date.now() - t0,
            tokens: out.tokens,
            detail: out.detail,
          });
          return out.value as any; // step.do wants Serializable<T>; our values are plain JSON
        } catch (err) {
          await this.emit(runId, name, "error", { durationMs: Date.now() - t0, detail: String(err) });
          throw err; // rethrow so the Workflow engine applies the retry policy
        }
      }) as Promise<T>;

    try {
      let totalTokens = 0;

      // 1. Normalize + fingerprint + chunk (pure compute, cheap, but durable so later steps never recompute)
      const prep = await timed("normalize", DB_STEP, async () => {
        const { fingerprint: fp, signature } = await fingerprint(log);
        const chunks = selectChunks(chunkLog(log));
        return {
          value: { fp, signature, chunks },
          detail: `${log.split("\n").length} lines → ${chunks.length} chunk(s), fingerprint ${fp}`,
        };
      });

      // 2. Fan-out: summarize chunks in parallel. Each is its own durable step, so one failure retries alone.
      const summaries = await Promise.all(
        prep.chunks.map((chunk, i) =>
          timed(`summarize-chunk-${i + 1}`, LLM_STEP, async () => {
            const r = await llmText(this.env, SUMMARIZE_SYSTEM, chunk);
            return { value: r.data, tokens: r.tokens, detail: `${chunk.length} chars` };
          }),
        ),
      );

      // 3. Classify with structured output
      const classification = await timed<Classification>("classify", LLM_STEP, async () => {
        const user = `Chunk summaries:\n${summaries.map((s, i) => `--- chunk ${i + 1} ---\n${s}`).join("\n")}\n\nNormalized error signature:\n${prep.signature.join("\n")}`;
        const r = await llmJson<Classification>(this.env, CLASSIFY_SYSTEM, user, CLASSIFY_SCHEMA);
        return { value: r.data, tokens: r.tokens, detail: `${r.data.category} @ ${Math.round(r.data.confidence * 100)}%` };
      });

      // 4. Memory lookup: exact fingerprint hits first, then recent failures in the same category
      const similar = await timed<SimilarFailure[]>("recall-similar", DB_STEP, async () => {
        const exact = await this.env.DB.prepare(
          "SELECT fingerprint, category, root_cause AS rootCause, fix_summary AS fixSummary, seen_count AS seenCount FROM failures WHERE fingerprint = ?",
        )
          .bind(prep.fp)
          .all<Omit<SimilarFailure, "match">>();
        const sameCategory = await this.env.DB.prepare(
          "SELECT fingerprint, category, root_cause AS rootCause, fix_summary AS fixSummary, seen_count AS seenCount FROM failures WHERE category = ? AND fingerprint != ? ORDER BY last_seen DESC LIMIT 3",
        )
          .bind(classification.category, prep.fp)
          .all<Omit<SimilarFailure, "match">>();
        const value: SimilarFailure[] = [
          ...exact.results.map((r) => ({ ...r, match: "exact" as const })),
          ...sameCategory.results.map((r) => ({ ...r, match: "category" as const })),
        ];
        return { value, detail: `${exact.results.length} exact, ${sameCategory.results.length} same-category` };
      });

      // 5. Propose fixes (uses memory as extra context)
      const proposeFixes = async (criticNotes?: string): Promise<StepOut<Fix[]>> => {
        const past = similar.length
          ? `\n\nSimilar past failures:\n${similar.map((s) => `- [${s.match}, seen ${s.seenCount}x] ${s.rootCause} → fix: ${s.fixSummary}`).join("\n")}`
          : "";
        const critique = criticNotes ? `\n\nA reviewer rejected the previous draft: ${criticNotes}\nAddress that.` : "";
        const user = `Category: ${classification.category}\nRoot cause: ${classification.rootCause}\nEvidence:\n${classification.evidence.join("\n")}${past}${critique}`;
        const r = await llmJson<{ fixes: Fix[] }>(this.env, FIX_SYSTEM, user, FIX_SCHEMA, 900);
        return { value: r.data.fixes, tokens: r.tokens, detail: `${r.data.fixes.length} fix(es)` };
      };
      let fixes = await timed<Fix[]>("propose-fix", LLM_STEP, () => proposeFixes());

      // 6. Self-check (LLM critic). On rejection, branch: redo the fix once with the critic's notes.
      const critique = (candidate: Fix[]) =>
        llmJson<{ passed: boolean; notes: string }>(
          this.env,
          CRITIC_SYSTEM,
          `Root cause: ${classification.rootCause}\nEvidence:\n${classification.evidence.join("\n")}\n\nProposed fixes:\n${JSON.stringify(candidate, null, 2)}`,
          CRITIC_SCHEMA,
          300,
        );

      let selfCheck: SelfCheck = { passed: true, notes: "", revised: false };
      const firstCheck = await timed("self-check", LLM_STEP, async () => {
        const r = await critique(fixes);
        return { value: r.data, tokens: r.tokens, detail: r.data.passed ? "passed" : "rejected" };
      });
      selfCheck = { ...firstCheck, revised: false };

      if (!firstCheck.passed) {
        fixes = await timed<Fix[]>("propose-fix-revision", LLM_STEP, () => proposeFixes(firstCheck.notes));
        const second = await timed("self-check-2", LLM_STEP, async () => {
          const r = await critique(fixes);
          return { value: r.data, tokens: r.tokens, detail: r.data.passed ? "passed" : "still flagged" };
        });
        selfCheck = { ...second, revised: true };
      }

      // 7. Persist to memory (upsert by fingerprint, bump counter) and finalize the run
      const result = await timed<TriageResult>("persist", DB_STEP, async () => {
        totalTokens = 0; // recomputed from the timeline so retries do not double count
        const tokenRow = await this.env.DB.prepare(
          "SELECT COALESCE(SUM(tokens), 0) AS total FROM run_events WHERE run_id = ? AND status = 'done'",
        )
          .bind(runId)
          .first<{ total: number }>();
        totalTokens = tokenRow?.total ?? 0;

        const fixSummary = fixes[0]?.title ?? "no fix proposed";
        await this.env.DB.prepare(
          `INSERT INTO failures (fingerprint, category, root_cause, fix_summary)
           VALUES (?, ?, ?, ?)
           ON CONFLICT(fingerprint) DO UPDATE SET seen_count = seen_count + 1, last_seen = datetime('now')`,
        )
          .bind(prep.fp, classification.category, classification.rootCause, fixSummary)
          .run();

        const final: TriageResult = {
          runId,
          fingerprint: prep.fp,
          classification,
          fixes,
          similar,
          selfCheck,
          totalTokens,
        };
        await this.env.DB.prepare("UPDATE runs SET status = 'complete', result_json = ? WHERE run_id = ?")
          .bind(JSON.stringify(final), runId)
          .run();
        return { value: final, detail: repo ? `saved for ${repo}` : "saved" };
      });

      return result;
    } catch (err) {
      // Surface failure to the UI stream, then let the Workflow engine mark the instance errored
      await this.env.DB.prepare("UPDATE runs SET status = 'error', error = ? WHERE run_id = ?")
        .bind(String(err), runId)
        .run();
      throw err;
    }
  }
}
