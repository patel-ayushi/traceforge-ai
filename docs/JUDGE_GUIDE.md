> **Outdated.** This describes an earlier version of TraceForge AI. See [the integration report](TraceForge-Forge-Integration-Report.md) and [the judge guide](TraceForge-Judge-Installation-Guide.md).

# TraceForge AI — judge guide

This guide takes about 10 minutes. The demo is reproducible: the deterministic engine gives the same IDs, scores and coverage figures on every run of the same sample PRD.

## Where to run it

| Option | What you need | Jira | AI |
|---|---|---|---|
| **Installed Forge app** (recommended) | The installation link from the Devpost page and a Jira Cloud test site where you can create issues | Real. Items are created in the project you choose, with your permissions | Forge LLM if Atlassian has enabled it for the site; otherwise the deterministic engine, which is labelled |
| **Local preview** | `npm install && npm --prefix static/ui install && npm run dev:ui` | **Simulated** in your browser and clearly bannered | None. Deterministic engine, labelled |

Use a **test project**. TraceForge creates about 220 work items for a sample PRD.

## The 14-step demo

Screenshots of each step from a real run are in [`docs/screenshots/`](screenshots/).

1. **Open TraceForge.** Go to Jira → Apps → TraceForge AI. The landing page explains the five stages and lists how TraceForge stays honest.
2. **Load a PRD.** Click **Use sample → Relay — nationwide real-time chat**.
   - You can instead drop your own PDF, DOCX, MD or TXT file, or search a Confluence page (installed app only).
   - Text is extracted in your browser, and PRD content is treated as untrusted data.
3. **Check the requirements.** Open the **Reqs** tab in the left panel.
   - Every requirement has a stable ID and a citation such as `S3.P2` (section and paragraph), plus a provenance chip.
   - The **Issues** tab shows the deliberate retention contradiction (BR-004 vs BR-005) and the missing daily-active-user figure.
4. **Check the assumptions.** Open the **Assumptions** tab.
   - Each assumption has low, base and high values and a confidence level.
   - Section 7 of the document shows how those assumptions drive capacity: for example, a design peak of 8,333 messages/s.
5. **Ask a question.** In the AI Architect panel, type *"Why did you choose a queue instead of Kafka?"*
   - The answer includes the weighted criteria table (Azure Service Bus 82.8 vs Kafka 71.2).
   - The version stays **v1**, because questions never change the design.
6. **Make a change.** Type *"Add a requirement that members can replay message history"*.
   - The change applies immediately as **v2**.
   - ADR-007 switches from Azure Service Bus to **Azure Event Hubs (Kafka API)** because replay is now mandatory.
   - About 20 sections are highlighted, with *View changes*, *Undo* and *Go to section* actions.
7. **Compare versions.** Click **Compare** to see v1 against v2: changed decisions, sections and capacity.
   - **History** lets you restore any version. Restoring creates a new version; nothing is deleted.
   - Optional: *Edit* a section manually, then request a conflicting change. Your edit is kept and flagged as stale, never silently overwritten.
8. **Review the approval summary.** Click **Review & approve**. Before you commit, you see:
   - decisions, cost range, work-item counts, story points and planned coverage;
   - PRD issues, low-confidence assumptions and high risks;
   - the detected Jira hierarchy, required fields and your permissions in the chosen project.
9. **Approve.** Click **Approve design & create Jira plan**.
   - v2 is frozen and fingerprinted, and the design PDF is generated.
   - The engineering plan is built from that snapshot.
   - Approving again, or retrying, cannot create duplicates.
10. **Watch the publish.** Progress shows created items, links and attachments: the PRD and the design PDF.
    - Without a work type above Epic, the initiative is a **labelled linked container** (Task + *relates to* links), never a fake native parent.
    - Open any key to see it in Jira, with its description, acceptance criteria, estimate and a traceability panel.
11. **Explore the hierarchy.** Open the **Hierarchy** tab: Initiative → Epics by discipline (domains A–L) → Stories and Tasks → Sub-tasks.
    - Click an item to see its objective, scope, acceptance criteria, definition of done, Fibonacci points, hour range and rationale, dependencies, and the requirements, decisions and obligations it traces to.
12. **Read the coverage.** Open the **Coverage** tab.
    - Coverage % = fully covered applicable obligations ÷ applicable obligations × 100.
    - It is shown per discipline and risk-weighted, with the refinement loop (about 91% on the first pass → 100% after corrective items) and independent review findings.
13. **Run the controlled gap test.** Click **Run controlled gap test**.
    - TraceForge removes the work that evidences one critical obligation: *alerts on message backlog age and dead-letter queue depth*.
    - Coverage drops to about 99.4% and the critical gap is shown.
    - Nothing is deleted in Jira.
14. **Correct the gap.** Click **Generate corrective item**.
    - One corrective work item is created. Only that item is published, as one new Jira issue.
    - Coverage is recalculated back to 100%.
    - In **Traceability graph**, click a requirement to expand it through decisions and components → obligations → Jira work items. Tick **Only gaps** to see what is missing.

### Optional: Rovo (sites with Rovo enabled)

Open Rovo chat and pick **TraceForge Architect**. With a TraceForge-created issue key, try:

- *"Why does TF-12 exist?"*
- *"How complete is this engineering plan?"*
- *"Why was this messaging technology chosen?"*

The agent is read-only and checks that you can see the issue.

### Optional: second sample

Run **Orderly — e-commerce order management**. It produces a different architecture:

- AWS, Aurora PostgreSQL (DynamoDB is eliminated for lacking multi-row ACID)
- Bitbucket and Jenkins
- ServiceNow change management
- PCI and GDPR obligations
- no real-time tier, with a stated reason

## What to look for

- **Citations everywhere.** Requirements cite paragraphs, decisions cite requirements, work items cite requirements, decisions and obligations.
- **Labels on everything inferred.** PRD, user, derived, assumed, AI-inferred and deterministic labels are all visible.
- **Questions never mutate; changes always version.** Undo, compare and restore are all available.
- **Coverage is honest about scope.** It is relative to TraceForge's inventory and is not a completeness guarantee. See [`benchmarks/RESULTS.md`](../benchmarks/RESULTS.md) for measured detection rates, including where the auditor misses.
