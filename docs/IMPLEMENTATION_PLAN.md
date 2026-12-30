# Implementation plan

Target: a deployed, demo-able Cloudflare AI app in **two focused days**. Each phase ends with something you can run.

## Requirement mapping (what the assignment asks for)

| Requirement | Where it lives | Proof for reviewers |
|---|---|---|
| LLM (Llama 3.3 on Workers AI) | `src/llm.ts`, model `@cf/meta/llama-3.3-70b-instruct-fp8-fast` | JSON-schema classify + streaming chat |
| Workflow / coordination | `src/workflow.ts` (Workflows) + `src/session.ts` (Durable Object orchestrates and streams) | Timeline panel showing durable steps, retries, a critic-driven revision branch |
| User input via chat or voice | `public/` chat UI with SSE streaming; mic button via browser SpeechRecognition | Live URL |
| Memory or state | DO SQLite (per-session conversation) + D1 (cross-session failure fingerprints) | "Seen before 2×" on the second run |

## Phase 0: accounts and tooling (30 min)
1. `npm install`, then `npx wrangler login`.
2. `npx wrangler d1 create builddoctor` and paste the returned `database_id` into `wrangler.jsonc`.
3. `npm run db:init:local` (local) and `npm run db:init` (remote) to apply `migrations/0001_init.sql`.
4. **Done when:** `npm run typecheck && npm test` pass.

## Phase 1: LLM happy path (2 h)
1. `wrangler dev --remote` (Workers AI has no local emulation, so use `--remote` for AI calls).
2. Exercise `llmJson` with one sample log; confirm the JSON schema constrains the output.
3. Tune `CLASSIFY_SYSTEM` in `src/prompts.ts` until the four samples classify as their `hint` says.
4. **Done when:** all four samples return the expected category with sensible evidence lines.

## Phase 2: Workflow (3 h)
1. Run the workflow end to end from the UI; watch `wrangler tail` and `run_events`.
2. Verify durability: kill `wrangler dev` mid-run (during `summarize-chunk`) and confirm completed steps are not recomputed after restart.
3. Force the critic branch: temporarily make `CRITIC_SYSTEM` stricter and confirm `propose-fix-revision` and `self-check-2` appear in the timeline.
4. **Done when:** the timeline shows all steps with durations and token counts, and a forced failure retries.

## Phase 3: Durable Object memory + streaming chat (2 h)
1. Run a triage, then ask a follow-up ("why not a toolchain mismatch?"). The answer must reference the stored triage.
2. Reload the page: history restores from the DO.
3. **Done when:** follow-ups are grounded in the last triage and survive a refresh.

## Phase 4: Cross-session memory (1 h)
1. Run the same sample twice (or on two devices). Second run's `recall-similar` shows `1 exact` and the card says "Seen before 2×".
2. Check `GET /api/failures`.
3. **Done when:** fingerprint match works across sessions.

## Phase 5: Polish and submit (2 h)
1. `npm run deploy`; put the live URL at the top of the README.
2. Replace `docs/demo.gif` with a real 30-second screen recording (see README).
3. Finish `PROMPTS.md` with every prompt you used after the scaffold; add raw transcripts under `prompt-history/`.
4. Add your own "what I verified" notes to the README (what you deployed, what you tested, what broke).
5. Push to GitHub and paste the repo URL into the application field.

## Risk register

| Risk | Likelihood | Mitigation |
|---|---|---|
| Model returns invalid JSON | Medium | `response_format: json_schema` plus `extractJson` fallback; steps retry 3× |
| Workflow API typing or config drift | Medium | Pin `wrangler` and `@cloudflare/workers-types`; CI runs `tsc` |
| Free-plan limits (Workers AI neurons/day, DO/D1 quotas) | Medium | Samples are small; chunk cap of 6; `MAX_LOG_CHARS` cap |
| Streaming relay is polling-based (600 ms) | Low | Acceptable for a demo; listed as a next step (WebSockets/Agents SDK) |
| Llama gives generic fixes | Medium | Critic step plus memory of previously accepted fixes |
| Time overrun | Medium | Cut order: voice → critic branch → cross-session memory. Core loop (chat → workflow → result) ships first |

## Definition of done
- Live URL works for all 4 samples.
- Second run of the same sample shows "Seen before".
- README has the architecture diagram, GIF, setup steps, honest limitations, and 8 next steps.
- `PROMPTS.md` is complete and truthful.
