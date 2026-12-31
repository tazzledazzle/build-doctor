# BuildDoctor 🩺

An AI agent that triages failing CI builds, built on Cloudflare.

Paste a Gradle, Bazel or GitHub Actions log, or let the GitHub App pick up a failed run. BuildDoctor classifies the failure, proposes fixes, checks them with a second model pass, and remembers the failure for next time.

![BuildDoctor triaging a Gradle dependency conflict, then recognizing it on the second run](demo.gif)

<sub>The demo is an illustrative render of the UI, not a live recording.</sub>

## Contents

- [Why](#why)
- [Features](#features)
- [Architecture](#architecture)
- [Getting started](#getting-started)
- [Usage](#usage)
- [Structured input](#structured-input)
- [GitHub App](#github-app)
- [Evals](#evals)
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
- **Failure memory.** Error lines are normalized and hashed, so the same failure matches across runs.
- **Build-system parsers.** Bazel build event files and Gradle Build Scan data are read as structured input.
- **Semantic recall.** Vectorize finds past failures that are similar, not just identical.
- **GitHub App.** Failed workflow runs are triaged automatically and reported on the PR.
- **Eval harness.** A labeled corpus scores the pipeline, and CI fails if quality drops.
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
  WF -->|embeddings| V[(Vectorize)]
  GH[GitHub] -->|workflow_run webhook| W
  W -->|create| WF
  WF -->|logs, PR comment| GH
  DO -->|poll run_events| D1
```

| Piece | Role |
|---|---|
| **Workers AI** (Llama 3.3 70B) | Chunk summaries, classification, fixes, critic review, chat |
| **Workflows** (`TriageWorkflow`) | Durable, retried steps with parallel fan-out and a revision branch |
| **Durable Objects** (`ChatSession`) | One per session: conversation memory, starts runs, relays progress |
| **D1** | Failure fingerprints, run results and step timelines |
| **Vectorize** | Embeddings of failure signatures (`bge-base-en-v1.5`) |
| **Static Assets** | Chat UI with no build step |

The pipeline:

Webhook runs add `fetch-logs` at the start and `report PR` at the end.

```
normalize → summarize chunks (parallel) → classify → recall similar → propose fix → self-check → persist → index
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
npx wrangler vectorize create builddoctor-failures --dimensions=768 --metric=cosine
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

## Structured input

Paste either of these into the chat instead of a log. BuildDoctor reduces it to failures, cache facts and variables, with secrets removed, before anything is stored or sent to the model.

**Bazel** (Build Event Protocol, JSON form):

```bash
bazel test //... --test_output=errors --build_event_json_file=bep.ndjson
```

Without `--test_output=errors`, the file only points to test logs on the build machine, so assertion messages are lost. The binary and text formats aren't supported.

**Gradle** (Build Scan data from the [Develocity API](https://docs.develocity.ai/2026.4/reference/develocity-api/)). This needs a Develocity server: scans published to `scans.gradle.com` can't be exported.

```bash
auth="Authorization: Bearer $DEVELOCITY_ACCESS_KEY"
curl -H "$auth" "$SERVER/api/builds/$ID?models=gradle-attributes&models=gradle-build-cache-performance" > build.json
curl -H "$auth" "$SERVER/api/failures/builds/$ID" > failures.json
jq -c . build.json failures.json > scan.ndjson    # paste this
```

**Variables.** Built-in and user-defined settings are kept under a namespace, so equal names never collide: `define:env` and `value:env` are different variables. Repeated values are all kept.

| Source | Namespaces |
|---|---|
| Bazel | `define`, `build_flag` (Starlark flags), `build_metadata`, `workspace_status`, `action_env`, `test_env`, `exec_property`, `make_variable[…]`, `option` |
| Gradle | `value`, `tag`, `link`, `build_option`, `environment`, `develocity_setting` |

Bazel's event stream records only options that differ from their defaults. Develocity reports Gradle's build options with defaults included.

Secret redaction matches names and common token shapes. It's best-effort, so don't rely on it for a public deployment.

## GitHub App

1. Deploy BuildDoctor, then [create a GitHub App](https://github.com/settings/apps/new). Keep it private: anyone who can install it spends your model quota.
2. Set the webhook URL to `https://<your-worker>/api/github/webhook` and choose a webhook secret.
3. Grant repository permissions **Actions: read** and **Pull requests: write**, and subscribe to **Workflow run**.
4. Generate a private key, then store the three values:

   ```bash
   npx wrangler secret put GITHUB_APP_ID
   npx wrangler secret put GITHUB_WEBHOOK_SECRET
   npx wrangler secret put GITHUB_PRIVATE_KEY < your-app.private-key.pem
   ```

5. Install the App on a repository.

When a workflow run fails or times out, BuildDoctor reads up to 3 failed jobs and keeps one comment per PR up to date. PRs from forks are triaged but not commented on, because GitHub doesn't link them in the webhook.

## Evals

```bash
export CLOUDFLARE_ACCOUNT_ID=…
export CLOUDFLARE_API_TOKEN=…          # needs Workers AI access
npm run eval
```

The harness runs each case in `eval/cases.jsonl` through the same code the Workflow uses, without memory. It fails below 75% category accuracy or 60% fix relevance (`EVAL_MIN_ACCURACY`, `EVAL_MIN_RELEVANCE`).

"Fix relevance" means one proposed fix names the things a working fix has to touch. It doesn't prove the fix works.

The corpus is a small seed set of 8 cases: the 4 samples and 4 synthetic logs. To grow it with real failures:

```bash
npm run eval:collect -- owner/repo 20  # needs `gh auth login`
```

Collected cases are unlabeled and skipped until you set `category` and `fixMentions`. Redaction is best-effort, so read every log before you commit it.

CI runs the eval when prompts or pipeline code change. Add `CLOUDFLARE_ACCOUNT_ID` and `CLOUDFLARE_API_TOKEN` as repository secrets.

## API

`:id` is a client-generated session ID of 8 to 64 letters, digits or hyphens.

| Method | Path | Purpose |
|---|---|---|
| `POST` | `/api/session/:id/chat` | Send `{message}` or `{sampleId}`. Returns an SSE stream of `step`, `token`, `result`, `error` and `done` events |
| `GET` | `/api/session/:id/history` | Restore the conversation |
| `DELETE` | `/api/session/:id/reset` | Clear session memory |
| `GET` | `/api/samples` | List the sample logs |
| `GET` | `/api/failures` | List recently learned failures from the chat UI |
| `POST` | `/api/github/webhook` | Signed GitHub `workflow_run` events |

## Development

```bash
npm run typecheck
npm test              # pipeline helpers, recall, webhook, scoring
```

```
src/          Worker, ChatSession DO, TriageWorkflow, LLM and prompt modules
public/       Static chat UI
samples/      Failing-build logs
migrations/   D1 schema
test/         Unit tests
eval/         Labeled corpus, scorer and collector
docs/         Architecture diagram and implementation plan
scripts/      Demo GIF generator
```

## Limitations

- Progress streaming polls D1 every 600 ms. It's simple, but not push-based.
- Fix quality depends on the model. The critic cuts down generic answers but doesn't eliminate them.
- The eval corpus is far too small to trust the score. It needs 100+ labeled real failures.
- The semantic similarity cutoff (0.82) is a starting guess, and new vectors take a few seconds to become searchable.
- Categories and log heuristics were tuned on a handful of logs, not a real corpus.

## Roadmap

1. **Bigger corpus.** 100+ labeled real CI failures.
2. **Fix outcomes.** Record whether a suggested fix turned CI green, and rank past fixes by it.
3. **Push-based streaming.** Replace D1 polling with WebSockets, and add human approval before any auto-fix.
4. **Auto-fix PRs.** For low-risk fixes (version pins, JVM args, retries), open a PR and record whether CI passed.
5. **Flaky-test analytics.** Track per-test failure rates, label or quarantine flakes, and chart trends.
6. **Voice triage.** Use Cloudflare Realtime so an on-call engineer can talk through a failure hands-free.

## Contributing

Issues and pull requests are welcome.

1. Open an issue first for anything larger than a small fix.
2. Run `npm run typecheck` and `npm test` before you submit.
3. Keep each PR to one change and say how you verified it.

## Security and privacy

BuildDoctor is a demo. The chat UI and API have **no authentication**; only the GitHub webhook is verified.

- Failures from the chat UI are shared: anyone can read their root causes and fix titles at `/api/failures`.
- GitHub App failures are scoped to their repository and never appear there or in another repository.
- Failed job logs are sent to Workers AI. Comments are built from those logs, so mentions, links and HTML are neutralized.
- Don't paste logs with secrets, tokens or internal names into a public deployment.
- Add access control before using it with real CI data.

Please report vulnerabilities privately to the maintainer rather than in a public issue.

## License

[MIT](LICENSE) © 2026 Terence Schumacher

## Acknowledgments

- Built with [Cloudflare Workers](https://developers.cloudflare.com/workers/) and Meta's Llama 3.3.
- Scaffolded with AI assistance. The full record is in [PROMPTS.md](PROMPTS.md).
