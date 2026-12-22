# TraceForge AI

> **Current version (2026-12-21).** TraceForge AI runs on Atlassian Forge inside Jira: PRD, system design, AI Architect chat, engineering plan, and publishing to real Jira work items. AI runs on GroqCloud (`openai/gpt-oss-120b`), called only from the backend.
>
> - Install and tour: [`docs/TraceForge-Judge-Installation-Guide.md`](docs/TraceForge-Judge-Installation-Guide.md)
> - Architecture, tests and limits: [`docs/TraceForge-Forge-Integration-Report.md`](docs/TraceForge-Forge-Integration-Report.md)
> - Local development: `npm run dev`
> - Created by **Ayushi Patel and Rachit Patel**
>
> The rest of this file describes the earlier version (Forge LLM, Confluence, 32 sections). That code is kept in the repository but is not what is deployed.

**Every requirement. Every decision. Every ticket. Connected.**

TraceForge AI is an Atlassian Forge app for Jira (Codegeist 2026, *Apps for Software Teams*). It turns a product requirements document into:

1. cited requirements,
2. explicit engineering assumptions,
3. a reviewed 32-section system design,
4. an approved, frozen design PDF,
5. a traceable Jira engineering plan.

The plan's completeness is audited against an independent inventory of engineering obligations.

```
PRD (PDF/DOCX/MD/TXT or Confluence)
  → requirements with paragraph citations & provenance labels
  → assumption engine (low / base / high scenarios → capacity)
  → architecture engine (scored alternatives, eliminations, ADRs, cost)
  → Design Studio (live document + AI architect chat, immutable versions)
  → one approval (summary first) → frozen snapshot + PDF
  → engineering decomposition (domains A–L, org defaults, estimates)
  → coverage audit + bounded refinement loop
  → idempotent Jira publishing (hierarchy detection, permissions, retry)
  → plan screen: hierarchy · coverage · traceability graph · dependencies · gaps
```

> **Honesty first.**
>
> - Coverage is measured against TraceForge's own obligation inventory. It is never a guarantee of completeness.
> - Every figure in the UI and in this repository is computed by the code. The benchmarks in [`benchmarks/RESULTS.md`](benchmarks/RESULTS.md) are reproducible with `npm run bench`.
> - The deterministic engine and the local preview are labelled as such wherever they appear.

## What's in the box

| Area | Where | Notes |
|---|---|---|
| Deterministic core | `src/core/` | Parsing, measures, requirements, assumptions, technology catalog, architecture scoring, cost, document (32 sections), studio (versions/patches), conversation, obligations, decomposition, coverage. Pure TypeScript, no platform dependencies. |
| Optional AI layer | `src/core/ai.ts` | Forge LLM for extra cited requirements, interpreting ambiguous change requests, and narrative answers. Every AI output is validated: citations must exist, patch operations must pass schema and catalog checks, and answers may not contain numbers absent from the computed facts. Any other output falls back to the deterministic engine, and that is labelled. |
| Application service | `src/app/service.ts` | One service used by the Forge resolvers, the browser preview and the tests. It covers runs, revisions, chat, approval, publishing, the gap test, downloads, the graph and Rovo lookups. Runs are isolated per user. |
| Jira publisher | `src/app/jira.ts` | Detects hierarchy and fields, pre-flights permissions, creates in bulk in batches of 50 with entity properties for crash recovery, adds Blocks/Relates links and attachments, and supports partial failure plus retry. |
| PDF | `src/app/pdf.ts` | pdf-lib output: cover with content fingerprint, table of contents, all sections, tables and an architecture layer view. |
| Forge backend | `src/forge/` | Resolvers, KVS store, asUser Jira/Confluence clients, Forge LLM client, async queue consumer for AI enrichment, and 3 Rovo actions. |
| UI | `static/ui/` | React 18 Custom UI: landing, 3-panel resizable Design Studio, approval modal, plan screen with React Flow graph. Light and dark themes. |
| Local preview | `static/ui/src/preview.ts` | The same service runs in the browser with IndexedDB storage and a **simulated Jira**, with no AI. It is clearly bannered as such. |
| Samples | `samples/` | Two original PRDs: *Relay* (real-time chat on Azure) and *Orderly* (order management on AWS). They produce deliberately different architectures. |
| Tests | `tests/`, `benchmarks/` | vitest suites (deterministic core, plus mocked-LLM agent tests in `tests/agent.test.ts`), plus a coverage benchmark covering inventory recall, ablation, mutation and robustness. |

## Local AI System Architect (GroqCloud)

The local app is an AI System Architect: upload a PRD and get a project-specific system design. You can question it, change it in conversation, version it, approve it and download it as a PDF. Its scope ends at the approved design document. It creates no Jira issues and makes no Forge calls.

Requires Node 22.5+ (it uses `node:sqlite`) and, for PDF export, Google Chrome, Chromium or Microsoft Edge.

```bash
npm install
```

```bash
npm --prefix static/ui install
```

Configure the GroqCloud key on the server side only. The key is read from your key file, stored in `.secrets/server.env` (mode 0600, git-ignored) and never printed:

```bash
textutil -convert txt -stdout /path/to/your-groq-key.rtf | npm run configure:groq
```

Start the app. A single process serves the API and the UI on loopback:

```bash
npm run dev
```

Open http://localhost:5178. The header shows the *verified* AI status, for example `AI Connected · GroqCloud · GPT-OSS-120B`. The status is only "connected" after the provider confirms the key and the model, never just because a key is present.

