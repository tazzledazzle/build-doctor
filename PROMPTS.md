# Prompt history

The Cloudflare assignment says AI-assisted coding is encouraged but prompt history must be submitted. This file is that record.

**How this project was built:** the idea, architecture and scaffold were produced in a conversation with Claude (Anthropic). The author reviewed the output, typechecked it, ran the unit tests, and iterated.

> ⚠️ **Before you submit:** append every later prompt (Claude, Cursor, Copilot, etc.) in the same format, and export the raw transcripts into `/prompt-history/`. Do not edit earlier entries to look cleaner; reviewers value an honest trail.

## How to export raw transcripts
- **Claude.ai chat:** open the conversation → share/export, or copy the thread into `prompt-history/claude-scaffold.md`.
- **Claude Code:** transcripts are JSONL under `~/.claude/projects/<project>/`; copy the relevant session files into `prompt-history/`.
- **Other tools:** paste exported chat or save the prompt panel contents.

## Session 1: choose the project and scaffold the repo

### Prompt 1 (user)
> help me come up with a project that satisfies this job application fast tracking
>
> *(attached: screenshot of the Cloudflare optional assignment: build an AI-powered application with an LLM (Llama 3.3 on Workers AI recommended), workflow/coordination (Workflows, Workers or Durable Objects), user input via chat or voice (Pages or Realtime), and memory or state; AI-assisted coding encouraged, prompt history required)*

**Outcome:** Claude proposed *BuildDoctor*, a CI-failure triage agent, mapped to the four required components, plus a 2-day scope and two alternatives. The author picked BuildDoctor because it builds on their Gradle/Bazel/CI background.

### Prompt 2 (user)
> Yes scaffold the repo, come up with a detailed implementation plan including the typescript code, the 3-4 canned sample logs, prompt history, 30 second gif, architecture diagram, and the what I'd do next section with 8 different ideas

**Outcome:** Claude generated the repo: Worker router, `ChatSession` Durable Object, `TriageWorkflow`, D1 migration, static chat UI, 4 sample logs, unit tests, this file, the architecture diagram, a demo-GIF generator, and the docs. It ran `tsc --noEmit` and `vitest` and fixed two type errors found along the way (a Workflows delay literal and a missing `WorkflowStepConfig` import).

## Session 2 (2026-12-30): README, license and roadmap items 1–3

Tool: Claude Code in VS Code (Claude Sonnet 5.6). Prompts are verbatim.

### Prompt 3 (user)
> Update @README.md by adding @demo.gif to it, update it also to have common open source project sections and professionalize things so that it's clean, crisp, and sounds like me

**Outcome:** Claude rewrote the README with the demo GIF and standard sections. It replaced the documented `npm run dev -- --remote` with `npm run dev`, because Workflows don't run under `--remote`.

### Prompt 4 (user)
> MIT

**Outcome:** Claude added `LICENSE`, the README license section and the `license` field in `package.json`.

### Prompt 5 (user)
> from the @README.md , implement Roadmap items 1, 2, and 3

**Outcome:** Claude added the eval harness (`eval/`, CI workflow), the GitHub App webhook and PR comments, and Vectorize semantic recall. It moved the LLM stages into `src/pipeline.ts` so evals and the Workflow share them, and scoped failure memory per repository so private failures aren't public. The typecheck, 17 tests and a dry-run build passed. A local run used a stubbed model and a fake GitHub server. Not verified against real Workers AI, Vectorize or GitHub. The eval corpus has 8 cases (4 samples, 4 synthetic), short of the 100+ real failures in the roadmap.

### Prompt 6 (user)
> update the architecture.svg and add this session to PROMPTS

**Outcome:** Claude redrew `docs/architecture.svg`, re-rendered `docs/architecture.png` from it and added this session.

### Prompt 7 (user)
> copy the session over and redact the local file paths and email addresses

**Outcome:** Claude copied this session's Claude Code transcript to `prompt-history/`, with local file paths, the local username and email addresses replaced by placeholders. It does not include the Session 1 conversation.

### Prompt 8 (user)
> yes

**Outcome:** Approved trimming the copy. Claude removed harness metadata, injected system context, model thinking and output about other projects, leaving a note at the top of the file.

## Author's decisions and edits (fill in as you go)

| Date | Tool | What I asked | What I kept / changed / rejected |
|------|------|--------------|-----------------------------------|
| 2026-12-30 | Claude Code | Choose a license | Chose MIT |
| 2026-12-30 | Claude Code | Which roadmap items to build | Chose items 1–3: evals, GitHub App, semantic recall |

## Where AI helped vs. where I decided
- **AI-generated first draft:** scaffolding, boilerplate, sample logs, docs structure.
- **Human decisions to document:** scope cuts, retry/timeout values, category list, which "next steps" are realistic, anything you verified by deploying and testing it for real.
