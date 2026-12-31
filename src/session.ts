import { DurableObject } from "cloudflare:workers";
import { CHAT_SYSTEM } from "./prompts";
import { llmStream, readTokenStream } from "./llm";
import { parseBuildReport, renderDigest } from "./parsers";
import { SAMPLES } from "./samples";
import { looksLikeLog } from "./session-heuristics";
import type { Env, StreamEvent, TriageParams, TriageResult } from "./types";

const POLL_MS = 600; // how often we check D1 for new workflow events
const MAX_WAIT_MS = 180_000; // give up streaming after 3 minutes (the workflow itself keeps running)

/**
 * One Durable Object per chat session. Its SQLite storage is the conversation memory;
 * it also orchestrates a triage run and streams the workflow timeline back as SSE.
 */
export class ChatSession extends DurableObject<Env> {
  constructor(ctx: DurableObjectState, env: Env) {
    super(ctx, env);
    // Idempotent schema setup; runs every time the object wakes up
    this.ctx.storage.sql.exec(`
      CREATE TABLE IF NOT EXISTS messages (
        id      INTEGER PRIMARY KEY AUTOINCREMENT,
        role    TEXT NOT NULL,           -- user | assistant
        kind    TEXT NOT NULL,           -- text | log | triage
        content TEXT NOT NULL,
        ts      TEXT NOT NULL DEFAULT (datetime('now'))
      );
    `);
  }

  async fetch(request: Request): Promise<Response> {
    const url = new URL(request.url);

    if (request.method === "GET" && url.pathname === "/history") {
      const rows = this.ctx.storage.sql.exec("SELECT role, kind, content, ts FROM messages ORDER BY id").toArray();
      return Response.json(rows);
    }
    if (request.method === "DELETE" && url.pathname === "/reset") {
      this.ctx.storage.sql.exec("DELETE FROM messages");
      return Response.json({ ok: true });
    }
    if (request.method === "POST" && url.pathname === "/chat") {
      const body = (await request.json()) as { message?: string; sampleId?: string; sessionId: string; repo?: string };
      return this.chat(body);
    }
    return new Response("Not found", { status: 404 });
  }

  private save(role: "user" | "assistant", kind: "text" | "log" | "triage", content: string) {
    this.ctx.storage.sql.exec("INSERT INTO messages (role, kind, content) VALUES (?, ?, ?)", role, kind, content);
  }

  /** Most recent triage result in this session, so follow-up questions have grounding. */
  private lastTriage(): TriageResult | null {
    const row = this.ctx.storage.sql
      .exec("SELECT content FROM messages WHERE kind = 'triage' ORDER BY id DESC LIMIT 1")
      .toArray()[0] as { content: string } | undefined;
    return row ? (JSON.parse(row.content) as TriageResult) : null;
  }

  private chat(body: { message?: string; sampleId?: string; sessionId: string; repo?: string }): Response {
    const sample = body.sampleId ? SAMPLES[body.sampleId] : undefined;
    const text = (sample?.log ?? body.message ?? "").trim();
    if (!text) return Response.json({ error: "Empty message" }, { status: 400 });

    // SSE plumbing: a TransformStream lets us write events while the response is already streaming
    const { readable, writable } = new TransformStream<Uint8Array>();
    const writer = writable.getWriter();
    const enc = new TextEncoder();
    const send = (e: StreamEvent) => writer.write(enc.encode(`data: ${JSON.stringify(e)}\n\n`));

    // Don't await: the DO keeps running this promise while the Response streams out
    this.ctx.waitUntil(
      (async () => {
        try {
          await send({ type: "session", sessionId: body.sessionId });
          // Build event files are reduced to a redacted digest before anything is stored or sent on
          const report = parseBuildReport(text);
          if (sample || report || looksLikeLog(text)) {
            await this.runTriage(report ? renderDigest(report) : text, body, send, sample?.title);
          } else {
            await this.answer(text, send);
          }
          await send({ type: "done" });
        } catch (err) {
          await send({ type: "error", message: err instanceof Error ? err.message : String(err) });
        } finally {
          await writer.close();
        }
      })(),
    );

    return new Response(readable, {
      headers: { "content-type": "text/event-stream", "cache-control": "no-cache", "x-accel-buffering": "no" },
    });
  }