| Layer | Where |
|---|---|
| Agent core (portable, no Node APIs) | `src/agent/`: requirements analyst, principal architect and technical writer pipeline; Studio agent with an allowlisted tool registry; generic dependency-aware change engine; capacity evaluator; Mermaid diagrams from the model; 36-section registry; validation; versioned state schemas |
| Local server | `server/`: GroqCloud client (strict JSON outputs, tool calling, Retry-After and backoff), request scheduler for the free-tier limits, SQLite persistence (`.data/`), redacting logger, PDF via headless Chrome |
| UI (local mode) | `static/ui/src/local/`: upload and samples, live generation progress with cancel and resume, AI Studio (document and chat, versions, compare, undo, approve, downloads) |

Free tier: 10 requests/min, 100 requests/day, 8K tokens/min and 200K tokens/day. A new design takes about 9 requests and several minutes, because each request must fit the per-minute token limit. Progress, waits and token use are shown in the UI.

`npm run dev:preview` still starts the older browser-only preview (simulated Jira, no AI), which is labelled as such.

## Tests and benchmarks

```bash
npm test
```

```bash
npm run bench
```

- `npm test` runs all unit, integration and property tests: 62 at the time of writing.
- `npm run bench` recomputes `benchmarks/RESULTS.md` and `benchmarks/results/latest.json`.
- Typecheck: `npm run typecheck` and `npx --prefix static/ui tsc --noEmit -p static/ui/tsconfig.json`.
- Optional scripted UI walkthrough: [`scripts/demo-walkthrough.mjs`](scripts/demo-walkthrough.mjs). It needs `puppeteer-core` and a local Chrome, and writes the screenshots in `docs/screenshots/`.

## Deploy to your Atlassian site (Forge)

These steps need **your** Atlassian account and API token, so they must be run by you.

1. Install a Node version supported by the current Forge CLI: `^22.23.4`, `^24.22.1` or `>=26.12.1`. Then install the CLI:
   ```bash
   npm install -g @forge/cli
   ```
2. Log in with your own API token (create one at id.atlassian.com → Security → API tokens):
   ```bash
   forge login
   ```
3. Register the app. This replaces the placeholder `app.id` in `manifest.yml`:
   ```bash
   forge register
   ```
4. Build the UI and deploy:
   ```bash
   npm install && npm --prefix static/ui install && npm run build:ui
   ```
   ```bash
   forge deploy -e development
   ```
5. Install on your site. Use a test site and a test project:
   ```bash
   forge install -e development --product jira --site <your-site>.atlassian.net
   ```
6. Open **Apps → TraceForge AI** in Jira.

**Judges and other sites.** Deploy to production with `forge deploy -e production`. Then, in the Atlassian Developer Console (your app → Distribution), enable sharing and use the generated installation link. The app runs entirely on Atlassian's infrastructure, so it does not depend on any personal computer staying online.

**AI and Rovo availability.**

- The Forge LLM (`@forge/llm`, module `llm`) and Rovo agents depend on what Atlassian enables for your site and app.
- When no model is available, or a call fails or exceeds quota, TraceForge uses its deterministic engine and shows **"Deterministic engine"** with the reason.
- The Rovo agent *TraceForge Architect* appears only on sites with Rovo.

## Security and trust model

- **PRD content is untrusted data.**
  - Instruction-like text in a PRD is flagged as a critical issue and excluded from the requirements.
  - Model prompts fence it and state that it is data.
  - No PRD content can trigger an external action. The only action that writes to Jira is the user's explicit approval click.
- **Nothing is created in Jira before approval.** Re-approval and retries are idempotent:
  - an approval lock in Forge storage,
  - `traceforge` entity properties carrying stable IDs on each issue,
  - JQL recovery of a batch that Jira accepted before a crash.
- **Actual Jira permissions are respected.**
  - All Jira calls run `asUser()`.
  - Missing CREATE_ISSUES blocks approval with an explanation.
  - Missing link or attachment permissions skip those steps and say so.
  - Required custom fields that TraceForge cannot fill block publishing rather than being guessed.
- **Hierarchy honesty.** Without a work type above Epic (common without Premium), the "initiative" is a Task labelled `traceforge-container`, and epics are connected with *relates to* links. It is never presented as a native parent.
- **Least privilege.** Scopes are limited to Jira read/write work, read user, app storage, and Confluence page read/search. There is no egress to third-party hosts.
- **Tenant and user isolation.** Data is in Forge storage, keyed per run. Run lists are keyed by a hash of the owner's account ID, and every read checks ownership. Rovo actions additionally verify, as the user, that the user can see the issue.
- **No raw PRD logging.** Resolver errors log only the error name.
- **TraceForge never provisions infrastructure, deploys services or changes external production systems.** It only creates Jira work items, links and attachments in the project you choose.

## Repository layout

```
manifest.yml            Forge modules, scopes, Rovo agent + actions, LLM module, queue consumer
src/core/               deterministic engines (no platform deps)
src/app/                application service, Jira publisher, ADF, PDF, store abstraction, simulated Jira
src/forge/              Forge resolvers, KVS / Jira / Confluence / LLM adapters, Rovo handlers
static/ui/              React Custom UI (+ local preview build)
samples/                two original sample PRDs
tests/                  vitest suites
benchmarks/             coverage benchmark (fixtures, runner, RESULTS.md)
docs/                   judge guide, Devpost text, video script, status report, screenshots
scripts/                scripted UI walkthrough
```

More documentation:

- [docs/JUDGE_GUIDE.md](docs/JUDGE_GUIDE.md): the 14-step demo
- [docs/STATUS.md](docs/STATUS.md): what is implemented, tested and unverified
- [docs/DEVPOST.md](docs/DEVPOST.md): submission text
- [docs/VIDEO_SCRIPT.md](docs/VIDEO_SCRIPT.md): video script

## Authors

Ayushi Patel and Rachit Patel

## License

MIT, © 2026 Ayushi Patel and Rachit Patel
