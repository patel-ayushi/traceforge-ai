# Demo video script

Target 3:50. The contest limit is 5:00. Record the production app in Jira, the one without the "Dev" label.

**The one idea to land:** other tools turn a PRD into tickets. TraceForge AI does the senior or staff engineer's work in between.

| Time | Show | Say |
|---|---|---|
| 0:00–0:35 | Landing page, top section | "Writing tickets from a PRD is the easy part. The hard part comes before that. A senior or staff engineer has to work out the system design, defend every decision, and give the engineering manager a plan that traces back to the requirements. Most PRD tools skip that work and go straight to tickets. TraceForge AI takes it on, inside Jira. The engineer reviews and approves." |
| 0:35–0:55 | Click **Orderly: e-commerce order management**. The design opens | "This is Orderly, an order management system. TraceForge generated this design earlier from a PRD, because a new design takes about seven minutes. It has 36 requirements, 18 components and 8 architecture decisions." |
| 0:55–1:20 | Section 4 **Functional Requirements**, then section 6 **Assumptions and Constraints** | "First it does what a good staff engineer does: it reads carefully. All 36 requirements point back to the PRD. Where the PRD is silent, such as the size of an order record, TraceForge labels its assumption." |
| 1:20–1:45 | Section 8 **High-Level Architecture**. Open the diagram and zoom | "Then it designs the system. This is not a template. The PRD asks for strong consistency, AWS and a budget of 18,000 dollars a month, and the architecture follows from that." |
| 1:45–2:15 | Type **Why PostgreSQL?** in the AI Architect and send. Cut the wait if needed | "In a design review, someone always asks why. So ask. The answer uses this project's own requirements and trade-offs. A question never changes the design." |
| 2:15–2:35 | Click **Show changes** in the yellow bar | "A change request does. Here we asked for better performance. TraceForge created version 2 and shows exactly what changed: 8 components and 3 decisions. Version 1 is still there." |
| 2:35–3:10 | **Engineering plan**. Expand an epic, a story and its subtasks. Point at the yellow warning and click **Show** | "Next, the engineering plan: 5 epics, 21 stories and tasks, and 84 subtasks, with estimates and dependencies. And this is the part I care about most. TraceForge checks the plan against the requirements, and tells us 19 must-have items still need work. A ticket generator would have handed you this list and called it done." |
| 3:10–3:35 | Jira space **TF**. Open the epic **TF-1** and show its child items and attachments | "Once the engineer approves, the plan goes to Jira. This is a small test plan we published: an epic, a story, a task, a bug and a subtask, with the PRD and the design PDF attached. Publishing uses your own Jira permissions, and the same plan is never published twice." |
| 3:35–3:50 | Landing page | "TraceForge AI. From PRD to Jira, with the engineering in between. Built on Forge by Ayushi and Rachit Patel." |

## Recording notes

- Open the Orderly example once before recording, so the screens load quickly.
- Practise the "Why PostgreSQL?" question once. The answer is written live, so its wording changes.
- Do not select **Publish** with the Orderly plan. It would create 111 or 112 work items.
- In TF, stay on TF-1. The link between TF-2 and TF-3 points the wrong way; it was made before a fix.
- If a number on the screen differs from this script, read the one on the screen.
- Say that Orderly was generated earlier. Do not present it as live.
- Upload to YouTube as **Public**, not Unlisted.
