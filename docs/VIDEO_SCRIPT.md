> **Outdated.** This describes an earlier version of TraceForge AI. See [the integration report](TraceForge-Forge-Integration-Report.md) and [the judge guide](TraceForge-Judge-Installation-Guide.md).

# Demo video script (target 4:30, hard limit under 5:00)

Record on a Jira test site with TraceForge installed. If AI is unavailable on the site, say so: the chip in the top bar will read "Deterministic engine". Times are cumulative.

| Time | Screen | Narration |
|---|---|---|
| 0:00–0:20 | Landing page | "Every requirement, every decision, every ticket — connected. TraceForge AI turns a PRD into a reviewed system design and a Jira engineering plan whose completeness is actually audited." |
| 0:20–0:40 | Click **Use sample → Relay**; studio opens | "This is an original PRD for a nationwide chat platform. In a few seconds we have a 32-section design, built from 43 cited requirements." |
| 0:40–1:05 | Left panel **Reqs**, then **Issues** | "Every requirement cites the paragraph it came from and says where it came from: PRD, inferred or assumed. TraceForge also found a contradiction — two-year retention versus unlimited history — and that daily active users are missing, so it made those assumptions explicit." |
| 1:05–1:20 | Section 7 capacity, Assumptions tab | "Low, base and high scenarios drive the capacity model: a design peak of 8,333 messages per second. Change an assumption in chat and everything downstream recalculates." |
| 1:20–1:50 | Chat: *"Why did you choose a queue instead of Kafka?"* | "Questions never change the design. The answer comes from the scores TraceForge computed — Service Bus 82.8, Kafka 71.2 — with the criteria table. Still version 1." |
| 1:50–2:25 | Chat: *"Add a requirement that members can replay message history"* | "A change applies immediately as version 2. Replay is now mandatory, so the messaging decision moves to Event Hubs with its Kafka API, and the 20 affected sections are highlighted. I can undo, compare or restore any version." Click **Compare** briefly. |
| 2:25–2:55 | **Review & approve** modal, then **Approve** | "One approval. First the summary: decisions, cost range, plan size, open issues, risks, and what TraceForge detected in this Jira project — hierarchy, required fields, my permissions. No level above Epic here, so the initiative is a clearly labelled linked container, not a fake parent." Click approve. |
| 2:55–3:20 | Publish progress → open a Jira issue | "The design is frozen and fingerprinted, the PDF generated, and the plan published with my own permissions — idempotently, so retries never duplicate. Each work item has acceptance criteria, estimates and a traceability panel back to requirements and decisions." |
| 3:20–3:45 | **Coverage** tab | "Coverage is measured against an obligation inventory built independently of the backlog, and only acceptance criteria count as evidence. The first pass covered about 91%; the auditor added corrective items to reach 100% of TraceForge's inventory — not a guarantee of completeness." |
| 3:45–4:15 | **Run controlled gap test** → **Generate corrective item** | "Let's prove it. Remove the work behind a critical obligation — backlog and dead-letter alerts. Coverage drops and the gap is visible. Generate the corrective item, and exactly one new Jira issue is created; coverage recalculates." |
| 4:15–4:30 | **Traceability graph**, Rovo chat (if available) | "Click a requirement to follow it to decisions, obligations and Jira work — or ask the TraceForge Architect Rovo agent why any ticket exists." |
| 4:30–4:40 | Landing honesty panel | "TraceForge AI. Every requirement, every decision, every ticket — connected." |

**Recording notes**

- Use a fresh test project, so the issue keys start low.
- Read the figures from the screen during recording rather than from this script. They are deterministic for the sample, but re-check them if the engine changes.
- Do not claim AI behaviour the recording does not show.
