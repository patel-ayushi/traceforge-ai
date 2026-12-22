# TraceForge AI: Forge integration report

TraceForge AI is created by Ayushi Patel and Rachit Patel.

Status: 2026-12-22, 00:10 PST. **The app runs inside Jira on the demo site (development environment) and has created real work items. The same code is deployed to production.** Production (version 2.1.0) is installed on the demo site, where the finished example opens. The judge installation page opens, but installing through the link has not been tried on another site. One system design and one AI Architect answer were generated live on Forge; an engineering plan was not.

## Summary

| Area | State |
|---|---|
| Forge backend, storage, background jobs, Groq provider | Built, tested with mocks |
| Jira discovery, hierarchy mapping, publishing, recovery | Built, tested against a simulated Jira |
| Publishing screens and browser-built design PDF | Built, checked in a local simulation of the hosted app |
| Local development app | Still works |
| Registration, `forge lint`, development deployment (version 3.2.0), installation | Done |
| App opened in Jira, real Jira test, one live Groq call from Forge | Done, see [Real Jira test](#real-jira-test) |
| Production deployment (version 2.1.0) | Done, installed on the demo site with the Forge CLI; home page, example design and plan open, and one live AI Architect question was answered. Nothing was published from there |
| One live system design from the Relay sample | Done, see [Live design run](#live-design-run) |
| One live AI Architect answer in production | Done: "Why PostgreSQL?" on the example, 1 request, 4,127 tokens, design unchanged |
| Upload of an own PRD file, live design change through chat, live plan generation on Forge | **Not executed** |
| Sharing with anyone, installation page and privacy policy | Enabled by the owner; an installation through the link is **not executed**: the page refused the demo site because the development copy is already there |

## Architecture

Before, the browser talked to a local Node server with SQLite, and Jira publishing was not part of the AI app. The old Forge entry point used Forge LLM, Confluence and Rovo.

Now one React interface and one engine run in two environments:

| | Local development | Deployed app |
|---|---|---|
| Start | `npm run dev` | Jira, Apps, TraceForge AI |
| Transport | HTTP | Forge bridge, resolver `api` with the same paths |
| Storage | SQLite | Forge Key-Value Store and Object Store |
| AI work | In the server process | Queue worker |
| Design PDF | Local Chrome | Built in the browser with pdf-lib |
| Jira publishing | Not offered | Yes |

Prompts, schemas, validation, repair and the plan format are shared and unchanged.

## Backup

`/Users/Ayushi/Desktop/traceforge-ai-backups/20261221-225847` holds the app, both databases, checksums and `RESTORE.md` with the restore steps.

## Files

| Files | Purpose |
|---|---|
| `manifest.yml`, `src/index.ts`, `src/forge/index.ts` | Modules, permissions, entry points |
| `src/forge/api.ts` | Request router, ownership checks, publishing API |
| `src/forge/hostedRepo.ts`, `packed.ts` | Project storage |
| `src/forge/worker.ts`, `gate.ts` | Background jobs, rate limits |
| `src/forge/samples.ts`, `src/forge/samples/` | Bundled example and synthetic test plan |
| `src/publish/` | Discovery, mapping, descriptions, publisher |
| `src/agent/groq.ts` | Groq provider, moved from `server/` and shared |
| `src/agent/harness.ts`, `src/agent/plan/service.ts` | Optional hand-off of a job to a worker |
| `src/app/designPdf.ts`, `src/app/pdf.ts` | Browser PDF; fix for lost typographic hyphens |
| `static/ui/src/local/` | Transport, publishing screens, hosted wording, Jira keys in the plan |
| `scripts/hosted-simulation.ts` | Offline simulation of the hosted app |
| `src/forge/legacy/` | Previous Forge, Confluence and Rovo code, not deployed |

## Forge configuration

- **App ID:** `ari:cloud:ecosystem::app/ffc88dfd-8287-4949-a05e-5287e9af6932`, Developer Space "TraceForge".
- **Modules:** `jira:globalPage`, resolver, queue consumer (up to 900 s), Object Store.
- **Scopes:** `read:jira-work`, `write:jira-work`, `storage:app`, `read:board-scope:jira-software`, `read:project:jira`, and for story points on the board `read:issue:jira-software`, `write:issue:jira-software`, `read:issue-details:jira`.
- **Egress:** `api.groq.com`, backend only.
- **Runtime:** Node.js 24.

## Storage

Records are compressed JSON, split when they exceed the storage value limit. Uploaded PDF and DOCX originals and the design PDF are in the Object Store under a prefix for the uploading user. Forge separates installations and environments. Inside an installation, every request checks that the project belongs to the signed-in user. The local database is never uploaded; only one selected example is bundled.

## Groq

The key is an encrypted Forge variable read only by the backend. It is not in the browser bundles (scanned) and is redacted from logs. Each installation has a daily cap of 200 requests and 150,000 tokens. The key's own account limit is shared by all installations, so it can be reached earlier.

## Background jobs

A request stores the job and returns its ID. The worker runs in bounded steps. If a rate-limit wait is longer than 4 seconds, it saves its progress and queues a continuation. Completed model replies are stored, so a continued job does not pay for them twice. Duplicate events are ignored, and a job whose worker died is restarted by the status poll.

## Jira integration

- **Discovery:** projects, work types with levels, fields, priorities, link types and permissions are read at run time. Nothing is hardcoded.
- **Mapping:** Jira accepts a parent only from the level directly above. If Initiative is more than one level above Epic, one item per missing level is added.
- **Recovery:** items are recorded as "in flight" before each create request. If the result is unknown, Jira is searched first; only items confirmed absent twice, after at least 25 seconds, are created again.
- **Order:** Initiative, documents, added levels, Epics, Stories/Tasks/Bugs, Subtasks, links, verification.
- Publishing runs as the signed-in user, so the page must stay open. Closing it pauses the work.

## Test results

281 of 281 automated tests pass (224 existed before). Type checks and both interface builds pass.

| Area | Evidence |
|---|---|
| Storage, ownership, versions, plan format | Mocked |
| Checkpoints, dead worker, duplicate events, cancel, daily cap | Mocked |
| Hierarchy cases A to E, mandatory fields, permissions | Mocked |
| Lost answers, HTTP 429, partial failure, repeated clicks | Mocked |
| 112 items, 40 links and 2 documents through the real screens | Local simulation, simulated Jira |
| Local app starts with the changed code | Local, mock AI |
| `forge lint`, deployment, installation | Passed, Forge development environment |
| Work items, parents, story points, attachments, repeat publishing | Real Jira API, project TF |
| Dependency link | Real Jira API: created, but in the wrong direction. Fixed in code; the fix is tested with mocks only |
| Live Groq call from Forge | Live, once: 324 ms, 103 tokens, synthetic text |
| System design in the Forge queue worker | Live, once |
| Chat question in the queue worker | Live, once, in production |
| Plan generation and design changes in the queue worker, upload of a PRD file in Jira | **Not executed** |

### Real Jira test

Run on 2026-12-21 in project TF from the deployed development app, with the synthetic sample only.

The preflight changed nothing. It found that TF has Initiative (level 3) but no work type at level 2 in its scheme, so an Initiative cannot be the parent of an Epic. Jira settings were not changed to force this. The app started at Epics, so **5 items were created instead of 7** (no Initiative and no Feature).

| Item | Type | Parent | Story points |
|---|---|---|---|
| [TF-1](https://one-atlas-a9t6y.atlassian.net/browse/TF-1) | Epic | none | |
| [TF-2](https://one-atlas-a9t6y.atlassian.net/browse/TF-2) | Story | TF-1 | 3 |
| [TF-3](https://one-atlas-a9t6y.atlassian.net/browse/TF-3) | Task | TF-1 | 2 |
| [TF-4](https://one-atlas-a9t6y.atlassian.net/browse/TF-4) | Bug | TF-1 | 1 |
| [TF-5](https://one-atlas-a9t6y.atlassian.net/browse/TF-5) | Sub-task | TF-2 | |

These values were read back from Jira, not from the app.

- **Attachments:** the PRD (4,161 bytes) and the design PDF (815,015 bytes) are on TF-1 and download completely.
- **Duplicates:** after a reload the app showed the published result. Choosing TF again replaced the Publish button with "Plan v1 was already published to TF". Counted in Jira afterwards: still 5 items and 2 attachments.
- **Story points:** the field is not on TF's create form, so the app sets it through the board. The field is hidden on Tasks and Bugs in TF's settings, but the board reads the values.
- **Defect found:** the plan says TASK-001 blocks STORY-001, but Jira recorded TF-2 (Story) blocks TF-3 (Task). Jira treats the item sent as `inwardIssue` as the blocker. The code was corrected and deployed. The wrong link on the test items is still there.

### Live design run

Run once on 2026-12-22 (UTC) from the built-in Relay sample PRD in the deployed development app.

| Measure | Result |
|---|---|
| Outcome | Succeeded: 36 sections, 31 requirements, 10 components, 7 decisions |
| Time | About 7 minutes, mostly waiting for the limit of 8,000 tokens per minute |
| Usage | 13 AI requests, 44,210 tokens (the estimate was 10 requests and 30,000 tokens) |
| Worker | 13 runs with 12 continuations; four malformed model replies were retried automatically |

The design was still there after a reload, and the high-level architecture diagram rendered. Two display errors were found and fixed: the chat message showed only the usage of the last worker run, and the language check warned about .NET although the PRD allows "TypeScript, .NET". The Relay design made before the fix still shows both.

## Known limitations

- The corrected direction of "blocks" links has not been published to real Jira again.
- The Initiative and Feature levels were tested only against the simulated Jira, because TF does not support them.
- Engineering plan generation and design changes through the AI Architect have not run live on Forge.
- Plan changes are not synchronised to existing work items.
- The bundled example plan has 19 known gaps in must-have requirements.

## Costs

Expected Forge cost is 0 USD at demo volume. Forge bills usage above the monthly free allowance to the owner of the Developer Space. Forge LLM is not used. Groq runs on the free tier.

## Manual steps still required

1. Installing once through the link on a Jira site that does not have TraceForge AI, if one is available.