  /** Start the Workflow, then relay its D1 timeline as SSE until it finishes. */
  private async runTriage(
    log: string,
    body: { sessionId: string; repo?: string },
    send: (e: StreamEvent) => Promise<void>,
    sampleTitle?: string,
  ) {
    this.save("user", "log", sampleTitle ? `[sample] ${sampleTitle}` : log.slice(0, 500));

    const runId = crypto.randomUUID();
    const params: TriageParams = { runId, sessionId: body.sessionId, log, repo: body.repo };
    await this.env.TRIAGE_WORKFLOW.create({ id: runId, params }); // durable execution starts here

    let lastId = 0;
    const deadline = Date.now() + MAX_WAIT_MS;
    while (Date.now() < deadline) {
      // Stream any new timeline events
      const events = await this.env.DB.prepare(
        "SELECT id, step, status, duration_ms AS durationMs, tokens, detail FROM run_events WHERE run_id = ? AND id > ? ORDER BY id",
      )
        .bind(runId, lastId)
        .all<{ id: number; step: string; status: "started" | "done" | "error"; durationMs: number | null; tokens: number | null; detail: string | null }>();
      for (const e of events.results) {
        lastId = e.id;
        await send({
          type: "step",
          name: e.step,
          status: e.status,
          durationMs: e.durationMs ?? undefined,
          tokens: e.tokens ?? undefined,
          detail: e.detail ?? undefined,
        });
      }

      // Check terminal state
      const run = await this.env.DB.prepare("SELECT status, result_json, error FROM runs WHERE run_id = ?")
        .bind(runId)
        .first<{ status: string; result_json: string | null; error: string | null }>();
      if (run?.status === "complete" && run.result_json) {
        const result = JSON.parse(run.result_json) as TriageResult;
        this.save("assistant", "triage", run.result_json); // memory for follow-up questions
        await send({ type: "result", result });
        return;
      }
      if (run?.status === "error") throw new Error(`Triage failed: ${run.error}`);

      await new Promise((r) => setTimeout(r, POLL_MS));
    }
    throw new Error("Timed out waiting for the triage workflow (it may still finish; refresh history)");
  }

  /** Conversational follow-up: stream Llama with session history + last triage as context. */
  private async answer(text: string, send: (e: StreamEvent) => Promise<void>) {
    this.save("user", "text", text);

    const history = this.ctx.storage.sql
      .exec("SELECT role, kind, content FROM messages WHERE kind != 'triage' ORDER BY id DESC LIMIT 12")
      .toArray()
      .reverse() as { role: "user" | "assistant"; kind: string; content: string }[];

    const triage = this.lastTriage();
    const context = triage
      ? `\n\nLatest triage in this session:\nCategory: ${triage.classification.category} (${Math.round(triage.classification.confidence * 100)}%)\nRoot cause: ${triage.classification.rootCause}\nEvidence:\n${triage.classification.evidence.join("\n")}\nTop fix: ${triage.fixes[0]?.title ?? "none"}\nSeen before in memory: ${triage.similar.filter((s) => s.match === "exact").map((s) => s.seenCount + "x").join(", ") || "no"}`
      : "";

    const stream = await llmStream(this.env, [
      { role: "system", content: CHAT_SYSTEM + context },
      ...history.map((m) => ({ role: m.role, content: m.kind === "log" ? "(user shared a build log)" : m.content })),
    ]);

    const full = await readTokenStream(stream, (t) => send({ type: "token", text: t }));
    this.save("assistant", "text", full);
  }
}
