import { SAMPLES } from "./samples";
import { handleGithubWebhook } from "./webhook";
import type { Env } from "./types";

export { ChatSession } from "./session";
export { TriageWorkflow } from "./workflow";

const SESSION_ID_RE = /^[A-Za-z0-9-]{8,64}$/; // client-generated UUID; validate before using as a DO name

export default {
  async fetch(request: Request, env: Env): Promise<Response> {
    const url = new URL(request.url);
    const parts = url.pathname.split("/").filter(Boolean); // ["api", "session", "<id>", "chat"]

    // GET /api/samples: list canned logs for the UI buttons
    if (url.pathname === "/api/samples") {
      return Response.json(Object.values(SAMPLES).map(({ id, title, hint }) => ({ id, title, hint })));
    }

    if (url.pathname === "/api/github/webhook" && request.method === "POST") {
      return handleGithubWebhook(request, env);
    }

    // GET /api/failures: what the agent has learned so far (cross-session memory)
    if (url.pathname === "/api/failures") {
      const rows = await env.DB.prepare(
        "SELECT fingerprint, category, root_cause AS rootCause, fix_summary AS fixSummary, seen_count AS seenCount, last_seen AS lastSeen FROM failures WHERE scope = 'public' ORDER BY last_seen DESC LIMIT 25",
      ).all();
      return Response.json(rows.results);
    }

    // /api/session/:id/(chat|history|reset): proxied to that session's Durable Object
    if (parts[0] === "api" && parts[1] === "session" && parts[2] && SESSION_ID_RE.test(parts[2])) {
      const stub = env.CHAT_SESSION.get(env.CHAT_SESSION.idFromName(parts[2])); // same name → same object, anywhere
      const action = parts[3]; // chat | history | reset

      if (action === "chat" && request.method === "POST") {
        const body = (await request.json()) as Record<string, unknown>;
        return stub.fetch("https://session/chat", {
          method: "POST",
          body: JSON.stringify({ ...body, sessionId: parts[2] }),
        });
      }
      if (action === "history" && request.method === "GET") return stub.fetch("https://session/history");
      if (action === "reset" && request.method === "DELETE") return stub.fetch("https://session/reset", { method: "DELETE" });
    }

    if (parts[0] === "api") return Response.json({ error: "Not found" }, { status: 404 });
    return env.ASSETS.fetch(request); // everything else is the static UI
  },
} satisfies ExportedHandler<Env>;
