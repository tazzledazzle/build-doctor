# BuildDoctor 🩺

An AI agent that triages failing CI builds, built on Cloudflare.

Paste a Gradle, Bazel or GitHub Actions log. BuildDoctor classifies the failure, proposes fixes, checks them with a second model pass, and remembers the failure for next time.

![BuildDoctor triaging a Gradle dependency conflict, then recognizing it on the second run](demo.gif)

<sub>The demo is an illustrative render of the UI, not a live recording.</sub>

## Contents

- [Why](#why)
- [Features](#features)
- [Architecture](#architecture)
- [Getting started](#getting-started)
- [Usage](#usage)
- [API](#api)
- [Development](#development)
- [Limitations](#limitations)
- [Roadmap](#roadmap)
- [Contributing](#contributing)
- [Security and privacy](#security-and-privacy)
- [License](#license)
- [Acknowledgments](#acknowledgments)

## Why

CI logs are huge and noisy, failures repeat, and the right fix often depends on what happened last time. I wanted a tool that reads the log for you and keeps that history.

## Features

- **Durable triage pipeline.** Each step retries on its own, and completed steps never re-run.
- **Failure memory.** Error lines are normalized and hashed, so the same failure matches across runs and repos.
- **Structured classification.** Categories come from a closed set, enforced with a JSON schema.
- **Critic loop.** A second pass rejects generic or unsupported fixes and triggers one revision.
- **Bounded cost.** At most 6 log chunks are summarized, favoring the error-dense ones plus head and tail.
- **Live timeline.** Steps, durations and token counts stream to the chat UI as they happen.
- **Follow-up chat.** Ask questions about the result, by text or by voice (in browsers with speech recognition).

## Architecture

```mermaid
flowchart LR
  UI[Browser chat UI] -->|POST /chat, SSE| W[Worker router]
  W -->|stub.fetch| DO[(ChatSession DO<br/>SQLite memory)]
  DO -->|create| WF[TriageWorkflow]
  DO -->|stream follow-ups| AI
  WF -->|env.AI.run| AI[Workers AI<br/>Llama 3.3 70B]
  WF -->|events, memory| D1[(D1)]
  DO -->|poll run_events| D1
```

| Piece | Role |
|---|---|
| **Workers AI** (Llama 3.3 70B) | Chunk summaries, classification, fixes, critic review, chat |
| **Workflows** (`TriageWorkflow`) | Durable, retried steps with parallel fan-out and a revision branch |
| **Durable Objects** (`ChatSession`) | One per session: conversation memory, starts runs, relays progress |
| **D1** | Failure fingerprints, run results and step timelines, shared across sessions |
| **Static Assets** | Chat UI with no build step |

The pipeline:

```
normalize → summarize chunks (parallel) → classify → recall similar → propose fix → self-check → persist
                                                                                        │
                                                                      rejected: revise once, re-check
```

## Getting started

### Prerequisites

- Node.js and npm
- A Cloudflare account. Workers AI has no local simulation, so model calls run on your account, even in development.

### Install

From the project root:

```bash
npm install
npx wrangler login
npx wrangler d1 create builddoctor    # paste the database_id into wrangler.jsonc
npm run db:init:local                 # apply migrations locally
```

### Run locally

```bash
npm run dev
```

### Deploy

```bash
npm run db:init                       # apply migrations to the remote database
npm run deploy
```

## Usage

Open the app and pick a sample, or paste your own log. Run the same sample twice to see the memory kick in.

| Sample (`samples/`) | Expected triage |
|---|---|
| `gradle-dependency-conflict.txt` | `DEPENDENCY_RESOLUTION`: `jackson-bom` strictly pins databind 2.15.2, but `ingest-client` needs 2.18.0 |
| `bazel-cache-miss.txt` | `CACHE_MISS`: a stamped genrule (`BUILD_TIMESTAMP`) invalidates ~2.6k actions, the remote cache is flaky, and CI times out |
| `flaky-test.txt` | `FLAKY_TEST`: a `Thread.sleep(50)` race, and `failOnPassedAfterRetry` fails the build |
| `gradle-oom-killed.txt` | `OUT_OF_MEMORY`: `-Xmx6g` and 8 workers on a 7 GB runner end in a kernel OOM kill (exit 137) |

## API

`:id` is a client-generated session ID of 8 to 64 letters, digits or hyphens.

| Method | Path | Purpose |
|---|---|---|
| `POST` | `/api/session/:id/chat` | Send `{message}` or `{sampleId}`. Returns an SSE stream of `step`, `token`, `result`, `error` and `done` events |
| `GET` | `/api/session/:id/history` | Restore the conversation |
| `DELETE` | `/api/session/:id/reset` | Clear session memory |
| `GET` | `/api/samples` | List the sample logs |
| `GET` | `/api/failures` | List recently learned failures |

## Development

```bash
npm run typecheck
npm test              # fingerprint stability, chunking, log detection
```

```
src/          Worker, ChatSession DO, TriageWorkflow, LLM and prompt modules
public/       Static chat UI
samples/      Failing-build logs
migrations/   D1 schema
test/         Unit tests for pure helpers
docs/         Architecture diagram and implementation plan
scripts/      Demo GIF generator
```

## Limitations

- Progress streaming polls D1 every 600 ms. It's simple, but not push-based.
- Fix quality depends on the model. The critic cuts down generic answers but doesn't eliminate them.
- There's no eval harness yet.
- Categories and log heuristics were tuned on four samples, not a real corpus.

## Roadmap

1. **Eval harness.** 100+ labeled real CI failures, scored for category accuracy and "did the fix work" on every prompt change.
2. **GitHub App.** On `workflow_run.failed`, fetch the job logs, triage them and comment on the PR.
3. **Semantic recall.** Use Vectorize and Workers AI embeddings to match similar failures, not just identical fingerprints.
4. **Build-system parsers.** Read Bazel's Build Event Protocol and Gradle build scans as structured input. More accurate, far fewer tokens.
5. **Push-based streaming.** Replace D1 polling with WebSockets, and add human approval before any auto-fix.
6. **Auto-fix PRs.** For low-risk fixes (version pins, JVM args, retries), open a PR and record whether CI passed.
7. **Flaky-test analytics.** Track per-test failure rates, label or quarantine flakes, and chart trends.
8. **Voice triage.** Use Cloudflare Realtime so an on-call engineer can talk through a failure hands-free.

## Contributing

Issues and pull requests are welcome.

1. Open an issue first for anything larger than a small fix.
2. Run `npm run typecheck` and `npm test` before you submit.
3. Keep each PR to one change and say how you verified it.

## Security and privacy

BuildDoctor is a demo and has **no authentication**.

- Root causes and fix titles are stored in a shared table that anyone can read at `/api/failures`.
- Don't paste logs with secrets, tokens or internal names into a public deployment.
- Add access control before using it with real CI data.

Please report vulnerabilities privately to the maintainer rather than in a public issue.

## License

No license has been chosen yet, so all rights are reserved.

## Acknowledgments

- Built with [Cloudflare Workers](https://developers.cloudflare.com/workers/) and Meta's Llama 3.3.
- Scaffolded with AI assistance. The full record is in [PROMPTS.md](PROMPTS.md).
