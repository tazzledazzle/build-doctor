// Failure memory lookup: exact fingerprint, then semantic neighbours (Vectorize), then same category.
// Every query is limited to one scope so one repo's failures never surface in another's.
import type { Env, SimilarFailure } from "./types";

export const EMBED_MODEL = "@cf/baai/bge-base-en-v1.5"; // 768 dimensions; the index must match
/** Cosine similarity below this is treated as unrelated. A starting guess: tune it against real failures. */
export const MIN_SCORE = 0.82;

const COLUMNS =
  "fingerprint, category, root_cause AS rootCause, fix_summary AS fixSummary, seen_count AS seenCount";
type Row = Omit<SimilarFailure, "match" | "score">;

async function hashId(text: string): Promise<string> {
  const digest = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(text));
  return [...new Uint8Array(digest)].map((b) => b.toString(16).padStart(2, "0")).join("").slice(0, 32);
}

async function embed(env: Env, signature: string[]): Promise<number[]> {
  const out = (await env.AI.run(EMBED_MODEL as any, { text: [signature.join("\n")] } as any)) as any;
  const vector = out?.data?.[0];
  if (!vector) throw new Error("Embedding model returned no vector");
  return vector;
}

/** Index one failure's signature. Vector ids are global, so the scope is hashed into the id. */
export async function rememberSignature(env: Env, scope: string, fp: string, signature: string[]) {
  if (!env.VECTORIZE || signature.length === 0) return;
  await env.VECTORIZE.upsert([
    {
      id: await hashId(`${scope}|${fp}`),
      namespace: await hashId(scope),
      values: await embed(env, signature),
      metadata: { fingerprint: fp },
    },
  ]);
}

async function semanticMatches(env: Env, scope: string, fp: string, signature: string[]): Promise<SimilarFailure[]> {
  if (!env.VECTORIZE || signature.length === 0) return [];
  const { matches } = await env.VECTORIZE.query(await embed(env, signature), {
    topK: 4,
    namespace: await hashId(scope),
    returnMetadata: "all",
  });

  const found: SimilarFailure[] = [];
  for (const m of matches) {
    const other = String(m.metadata?.fingerprint ?? "");
    if (m.score < MIN_SCORE || !other || other === fp) continue;
    // D1 is the source of truth; the vector index only says which rows to read.
    const row = await env.DB.prepare(`SELECT ${COLUMNS} FROM failures WHERE scope = ? AND fingerprint = ?`)
      .bind(scope, other)
      .first<Row>();
    if (row) found.push({ ...row, match: "semantic", score: m.score });
  }
  return found.slice(0, 3);
}

export async function recallSimilar(
  env: Env,
  scope: string,
  fp: string,
  signature: string[],
  category: string,
): Promise<{ similar: SimilarFailure[]; note: string }> {
  const exact = await env.DB.prepare(`SELECT ${COLUMNS} FROM failures WHERE scope = ? AND fingerprint = ?`)
    .bind(scope, fp)
    .all<Row>();

  let semantic: SimilarFailure[] = [];
  let note = "";
  try {
    semantic = await semanticMatches(env, scope, fp, signature);
  } catch (err) {
    note = " (semantic search unavailable)"; // recall is a bonus; never fail a triage over it
    console.warn("semantic recall failed", err);
  }

  // Category matches are a weak hint, used only when nothing semantically close exists.
  const fallback = semantic.length
    ? []
    : (
        await env.DB.prepare(
          `SELECT ${COLUMNS} FROM failures WHERE scope = ? AND category = ? AND fingerprint != ? ORDER BY last_seen DESC LIMIT 3`,
        )
          .bind(scope, category, fp)
          .all<Row>()
      ).results;

  return {
    similar: [
      ...exact.results.map((r) => ({ ...r, match: "exact" as const })),
      ...semantic,
      ...fallback.map((r) => ({ ...r, match: "category" as const })),
    ],
    note: `${exact.results.length} exact, ${semantic.length} semantic, ${fallback.length} same-category${note}`,
  };
}
