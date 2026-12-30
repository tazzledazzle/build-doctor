// Minimal GitHub App client: webhook verification, app auth, job logs and PR comments.
import type { Env } from "./types";

const API = "https://api.github.com";
const MAX_JOBS = 3;
export const MAX_GITHUB_LOG_CHARS = 300_000; // keeps the step result under the Workflows size limit

const enc = new TextEncoder();

export async function verifySignature(secret: string, body: string, header: string | null): Promise<boolean> {
  const hex = header?.match(/^sha256=([0-9a-f]{64})$/)?.[1];
  if (!hex) return false;
  const signature = Uint8Array.from(hex.match(/../g)!, (b) => parseInt(b, 16));
  const key = await crypto.subtle.importKey("raw", enc.encode(secret), { name: "HMAC", hash: "SHA-256" }, false, ["verify"]);
  return crypto.subtle.verify("HMAC", key, signature, enc.encode(body)); // constant-time comparison
}

const base64url = (bytes: Uint8Array) =>
  btoa(String.fromCharCode(...bytes)).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");

/** DER tag + length + content. */
function der(tag: number, content: Uint8Array): Uint8Array {
  const length: number[] = [];
  for (let n = content.length; n > 0; n >>= 8) length.unshift(n & 0xff);
  const header = content.length < 128 ? [tag, content.length] : [tag, 0x80 | length.length, ...length];
  return new Uint8Array([...header, ...content]);
}

/** GitHub issues PKCS#1 keys, but WebCrypto only imports PKCS#8, so wrap them when needed. */
function pkcs8FromPem(pem: string): Uint8Array {
  const body = pem.replace(/\\n/g, "\n").replace(/-----[^-]+-----/g, "").replace(/\s+/g, "");
  const bytes = Uint8Array.from(atob(body), (c) => c.charCodeAt(0));
  if (!pem.includes("BEGIN RSA PRIVATE KEY")) return bytes;
  const version = [0x02, 0x01, 0x00];
  const rsaAlgorithm = [0x30, 0x0d, 0x06, 0x09, 0x2a, 0x86, 0x48, 0x86, 0xf7, 0x0d, 0x01, 0x01, 0x01, 0x05, 0x00];
  return der(0x30, new Uint8Array([...version, ...rsaAlgorithm, ...der(0x04, bytes)]));
}

export async function appJwt(appId: string, privateKeyPem: string, nowSeconds = Math.floor(Date.now() / 1000)) {
  const key = await crypto.subtle.importKey(
    "pkcs8",
    pkcs8FromPem(privateKeyPem),
    { name: "RSASSA-PKCS1-v1_5", hash: "SHA-256" },
    false,
    ["sign"],
  );
  const part = (o: object) => base64url(enc.encode(JSON.stringify(o)));
  // iat is backdated to tolerate clock drift; GitHub caps the lifetime at 10 minutes
  const unsigned = `${part({ alg: "RS256", typ: "JWT" })}.${part({ iat: nowSeconds - 60, exp: nowSeconds + 540, iss: appId })}`;
  const signature = await crypto.subtle.sign("RSASSA-PKCS1-v1_5", key, enc.encode(unsigned));
  return `${unsigned}.${base64url(new Uint8Array(signature))}`;
}

async function gh(token: string, path: string, init: RequestInit = {}): Promise<Response> {
  const res = await fetch(`${API}${path}`, {
    ...init,
    headers: {
      accept: "application/vnd.github+json",
      authorization: `Bearer ${token}`,
      "user-agent": "builddoctor",
      "x-github-api-version": "2022-11-28",
    },
  });
  if (!res.ok && res.status !== 302) throw new Error(`GitHub ${init.method ?? "GET"} ${path} returned ${res.status}`);
  return res;
}

/** Installation tokens are short-lived; mint one per step so none is ever persisted in Workflow state. */
export async function installationToken(env: Env, installationId: number): Promise<string> {
  if (!env.GITHUB_APP_ID || !env.GITHUB_PRIVATE_KEY) throw new Error("GitHub App is not configured");
  const jwt = await appJwt(env.GITHUB_APP_ID, env.GITHUB_PRIVATE_KEY);
  const res = await gh(jwt, `/app/installations/${installationId}/access_tokens`, { method: "POST" });
  return ((await res.json()) as { token: string }).token;
}

export interface RunRef {
  owner: string;
  repo: string;
  runId: number;
  attempt: number;
}

/** Logs of up to MAX_JOBS failed jobs. Each keeps its tail, where the failure usually is. */
export async function fetchFailedLogs(token: string, ref: RunRef): Promise<{ log: string; jobs: string[] }> {
  const base = `/repos/${ref.owner}/${ref.repo}/actions`;
  const res = await gh(token, `${base}/runs/${ref.runId}/attempts/${ref.attempt}/jobs?per_page=100`);
  const { jobs } = (await res.json()) as { jobs: { id: number; name: string; conclusion: string | null }[] };
  const failed = jobs.filter((j) => j.conclusion === "failure" || j.conclusion === "timed_out").slice(0, MAX_JOBS);
  if (failed.length === 0) throw new Error("No failed jobs found for this run");

  const budget = Math.floor(MAX_GITHUB_LOG_CHARS / failed.length);
  const parts: string[] = [];
  for (const job of failed) {
    // The API redirects to signed storage. Follow by hand so the token is not sent there.
    const redirect = await gh(token, `${base}/jobs/${job.id}/logs`, { redirect: "manual" });
    const location = redirect.headers.get("location");
    const download = location ? await fetch(location) : redirect;
    if (!download.ok) throw new Error(`Log download for job ${job.id} returned ${download.status}`);
    const header = `=== job: ${job.name} ===\n`;
    parts.push(header + (await download.text()).slice(-(budget - header.length - 1)));
  }
  return { log: parts.join("\n"), jobs: failed.map((j) => j.name) };
}

/** One comment per PR: update BuildDoctor's earlier comment if there is one, otherwise create it. */
export async function upsertPrComment(
  env: Env,
  token: string,
  ref: { owner: string; repo: string },
  prNumber: number,
  marker: string,
  body: string,
): Promise<"created" | "updated"> {
  const base = `/repos/${ref.owner}/${ref.repo}/issues`;
  const res = await gh(token, `${base}/${prNumber}/comments?per_page=100`);
  const comments = (await res.json()) as { id: number; body?: string; performed_via_github_app?: { id: number } | null }[];
  // Match on the authoring app too, so nobody can hijack the slot by pasting the marker
  const mine = comments.find(
    (c) => c.body?.startsWith(marker) && String(c.performed_via_github_app?.id) === env.GITHUB_APP_ID,
  );
  const path = mine ? `${base}/comments/${mine.id}` : `${base}/${prNumber}/comments`;
  await gh(token, path, { method: mine ? "PATCH" : "POST", body: JSON.stringify({ body }) });
  return mine ? "updated" : "created";
}
