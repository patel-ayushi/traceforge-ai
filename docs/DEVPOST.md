> **Outdated.** This describes an earlier version of TraceForge AI. See [the integration report](TraceForge-Forge-Integration-Report.md) and [the judge guide](TraceForge-Judge-Installation-Guide.md).

# Devpost submission text — TraceForge AI

**Category:** Apps for Software Teams (Rovo agent included)

**Team:** Ayushi Patel and Rachit Patel

**Tagline:** Every requirement. Every decision. Every ticket. Connected.

## Inspiration

Most delivery problems start between the PRD and the backlog:

- A latency target never becomes a performance test.
- A retention rule never becomes a purge job.
- Nobody creates the alert for the dead-letter queue.

Teams lose days turning documents into designs and designs into tickets. Even then, nobody can say whether the backlog covers everything the design implies, or why a ticket exists.

## What it does

TraceForge AI is a Forge app for Jira. It turns a PRD (PDF, DOCX, Markdown, text or a Confluence page) into a reviewed system design and a traceable, coverage-checked engineering plan in Jira.

1. **Requirements with citations.** Every functional, non-functional, business-rule and constraint statement gets a stable ID and a paragraph citation. PRD-sourced, AI-inferred, user-confirmed and assumed items are labelled. Contradictions, ambiguities and missing workload data are flagged. Instruction-like text inside a PRD is flagged as untrusted and never acted on.
2. **Assumption engine.** Missing numbers become explicit low/base/high assumptions with confidence levels. These drive a capacity model (peak writes, connections, storage, async load) that you can change in conversation.
3. **System design.** A 32-section design with:
   - scored alternatives per decision; options that fail a mandatory requirement are eliminated *before* scoring;
   - ADRs, diagrams, data and API design;
   - security, DR, observability and cost ranges.
4. **Design Studio.** A resizable 3-panel workspace: outline and search, the live document, and an AI architect chat.
   - Questions never change the design.
   - Changes apply immediately as immutable versions, with highlighted sections, undo, compare and restore.
   - Manual edits are never silently overwritten.
   - Conflicts with mandatory requirements are flagged.
   - Ambiguous requests get a clarifying question.
5. **One approval.** A summary appears first: decisions, cost, plan size, coverage, open issues, risks, and the Jira hierarchy and permissions detected in your project. Approving then:
   - freezes and fingerprints the design and produces a PDF;
   - creates the initiative (native, or a clearly labelled linked container on plans without a level above Epic);
   - attaches the PRD and PDF;
   - publishes the plan idempotently with your own Jira permissions.
6. **Engineering decomposition.** Epics, stories, tasks and sub-tasks across 12 engineering domains: infrastructure, source control, CI/CD, application, data, observability, incident management, security, reliability/DR, quality, documentation and readiness.
   - Org defaults (Terraform, Bitbucket, Jenkins, Datadog/Grafana, PagerDuty, ServiceNow) are used only where the PRD doesn't say otherwise and they are appropriate.
   - Every item has acceptance criteria, a definition of done, Fibonacci points, an hour range with rationale, dependencies and traceability.
7. **Engineering coverage intelligence.** An obligation inventory is built *independently* of the backlog. An auditor then checks each obligation against work-item acceptance criteria. Titles and boilerplate don't count as evidence.
   - Statuses: full, partial, missing, unverifiable, not-applicable (always with a reason).
   - Coverage % = fully covered applicable obligations ÷ applicable obligations.
   - Per-discipline and risk-weighted figures, a bounded refinement loop, and an independent review are included.
   - A controlled gap test shows the auditor working live: remove the work behind a critical obligation, see the gap, generate the corrective item, and watch coverage recalculate.
8. **Plan screen.** Hierarchy, coverage, a React Flow traceability graph (requirement → decision/component → obligation → Jira issue), dependency chains and gaps.
9. **Rovo agent: TraceForge Architect.** It answers "why does this ticket exist?", "how complete is this plan?" and "why this technology?" from the stored trace. It is read-only.

## How we built it

**Platform**

- Forge Custom UI (React 18, React Flow, Mermaid, pdf.js, mammoth) on a Jira global page.
- Forge resolvers on the Node.js 24 runtime.
- Forge storage (KVS) for runs, immutable revisions and publish state.
- The Forge events queue for asynchronous AI enrichment.
- The Forge LLM module for optional AI.
- A Rovo agent with three actions.

**Engine.** A deterministic TypeScript core with no platform dependencies covers parsing, measures, requirements, assumptions, a curated technology catalog, scoring, cost, the document, versioned patches, conversation, obligations, decomposition and coverage. The same application service runs in Forge, in the tests and in a browser preview with a simulated Jira.

**AI as an assistant, never an authority.**

- AI-extracted requirements must cite real paragraphs.
- AI change interpretations must be valid patch operations against the catalog.
- AI answers containing numbers not present in the computed facts are rejected.
- Every fallback to the deterministic engine is labelled.

**Jira publishing**

- Bulk create in batches of 50, with entity properties carrying stable IDs.
- JQL recovery after interruptions.
- Blocks and Relates links, and attachments.
- Permission pre-flight and required-field detection.
- Partial-failure retry.
- A UI-driven step loop keeps every call `asUser()` within resolver time limits.

## Challenges

- Making coverage **honest**. Our own benchmark found the auditor matching evidence terms mid-word (for example, "shed" inside "published") and counting definition-of-done boilerplate as evidence. We fixed both and report the remaining weaknesses openly.
- Hierarchy differences between Jira plans. We never fake a parent-child relationship; we detect the levels and label the fallback.
- Idempotency across crashes between "Jira accepted the batch" and "we saved the keys".

## Accomplishments

- Reproducible end-to-end demo: PRD → design → question → change → approval → Jira → gap → correction.
- 62 automated tests.
- A benchmark covering inventory recall, ablation, mutation and robustness on both samples. Figures are in `benchmarks/RESULTS.md`, including the weaknesses: reliability/DR ablation recall is 63.6% and mutation detection is 81–86%.
- Two original sample PRDs that produce genuinely different architectures (Azure real-time chat vs AWS order management).

## What we learned

A coverage number only means something if you can say what it is relative to and show where it fails. Building the benchmark changed the auditor more than any feature did.

## What's next

- Obligations for feature flags, API versioning, accessibility and mobile release pipelines, which the benchmark shows are missing.
- Stricter scope matching for "all dependencies" obligations.
- Team-managed project field mapping.
- Larger, independently written evaluation sets.

## Built with

Atlassian Forge, Jira Cloud REST API v3, Confluence REST API, Forge Storage (KVS), Forge Events, Forge LLM, Rovo, React, React Flow, Mermaid, pdf-lib, pdf.js, mammoth, TypeScript, Vite, Vitest.
