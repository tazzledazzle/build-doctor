import { WorkflowEntrypoint, WorkflowStep, WorkflowEvent, type WorkflowStepConfig } from "cloudflare:workers";
import { chunkLog, selectChunks } from "./chunk";
import { COMMENT_MARKER, renderComment } from "./comment";
import { fingerprint } from "./fingerprint";
import { fetchFailedLogs, installationToken, upsertPrComment } from "./github";
import { classify, critiqueFixes, proposeFixes, summarizeChunk } from "./pipeline";
import { recallSimilar, rememberSignature } from "./recall";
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
    const { runId, sessionId, repo, github } = event.payload;
    const scope = event.payload.scope ?? "public";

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

      // 0. Webhook runs arrive without a log: download the failed jobs' output
      const log = github
        ? await timed<string>("fetch-logs", LLM_STEP, async () => {
            const token = await installationToken(this.env, github.installationId);
            const { log, jobs } = await fetchFailedLogs(token, github);
            return { value: log, detail: `${jobs.length} failed job(s), ${log.length} chars` };
          })
        : event.payload.log.slice(0, MAX_LOG_CHARS);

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
            const r = await summarizeChunk(this.env, chunk);
            return { value: r.data, tokens: r.tokens, detail: `${chunk.length} chars` };
          }),
        ),
      );

      // 3. Classify with structured output
      const classification = await timed<Classification>("classify", LLM_STEP, async () => {
        const r = await classify(this.env, summaries, prep.signature);
        return { value: r.data, tokens: r.tokens, detail: `${r.data.category} @ ${Math.round(r.data.confidence * 100)}%` };
      });

      // 4. Memory lookup within this scope: exact fingerprint, semantic neighbours, then category
      const similar = await timed<SimilarFailure[]>("recall-similar", DB_STEP, async () => {
        const found = await recallSimilar(this.env, scope, prep.fp, prep.signature, classification.category);
        return { value: found.similar, detail: found.note };
      });

      // 5. Propose fixes (uses memory as extra context)
      const draftFixes = async (criticNotes?: string): Promise<StepOut<Fix[]>> => {
        const r = await proposeFixes(this.env, classification, similar, criticNotes);
        return { value: r.data.fixes, tokens: r.tokens, detail: `${r.data.fixes.length} fix(es)` };
      };
      let fixes = await timed<Fix[]>("propose-fix", LLM_STEP, () => draftFixes());

      // 6. Self-check (LLM critic). On rejection, branch: redo the fix once with the critic's notes.
      let selfCheck: SelfCheck = { passed: true, notes: "", revised: false };
      const firstCheck = await timed("self-check", LLM_STEP, async () => {
        const r = await critiqueFixes(this.env, classification, fixes);
        return { value: r.data, tokens: r.tokens, detail: r.data.passed ? "passed" : "rejected" };
      });
      selfCheck = { ...firstCheck, revised: false };

      if (!firstCheck.passed) {
        fixes = await timed<Fix[]>("propose-fix-revision", LLM_STEP, () => draftFixes(firstCheck.notes));
        const second = await timed("self-check-2", LLM_STEP, async () => {
          const r = await critiqueFixes(this.env, classification, fixes);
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
          `INSERT INTO failures (scope, fingerprint, category, root_cause, fix_summary)
           VALUES (?, ?, ?, ?, ?)
           ON CONFLICT(scope, fingerprint) DO UPDATE SET seen_count = seen_count + 1, last_seen = datetime('now')`,
        )
          .bind(scope, prep.fp, classification.category, classification.rootCause, fixSummary)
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

      // 8. Index the signature for semantic recall. Separate step: a retry must not re-count the failure.
      try {
        await timed("index-memory", DB_STEP, async () => {
          await rememberSignature(this.env, scope, prep.fp, prep.signature);
          return { value: true, detail: this.env.VECTORIZE ? "indexed" : "no vector index" };
        });
      } catch (err) {
        console.warn("indexing failed", err); // the triage itself succeeded
      }

      // 9. Webhook runs report back on the pull request
      if (github?.prNumber) {
        const prNumber = github.prNumber;
        try {
          await timed("report-pr", LLM_STEP, async () => {
            const token = await installationToken(this.env, github.installationId);
            const body = renderComment(result, github.runUrl);
            const action = await upsertPrComment(this.env, token, github, prNumber, COMMENT_MARKER, body);
            return { value: action, detail: `${action} comment on #${prNumber}` };
          });
        } catch (err) {
          console.error("PR comment failed", err); // recorded in run_events by timed()
        }
      }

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
