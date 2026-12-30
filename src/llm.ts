import type { Env } from "./types";

/** All an LLM call needs, so the eval harness can supply a REST-backed AI outside the Workers runtime. */
export type LlmEnv = Pick<Env, "AI" | "MODEL">;

export const DEFAULT_MODEL = "@cf/meta/llama-3.3-70b-instruct-fp8-fast";

export interface LlmResult<T> {
  data: T;
  tokens: number;
}

/** Pull the first balanced-looking JSON object out of a string (models sometimes wrap JSON in prose). */
function extractJson(text: string): unknown {
  const start = text.indexOf("{");
  const end = text.lastIndexOf("}");
  if (start === -1 || end <= start) throw new Error("No JSON object found in model output");
  return JSON.parse(text.slice(start, end + 1));
}

/**
 * Call Llama 3.3 on Workers AI and get back validated-by-schema JSON.
 * response_format = json_schema constrains decoding; extractJson is the safety net.
 */
export async function llmJson<T>(
  env: LlmEnv,
  system: string,
  user: string,
  schema: Record<string, unknown>,
  maxTokens = 700,
): Promise<LlmResult<T>> {
  // Cast: the generated Ai types for this model are stricter than the runtime accepts for json_schema
  const out = (await env.AI.run((env.MODEL ?? DEFAULT_MODEL) as any, {
    messages: [
      { role: "system", content: system },
      { role: "user", content: user },
    ],
    max_tokens: maxTokens,
    temperature: 0.1, // low temperature: we want consistent triage, not creativity
    response_format: { type: "json_schema", json_schema: schema },
  } as any)) as any;

  // With json_schema the runtime may hand back an object already; otherwise it is a string
  const raw = out?.response;
  const data = (typeof raw === "string" ? extractJson(raw) : raw) as T;
  return { data, tokens: out?.usage?.total_tokens ?? 0 };
}

/** Plain-text completion used for chunk summaries. */
export async function llmText(env: LlmEnv, system: string, user: string, maxTokens = 350): Promise<LlmResult<string>> {
  const out = (await env.AI.run((env.MODEL ?? DEFAULT_MODEL) as any, {
    messages: [
      { role: "system", content: system },
      { role: "user", content: user },
    ],
    max_tokens: maxTokens,
    temperature: 0.1,
  } as any)) as any;
  return { data: String(out?.response ?? "").trim(), tokens: out?.usage?.total_tokens ?? 0 };
}

/** Streaming chat completion; returns the raw SSE byte stream from Workers AI. */
export async function llmStream(
  env: Env,
  messages: { role: "system" | "user" | "assistant"; content: string }[],
): Promise<ReadableStream<Uint8Array>> {
  return (await env.AI.run((env.MODEL ?? DEFAULT_MODEL) as any, {
    messages,
    stream: true,
    max_tokens: 600,
    temperature: 0.3,
  } as any)) as unknown as ReadableStream<Uint8Array>;
}

/** Parse Workers AI's SSE stream (`data: {"response":"tok"}`) and call onToken for each token. */
export async function readTokenStream(
  stream: ReadableStream<Uint8Array>,
  onToken: (t: string) => Promise<void> | void,
): Promise<string> {
  const reader = stream.getReader();
  const decoder = new TextDecoder();
  let buffer = "";
  let full = "";

  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    buffer += decoder.decode(value, { stream: true });

    // SSE events are separated by blank lines; keep any partial tail in the buffer
    const events = buffer.split("\n\n");
    buffer = events.pop() ?? "";

    for (const evt of events) {
      const line = evt.trim();
      if (!line.startsWith("data:")) continue;
      const payload = line.slice(5).trim();
      if (payload === "[DONE]") continue;
      try {
        const token = JSON.parse(payload).response as string | undefined;
        if (token) {
          full += token;
          await onToken(token);
        }
      } catch {
        /* ignore malformed keep-alive lines */
      }
    }
  }
  return full;
}
