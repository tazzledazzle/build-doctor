# Prompt history

The Cloudflare assignment says AI-assisted coding is encouraged but prompt history must be submitted. This file is that record.

**How this project was built:** the idea, architecture and scaffold were produced in a conversation with Claude (Anthropic). The author reviewed the output, typechecked it, ran the unit tests, and iterated.

> ⚠️ **Before you submit:** this log covers the scaffolding session. Append every later prompt (Claude, Cursor, Copilot, etc.) in the same format, and export the raw transcripts into `/prompt-history/`. Do not edit earlier entries to look cleaner; reviewers value an honest trail.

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

## Author's decisions and edits (fill in as you go)

| Date | Tool | What I asked | What I kept / changed / rejected |
|------|------|--------------|-----------------------------------|
| _YYYY-MM-DD_ | Claude | _e.g. "tighten the classify prompt"_ | _e.g. "kept schema, rewrote rules"_ |

## Where AI helped vs. where I decided
- **AI-generated first draft:** scaffolding, boilerplate, sample logs, docs structure.
- **Human decisions to document:** scope cuts, retry/timeout values, category list, which "next steps" are realistic, anything you verified by deploying and testing it for real.
