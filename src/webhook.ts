// POST /api/github/webhook: turns a failed workflow_run into a durable triage.
import { verifySignature } from "./github";
import type { Env, TriageParams } from "./types";

interface WorkflowRunEvent {
  action: string;
  installation?: { id: number };
  repository: { id: number; name: string; owner: { login: string } };
  workflow_run: {
    id: number;
    run_attempt: number;
    conclusion: string | null;
    html_url: string;
    pull_requests: { number: number; base: { repo: { id: number } } }[];
  };
}

export async function handleGithubWebhook(request: Request, env: Env): Promise<Response> {
  if (!env.GITHUB_WEBHOOK_SECRET) return Response.json({ error: "Not found" }, { status: 404 });

  const body = await request.text();
  if (!(await verifySignature(env.GITHUB_WEBHOOK_SECRET, body, request.headers.get("x-hub-signature-256")))) {
    return Response.json({ error: "Bad signature" }, { status: 401 });
  }
  if (request.headers.get("x-github-event") !== "workflow_run") return Response.json({ ignored: "event" });

  const event = JSON.parse(body) as WorkflowRunEvent;
  const run = event.workflow_run;
  const failed = run.conclusion === "failure" || run.conclusion === "timed_out";
  if (event.action !== "completed" || !failed || !event.installation) return Response.json({ ignored: "not a failed run" });

  const { repository } = event;
  // Deterministic id: a redelivered webhook maps to the same instance instead of a second triage
  const id = `gh-${repository.id}-${run.id}-${run.run_attempt}`;
  const params: TriageParams = {
    runId: id,
    sessionId: "github",
    log: "", // fetched inside the Workflow so it gets retries and we can answer GitHub quickly
    repo: `${repository.owner.login}/${repository.name}`,
    scope: `gh:${repository.id}`,
    github: {
      installationId: event.installation.id,
      owner: repository.owner.login,
      repo: repository.name,
      runId: run.id,
      attempt: run.run_attempt,
      runUrl: run.html_url,
      // GitHub leaves this empty for PRs from forks: those are triaged but not commented on
      prNumber: run.pull_requests.find((p) => p.base.repo.id === repository.id)?.number,
    },
  };

  try {
    await env.TRIAGE_WORKFLOW.create({ id, params });
  } catch (err) {
    if (!String(err).includes("already_exists")) throw err; // a 500 lets the delivery be retried
    return Response.json({ duplicate: id });
  }
  return Response.json({ started: id }, { status: 202 });
}
