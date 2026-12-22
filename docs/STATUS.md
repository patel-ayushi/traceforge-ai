> **Outdated.** This describes an earlier version of TraceForge AI. See [the integration report](TraceForge-Forge-Integration-Report.md) and [the judge guide](TraceForge-Judge-Installation-Guide.md).

# Implementation status — implemented, tested, unverified

Last updated 2026-12-17. "Tested" means exercised by an automated test or by an observed run of the built application. Generated source code on its own does not count.

## Verified

| Capability | How it was verified |
|---|---|
| PRD parsing with stable section and paragraph IDs and page markers | `tests/requirements.test.ts` |
| Requirements with citations to existing paragraphs; deterministic IDs | `tests/requirements.test.ts` |
| Measurable-statement extraction (latency percentile, availability, RPO/RTO, throughput) | `tests/requirements.test.ts` |
| Contradiction and missing-information detection | `tests/requirements.test.ts` |
| Prompt-injection text flagged critical and excluded from requirements | `tests/requirements.test.ts` |
| AI-proposed requirements accepted only with real citations, labelled *inferred* | `tests/requirements.test.ts`, `tests/ai.test.ts` (fake LLM client) |
| 32-section document; two samples give distinct architectures; eliminations; PRD tech constraints; strictest latency SLO; N/A reasons | `tests/design.test.ts` |
| Questions never mutate; modifications create immutable versions; ambiguous requests get a clarifying question; no-op changes refused | `tests/design.test.ts`, browser run (screenshots 04 and 05) |
| Conflicts with mandatory requirements flagged | `tests/design.test.ts` |
| Assumption change recalculates capacity | `tests/design.test.ts` |
| Undo, restore and compare without deleting history; manual edits preserved and flagged stale | `tests/design.test.ts`, browser run (screenshot 06) |
| Decomposition: valid hierarchy, quality fields, Fibonacci points, hour ranges, no double counting, no evidence-free bugs, stable IDs, org defaults only where appropriate | `tests/plan.test.ts` |
| Obligation inventory independent of the backlog; 12 disciplines; N/A reasons | `tests/plan.test.ts` |
| Coverage formula; refinement loop bounded and recorded; risk-weighted and per-discipline figures | `tests/plan.test.ts` |
| Controlled gap test detects the gap, shows the critical gap, and recovers with one corrective item | `tests/plan.test.ts`, `tests/publish.test.ts`, browser run (screenshots 11 and 12) |
| Coverage needs acceptance-criteria evidence, not titles or boilerplate | `tests/plan.test.ts`, benchmark D |
| Nothing created before approval; idempotent approval and publish; stale-version approval rejected; design frozen after approval | `tests/publish.test.ts` (simulated Jira) |
| Linked container without a level above Epic (no fake native parent); native Initiative when available | `tests/publish.test.ts` (simulated Jira) |
| Crash after Jira accepted a batch → recovery without duplicates; partial failure → retry of failures only | `tests/publish.test.ts` (simulated Jira) |
| Missing permission, required fields or unknown project block approval with an explanation | `tests/publish.test.ts` (simulated Jira) |
| Dependency link direction (blocker outward); only the corrective item published after a gap fix | `tests/publish.test.ts` (simulated Jira) |
| Per-user run isolation | `tests/publish.test.ts` |
| Design PDF (valid `%PDF`, 40 pages for Orderly, visually reviewed) and Markdown export | `tests/publish.test.ts`; pages rendered and inspected |
| KVS chunking below the value-size limit | `tests/publish.test.ts` |
| AI safety: fenced untrusted text, JSON parsing, questions never routed to the model for mutation, invalid ops → clarify, ungrounded numbers rejected, quota fallback labelled | `tests/ai.test.ts` (fake LLM client) |
| Full UI flow (landing → studio → question → change → compare → approve → publish → coverage → gap test → correction → graph → dependencies) | `scripts/demo-walkthrough.mjs` in headless Chrome against the production preview build; manual review in the in-app browser |
| Light and dark themes, resizable panes, React Flow graph | Manual browser review |
| Benchmark figures | `npm run bench` → `benchmarks/RESULTS.md` |
| Type safety | `tsc --noEmit` for the backend and the UI; Vite production build; esbuild bundle of the Forge entry point |
| Manifest structure | Validated against the Forge manifest JSON schema with ajv |

## Implemented but not verified on Atlassian infrastructure

These parts depend on an Atlassian site and the user's credentials, which this development environment does not have.

| Item | Status / risk |
|---|---|
| `forge lint`, `forge deploy`, `forge install` | **Not run.** The installed Node (v24.5.0) is older than the Forge CLI requires (`^24.22.1`). The manifest passes schema validation only. |
| Real Jira REST behaviour | Publisher logic is tested against a simulated Jira that implements the same endpoints. Not yet run against a real site. Specific assumptions to confirm: the `issueLink` outward/inward direction for *Blocks*; `createmeta` field shapes on team-managed projects; the bulk-create error format. |
| Forge KVS | `kvs.set(..., { keyPolicy: 'FAIL_IF_EXISTS' })` is used as the approval and revision lock. The exact error shape on conflict is assumed. |
| Forge LLM (`@forge/llm`) | Model discovery via `list()`, class selection, timeout and quota mapping are implemented. Real availability and quota depend on Atlassian. When the LLM is unavailable, the app runs deterministically and says so. |
| Async AI enrichment (Forge queue consumer) | Implemented; not run on Forge. |
| Rovo agent and 3 actions | Implemented with an asUser visibility check; not run on a Rovo-enabled site. |
| Confluence import (search and page body) | Implemented; not run against a real Confluence. |
| PDF and DOCX extraction in the Forge iframe | Works in the local preview (pdf.js, mammoth). The Forge Custom UI CSP for the pdf.js worker is not verified. |

## Known limitations

- **Two sample PRDs only.** The benchmark checklists were written by the same team that built the engine, so they are not independent gold standards.
- **Measured weaknesses** (see `benchmarks/RESULTS.md`):
  - Ablation recall is 63.6% for reliability/DR on both samples, because the auditor accepts broader substitute evidence (for example, one integration's timeout criteria for "all outbound calls").
  - Mutation detection is 81–86%.
  - Inventory recall misses feature flags, API versioning, accessibility (WCAG) and mobile release pipelines.
- **The technology catalog is curated.** It covers common Azure, AWS and GCP services and org defaults, not every product.
- **Cost figures are indicative ranges** from unit-price heuristics, not vendor quotes.
- **Scanned PDFs** (images only) are rejected with a clear message. There is no OCR.
