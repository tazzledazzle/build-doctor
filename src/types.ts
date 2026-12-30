import type { ChatSession } from "./session";

// Closed set of categories keeps LLM output constrained and easy to aggregate.
export const CATEGORIES = [
  "DEPENDENCY_RESOLUTION",
  "FLAKY_TEST",
  "CACHE_MISS",
  "OUT_OF_MEMORY",
  "TOOLCHAIN_MISMATCH",
  "COMPILATION_ERROR",
  "UNKNOWN",
] as const;
export type FailureCategory = (typeof CATEGORIES)[number];

export interface Env {
  AI: Ai; // Workers AI binding
  DB: D1Database; // failure memory + traces
  CHAT_SESSION: DurableObjectNamespace<ChatSession>;
  TRIAGE_WORKFLOW: Workflow<TriageParams>;
  ASSETS: Fetcher; // static UI
  MODEL?: string; // optional override of the default Llama model
  VECTORIZE?: Vectorize; // semantic recall; without it, recall uses fingerprints and categories
  GITHUB_APP_ID?: string;
  GITHUB_PRIVATE_KEY?: string; // secret
  GITHUB_WEBHOOK_SECRET?: string; // secret; the webhook route is disabled without it
}

export interface TriageParams {
  runId: string;
  sessionId: string;
  log: string;
  repo?: string;
  scope?: string; // memory partition, set server-side only; defaults to "public"
  github?: GithubTarget; // present for webhook-triggered runs
}

export interface GithubTarget {
  installationId: number;
  owner: string;
  repo: string;
  runId: number;
  attempt: number;
  runUrl: string;
  prNumber?: number;
}

export interface Classification {
  category: FailureCategory;
  confidence: number; // 0..1
  rootCause: string;
  evidence: string[]; // verbatim log lines that justify the call
}

export interface Fix {
  title: string;
  steps: string[];
  risk: "low" | "medium" | "high";
}

export interface SimilarFailure {
  fingerprint: string;
  category: string;
  rootCause: string;
  fixSummary: string;
  seenCount: number;
  match: "exact" | "semantic" | "category";
  score?: number; // cosine similarity, semantic matches only
}

export interface SelfCheck {
  passed: boolean;
  notes: string;
  revised: boolean; // true when the first fix draft failed the critic and was redone
}

export interface TriageResult {
  runId: string;
  fingerprint: string;
  classification: Classification;
  fixes: Fix[];
  similar: SimilarFailure[];
  selfCheck: SelfCheck;
  totalTokens: number;
}

// Server-sent events the UI consumes.
export type StreamEvent =
  | { type: "session"; sessionId: string }
  | { type: "step"; name: string; status: "started" | "done" | "error"; durationMs?: number; tokens?: number; detail?: string }
  | { type: "token"; text: string }
  | { type: "result"; result: TriageResult }
  | { type: "error"; message: string }
  | { type: "done" };
