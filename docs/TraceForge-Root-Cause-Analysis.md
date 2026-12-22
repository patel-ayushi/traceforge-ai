# TraceForge AI: Root Cause Analysis of Incomplete Designs and Engineering Plans

| | |
|---|---|
| Subject | Orderly project `prj_fbdb6a5d84be46e2`, system design v2 (approved), engineering plan v1 |
| Type | Read-only investigation. No fixes, no model inference, no project data changed |
| Date | 21 December 2026 (local); run timestamps below are UTC, 22 December 2026 |
| Status | Awaiting review. Nothing in this report has been implemented |

**Evidence labels.** `[R]` recorded in the database or server log. `[C]` rebuilt offline by running the application's own prompt builders on the stored state. `[E]` estimated. `[U]` unavailable, because the application did not store it.

**Confidence classes.** A = confirmed. B = strongly supported hypothesis. C = possible but unverified. D = investigated and ruled out.

---

## Executive summary

The plan is incomplete mainly because **the model ran out of output room while listing the epics, and the application accepted the cut-off list as finished**. It was not because the model's context window was full.

1. **What actually happened.** The application asked for all epics, with an initiative and milestones, in one response of at most 3,600 tokens. The response was cut off. The application retried, but it included the first 7,000 characters of the failed answer in the retry. That left only 1,973 tokens for the second answer, which was also cut off. The application kept that second, shorter answer: five epics covering FR-001 to FR-005. Fulfilment, returns, search, events and reconciliation (FR-006 to FR-010) had no epic.
2. **Where information was lost.** Mostly at five points: the epic call; the work-item calls, which hide any functional requirement, business rule or dependency that no epic cites; a repair step that silently deleted two complete work items; the v2 change, which rebuilt the workflows without seeing the existing ones and lost the fulfilment workflow; and the section writers, which never receive business rules.
3. **Did context trimming cause it?** Partly, but not in the way suspected. No PRD text or requirement text was truncated in this run, and all 36 requirements reached both epic attempts. The largest recorded input was 4,636 tokens, about 3.5% of the model's documented 131,072-token window. What hurt was deliberate **selection**: the application chose not to send certain requirements and most of the structured design to later stages.
4. **Did output limits cause it?** Yes, for the engineering plan. This is the main confirmed cause. No, for the design sections: they used only 1,254 to 2,366 of the 2,980 to 3,500 tokens they were allowed.
5. **Did Groq's free tier contribute?** Yes, indirectly. Its limit of 8,000 tokens per minute led the application to cap every request at 7,600 tokens, input and output together. The three rate-limit errors in this run were retried successfully and lost nothing. The application's response to the limit (one compressed call instead of several small ones) did the damage.
6. **Did our prompts or harness cause it?** Yes. Most confirmed causes are in our code and prompts, so they can be fixed without changing the model or the plan tier.
7. **Is validation insufficient?** Yes. The application correctly found 18 unreferenced must-have requirements, but only after all model calls were done. It recorded a warning, never asked for the missing work, and marked the job as succeeded. The plan can still be approved in that state.
8. **What to fix first.** (a) Never accept a truncated or silently reduced result. (b) Split the epic call into a short outline that must assign every requirement to an epic. (c) Add a coverage check that triggers targeted generation of the missing work before a plan is saved. These three address the largest loss at modest cost.
9. **What needs live testing.** Whether smaller calls raise real coverage, whether targeted repair converges, how often invalid values occur, and how much output goes to hidden reasoning. See section 11.

**One important correction to the coverage figure.** "18 unreferenced requirements" does not mean 18 pieces of missing work. Of those 18, **10 have no real implementation work, 5 are partly covered, and 3 are covered but not linked**. In the other direction, some of the 18 linked requirements are only weakly covered: for example, refunds are tested but never built.

---

## 0. Verified scope and method

### 0.1 Artifacts

| Item | Value | Check |
|---|---|---|
| Project | `prj_fbdb6a5d84be46e2`, "Orderly", created 01:17:19 | [R] |
| PRD | `PRD-bd002f0e`, `orderly-oms-prd.md`, 4,097 characters, 11 sections | [R] |
| Design v1 | 01:22:42, state hash `8fb43fd4…` | [R] |
| Design v2 | 01:59:31, approved 02:01:21 | [R] |
| v2 fingerprint | `a1f33d0ce663e3db9bcfb8443efc3c9d6cdb5c91906fd29b33ae8dd1d4287329` | Recomputed from the stored state: matches |
| Plan v1 | `plan_8bbe67be11c04c8a`, 04:20:23, source design v2, same fingerprint | [R] |
| Plan job | `job_907b06254b104ecf`, status `succeeded` | [R] |
| Downloaded JSON | `Orderly-Engineering-Plan-v1.json` and its `(1)` copy are identical and carry the same project and plan IDs | [R] |

There is a second Orderly project (`prj_76c2f5e6840a4943`, v1 to v9). It was **not** used as evidence.

### 0.2 Method

- The database was opened read-only. Temporary scripts were kept outside the project.
- Prompts are not stored by the application. They were rebuilt by calling the real prompt builders with the stored state.
- **The rebuild was validated against the log.** Output limits are only logged when a call fails. Four of those logged limits depend on the exact prompt length, and all four match the rebuild exactly:

| Call | Logged max output [R] | Rebuilt max output [C] |
|---|---|---|
| analysis | 4,548 | 4,548 |
| plan-items E3 | 4,106 | 4,106 |
| plan-items E4 | 4,107 | 4,107 |
| plan-items E5 | 4,053 | 4,053 |

`architecture-model` and the first `plan-epics` attempt (3,600 each) also match, but both were at a fixed cap, so they are weaker evidence.

### 0.3 What cannot be recovered

- The full text of any failed model response. Only its length and first 160 characters are logged.
- The invalid values that caused schema rejections (only their position is logged).
- Finish reasons of successful calls, and reasoning-token counts.
- The exact prompts of the v2 change, because they depend on an intermediate state that was not saved. The requirement selections below come from the code and are reliable; their token estimates are approximate.

---

## 1. The complete pipeline

### 1.1 Data flow

```mermaid
flowchart TD
  PRD["PRD file, 4,097 chars"] --> PARSE["Parse: sections and paragraph IDs<br/>deterministic"]
  PARSE --> ANA["Requirement analysis<br/>LLM, sees the full PRD"]
  ANA -->|"36 requirements, 5 assumptions, 7 formulas"| STATE[("Structured design state")]
  ANA -.->|"LOST: team of 12, growth as a number"| X1["not carried forward"]
  STATE --> ARC["Components<br/>LLM"]
  ARC --> MOD["Relationships, entities, workflows<br/>LLM, capped at 3-8 entities and 2-4 workflows"]
  MOD --> DEC["Decisions<br/>LLM"]
  DEC --> SEC["25 written sections in 5 batches<br/>LLM, business rules never supplied"]
  SEC --> V1["Design v1"]
  V1 --> CHG["Studio change: p95 of 200 ms<br/>LLM"]
  CHG -.->|"LOST: fulfilment workflow, saga text, search indexes"| X2["not carried forward"]
  CHG --> V2["Design v2, approved"]
  V2 --> BRIEF["Design brief, 6,692 chars<br/>deterministic"]
  V2 -.->|"NOT SENT: entities, workflows, interfaces, 36 sections"| X3["not carried forward"]
  BRIEF --> EP["Epics<br/>LLM, output cut off twice"]
  EP -.->|"LOST: work for FR-006 to FR-010"| X4["not carried forward"]
  EP --> IT["Work items, one call per epic<br/>LLM, uncited FR, BR, DEP hidden"]
  IT -.->|"LOST: 2 complete work items"| X5["not carried forward"]
  IT --> DEP["Cross-epic dependencies<br/>LLM, sees titles only"]
  DEP --> ASM["Assembly, rollups, schedule, validation<br/>deterministic"]
  ASM -->|"18 uncovered: warning only"| JSON["Plan JSON, status draft"]
```

### 1.2 Stage by stage

| # | Stage | Source | LLM? | Input | Output and persistence | Filtered or discarded | Sees PRD? | Sees full structured design? |
|---|---|---|---|---|---|---|---|---|
| 1 | Upload and parse | `src/core/parse.ts:21` `parsePrd` | No | Raw text, up to 400,000 characters | Sections and paragraphs, stored with the project | Nothing in this run | Yes | n/a |
| 2 | Requirement analysis | `src/agent/pipeline.ts:214-237` | Yes | Whole PRD with paragraph IDs | Checkpoint `analysis` | Requirements without valid citations (0 here), exact duplicates, more than 6 tags | **Yes, the only planning or design stage that does** | n/a |
| 3 | Normalise | `pipeline.ts:70-120` | No | Analysis output | IDs, assumptions, constraints | As above | No | n/a |
| 4 | Capacity | `src/agent/capacity.ts:108` | No (formulas come from the LLM) | Assumptions and formulas | Computed figures | Nothing | No | n/a |
| 5 | Components | `pipeline.ts:254-271` | Yes | All 36 requirements at up to 140 chars, constraints, capacity | Checkpoint `architectureCore` | Prompt asks for 7 to 14 components, at most 3 items per list | No | n/a |
| 6 | Relationships, entities, workflows | `pipeline.ts:279-296` | Yes | Component summary and all 36 requirements at up to 100 chars | Checkpoint `architecture` | Invalid relations dropped; dangling references dropped | No | Components only |
| 7 | Decisions | `pipeline.ts:304-319` | Yes | Requirements and brief architecture | Checkpoint `decisions` | Unknown IDs removed | No | Brief summary |
| 8 | Written sections | `pipeline.ts:163-197`, `prompts.ts:179-196` | Yes, 5 calls | Brief architecture and a requirement subset | Checkpoint `sections` | Business rules always; functional requirements for 2 of 5 batches; entity fields; workflow steps | No | No |
| 9 | Deterministic sections and diagrams | `sections.ts:104-229`, `diagrams.ts` | No | Structured state | Sections, diagrams | See 5.4 | No | Yes |
| 10 | Studio change | `change.ts:142-449` | Yes, 9 counted requests | v1 plus the change instruction | New version | Requirement caps of 20, 30 and 24; current workflows and relations | No | Partly |
| 11 | Approval | `harness.ts:557-569` | No | Version | Immutable snapshot | Nothing; also no completeness check | No | Yes |
| 12 | Design brief | `src/agent/plan/prompts.ts:32-60` | No | v2 | Text for the prompts, not saved | Entities, workflows, relationships, responsibilities, interfaces, failure behaviour, all sections | No | **No** |
| 13 | Epics | `plan/generate.ts:98-112` | Yes | Brief with all 36 requirements | Checkpoint `epics` | Second result replaced the first | No | No |
| 14 | Work items | `plan/generate.ts:119-147` | Yes, one per epic | Filtered brief | Checkpoint `items:E1` to `items:E5` | Uncited FR, BR and DEP; items with invalid values | No | No |
| 15 | Dependencies | `plan/generate.ts:153-172` | Yes | Item references and titles | Checkpoint `dependencies` | Invalid, duplicate or circular links | No | No |
| 16 | Estimates and schedule | `plan/compute.ts:100-114`, `309-540` | No (raw hours and points come from the LLM) | Items | Rollups, sprints | Item estimates are replaced by subtask totals | No | n/a |
| 17 | Validation | `plan/compute.ts:556-666` | No | Finished plan | Errors and warnings in the JSON | Nothing | No | Requirement, decision and component IDs only |
| 18 | Save and export | `plan/service.ts:256-259` | No | Plan document | `plans` table, JSON | Nothing | No | n/a |

Planning receives only the PRD's title and file name (`plan/generate.ts:37`, `plan/service.ts:227`).

---

## 2. Context window and token budget forensics

### 2.1 Direct answer to the main concern

**Are we artificially limiting the model's usable context to fit Groq's limits? Yes. But the harm in this run came from the output side and from requirement selection, not from truncated input.**

| Limit | Value | Who sets it |
|---|---|---|
| Model context window | 131,072 tokens | Provider ([Groq model page](https://console.groq.com/docs/model/openai/gpt-oss-120b)) |
| Model maximum output | 65,536 tokens on the model page. Groq's [changelog](https://console.groq.com/docs/changelog) mentions 32K, so the pages disagree | Provider |
| Tokens per minute | 8,000 | Provider. Confirmed by this run's own 429 errors: "Limit 8000" [R] |
| Tokens per day, requests per minute, requests per day | 200,000 / 10 / 100 | Provider ([rate limits](https://console.groq.com/docs/rate-limits)), mirrored in `server/config.ts:60`. Check the live console: cached copies differ |
| **Input plus output per request** | **7,600 tokens** | **Our application** (`src/agent/llmjson.ts:21`) |
| Output per stage | 900 to 5,200 tokens | **Our application** |
| Requirement, entity, workflow and word limits | See 2.5 | **Our application** |

The 7,600 budget is about 5.8% of the context window. On the free tier a request cannot sensibly exceed 8,000 tokens, so raising the budget alone gains at most 400 tokens. **The provider limit is per minute, not per plan.** Nothing in it requires doing the job in one call. That was our choice.

The code reads the context window from Groq's model list (`server/groq.ts:91-95`) for the connection check only. It is never used for budgeting, and no value was found in the log.

### 2.2 How a request is sized

```
input estimate = (system + user + JSON schema characters) / 3.6         llm.ts:79-87
max output     = min(stage cap, 7,600 - input estimate)                 llmjson.ts:46-47
if max output < stage minimum -> stop with "too-large"                  llmjson.ts:48
scheduler waits until (input estimate + max output) fits the minute     groq.ts:117, scheduler.ts:112-119
```

- **System instructions and schema** are not reserved separately. They count as input. For the epic call they take 2,663 and 1,896 characters, about 1,267 estimated tokens.
- **Reasoning tokens** have no reservation. Effort is `low` by default (`server/config.ts:61`) and reasoning is hidden (`groq.ts:109`). Reasoning uses the same output allowance as the answer, and the app does not record how much.
- **The estimate is conservative.** It was 12% to 20% above actual input on every recorded call. That leaves roughly 230 to 500 tokens of possible output unused per call, plus the 400-token margin.
- **Failed calls are recorded as 0 tokens** (`groq.ts:196`). The plan's stored usage of 20,663 tokens leaves out four generated responses. For six failed calls in this run (analysis, architecture-model, two epic attempts, E3, E4), the missing usage is about 36,000 tokens [E]. The local daily total is therefore too low.

### 2.3 Every type of LLM call

Model for all calls: `openai/gpt-oss-120b`. Budget for all: 7,600. Reasoning: low. Temperature: 0.4.

| Call | Location | Max output | Min output | Attempts |
|---|---|---|---|---|
| analysis | `pipeline.ts:221-222` | 5,200 | 3,000 | 2 |
| architecture | `pipeline.ts:261-262` | 4,600 | 2,800 | 2 |
| architecture-model | `pipeline.ts:286-287` | 3,600 | 1,800 | 2 |
| decisions | `pipeline.ts:311-312` | 4,200 | 2,400 | 2 |
| sections (n per batch) | `pipeline.ts:178-179` | 900 + 520n | 600 + 300n | 2, plus one retry for missing sections |
| change-plan | `change.ts:197-198` | 3,200 | 1,400 | 2 |
| change-details (n ≤ 6) | `change.ts:263-264` | 600 + 300n | 400 + 200n | 2, plus up to 2 correction rounds |
| change-deployment | `change.ts:300-301` | 900 | 500 | 2 |
| change-model | `change.ts:322-323` | 3,600 | 1,800 | 2 |
| change-decisions (n ≤ 4) | `change.ts:380-381` | 700 + 650n | 400 + 450n | 2 |
| studio-read | `studio.ts:369-382` | 2,600, or 3,800 on a boosted retry | 900 | 2 |
| studio write | `studio.ts:173-174` | 2,000 | n/a | 2 rounds |
| **plan-epics** | `plan/generate.ts:100` | **3,600** | **1,800** | **2** |
| plan-items | `plan/generate.ts:133` | 4,600 | 2,000 | 2, plus one terse retry |
| plan-dependencies | `plan/generate.ts:162` | 2,400 | 1,000 | 2 |
| plan-read | `plan/agent.ts:213-220` | 2,600 | 1,300 reserve | Not used in this run |
| plan-write | `plan/agent.ts:247-256` | 3,000 | 1,000 | Not used in this run |

Limits do change between stages, but only the output caps. The 7,600 total is constant.

### 2.4 Are finish reasons checked?

**Barely.**

- `llmjson.ts:80` stores the finish reason, but uses it only to word an error message, and only when the JSON cannot be parsed (`llmjson.ts:97-107`).
- When Groq rejects a response, the reason is overwritten with `provider-rejected` (`llmjson.ts:83-86`). Groq's explicit message, "max completion tokens reached… missing required content", is not used.
- **If a cut-off response still parses, it is treated like any other near-valid response.** This is how the shortened epic list was accepted.
- The Studio read path does handle `length` (`studio.ts:423-424`).

### 2.5 Catalogue of limits, cuts and fallbacks

**Affected this run** means there is evidence it changed the Orderly result.

| Location | Value | Purpose | Effect |
|---|---|---|---|
| `llmjson.ts:21` | 7,600 tokens | Stay under 8,000 per minute | **Affected.** Reduced the epic retry to 1,973 output tokens |
| `llmjson.ts:68` | Previous answer cut to 7,000 chars | Fit the correction request | **Affected.** The model was shown a partial epic list as its previous answer |
| `llmjson.ts:74` | 2 attempts | Bound cost | **Affected.** No third attempt after two truncations |
| `llmjson.ts:122` | Second result replaces the first | Prefer the corrected answer | **Affected.** 7,946 chars replaced 14,829, with no comparison |
| `llmjson.ts:128` | Returns `problems` | Let callers react | **Affected.** The epic stage ignores them (`plan/generate.ts:111`) |
| `llmjson.ts:145-187` | 8 repair passes; drops the nearest list element | Save near-valid output | **Affected.** Removed two work items and at least one entity relation per model |
| `llmjson.ts:114, 125` | First 8 or 12 problems | Short feedback | Not seen |
| `plan/generate.ts:100` | 3,600 output | Fit the budget | **Affected.** Truncated |
| `plan/generate.ts:103` | At least 2 epics | Sanity check | **Affected.** Five epics passed, though the app's own estimate implies 9 to 12 (`generate.ts:335-342`) |
| `plan/generate.ts:128` | Requirement filter and 7,000 chars | Smaller, focused prompts | **Affected.** Hid FR-006 to FR-010 in four of five calls |
| `plan/generate.ts:132, 125` | Earlier work cut to 1,800 chars, titles to 70 | Limit prompt size | Not reached |
| `plan/generate.ts:141` | Fallback: at most 6 items with 3 subtasks | Recover from failure | Not triggered |
| `plan/generate.ts:158` | 220 items | Limit prompt size | Not reached |
| `plan/generate.ts:247, 255, 322` | 8 criteria, 6 labels, 6 notes | Tidy output | No evidence of loss |
| `plan/prompts.ts:34, 53-59` | 10,500-char brief; drops requirements that do not fit | Limit prompt size | Not reached: 6,692 used, 0 omitted |
| `plan/prompts.ts:35-43` | Selected fields only | Limit prompt size | **Affected.** Entities, workflows and interfaces are never sent |
| `plan/prompts.ts:37-54` | Text cuts at 36 to 320 chars | Limit prompt size | Product summary cut mid-sentence; no requirement cut |
| `plan/prompts.ts:65-66, 76-77` | "Typically 7 to 13" epics, 3 to 5 milestones, 3 to 9 items, up to 5 subtasks | Guidance | Guidance only: 5 epics and 2 milestones were accepted |
| `plan/prompts.ts:95` | 45 dependencies | Limit output | Not reached (33 returned) |
| `prompts.ts:118` | At most 32 requirements, under 25 words | Limit output | Model returned 36. Merging may have contributed to losing the team size |
| `prompts.ts:117` | 5 to 9 metrics | Limit output | 7 returned, none for growth |
| `prompts.ts:137-139` | 7 to 14 components, 3 list items, 6 requirement IDs | Limit output | Contributed: interfaces are one or two words |
| `prompts.ts:144` | 3 to 8 "core" entities, 8 fields | Limit output | **Affected.** Six entities |
| `prompts.ts:145` | 2 to 4 "critical" workflows, 8 steps | Limit output | **Affected.** Exactly four |
| `prompts.ts:177` | 140 to 260 words per section | Limit output | **Affected.** One short section for all APIs |
| `prompts.ts:182-183, 190` | Requirement kinds; 32 requirements, 120 chars | Limit prompt size | **Affected.** Business rules never sent |
| `prompts.ts:74, 87-88` | Responsibilities to 110 chars; entity and workflow names only | Limit prompt size | **Affected.** Writers cannot see fields or steps |
| `prompts.ts:192` | 8 assumptions, not PRD-based ones | Limit prompt size | Low |
| `prompts.ts:227` | 20 must-have requirements, 80 chars | Limit prompt size | **Affected.** 16 of 36 hidden from the change planner |
| `change.ts:321` | 30 requirements, 90 chars; workflows blanked | Limit prompt size | **Affected.** Workflows were rebuilt blind |
| `change.ts:379` | 24 requirements, 110 chars | Limit prompt size | 12 hidden from the decision update |
| `change.ts:253, 364, 412` | Batches of 6, 4, 4 | Smaller calls | Batching decides which sections see functional requirements |
| `pipeline.ts:62` | Figure check ignores percentages | Detect stated volumes | **Affected.** 30% growth never checked |
| `pipeline.ts:195` | If a whole batch is missing, only half is retried | Bound cost | Not triggered |
| `pipeline.ts:199, 337` | Placeholder text for a missing section | Honest fallback | Not triggered |
| `pipeline.ts:123-137` | Drops references to unknown components | Integrity | No evidence of loss |
| `pipeline.ts:156` | Table cells beyond the header count are cut | Valid tables | Not observed |
| `sections.ts:178, 212, 217` | 3 responsibilities, 80 rows, 90 chars | Layout | None: 36 requirements |
| `diagrams.ts:141, 154, 203` | 12 fields, 4 stores, 4 sequence diagrams | Readability | Not reached |
| `studio.ts` 73, 130, 247-274, 351-353, 493-495; `prompts.ts:298` | Various excerpts of the conversation and 16 key requirements | Fit the budget | Chat only |
| `studio.ts:375-379` | Drops earlier turns, then detail | Fit the budget | Chat only |
| `plan/agent.ts:118, 175-180, 213, 247` | 13,000 or 6,800 chars, 16 to 25 items | Fit the budget | Planning chat only, not used in this run |
| `parse.ts:13, 24` | 400,000 characters | Input guard | Not reached |
| `groq.ts:126, 142` | 5 network attempts, backoff to 30 s | Resilience | Worked as intended |

There is **no top-K vector retrieval, no context compaction and no schema `maxItems`** in the generation path. Item counts are limited only by prompt wording and output room.

### 2.6 Latent limit: longer PRDs will fail

This did not affect Orderly, but it matters for arbitrary PRDs. The analysis call needs at least 3,000 output tokens, so its input cannot exceed 4,600 estimated tokens. After the fixed instructions and schema, that leaves about **9,900 characters for the PRD** [C], although the upload limit is 400,000. A schema for chunked extraction exists (`schemas.ts:79-80`), but nothing uses it. A longer PRD should stop with a clear "too-large" error, not lose content silently.

---

## 3. Reconstructed model requests

- "In est." is the application's estimate [C]. "In / Out" is actual usage [R].
- For failed calls, usage was not recorded, so output is estimated from the logged length at about 4.2 characters per token [E].
- Finish reasons for successful calls are [U].

### 3.1 Design v1

| # | Time | Call | In est. | In / Out | Max out | Requirements supplied | Omitted | Outcome |
|---|---|---|---|---|---|---|---|---|
| 1 | 01:17:24 | analysis | 3,052 | U / ~3,470 E | 4,548 | Whole PRD | Nothing | **400**, invalid `/statedConstraints/7/category`. Repaired locally (`other` is allowed) |
| 2 | 01:17:45 | architecture | 2,482 | 2,211 / 3,170 | 4,600 | 36 of 36 | PRD text | OK |
| 3 | 01:18:20 | architecture-model | 2,694 | U / ~2,295 E | 3,600 | 36 of 36 | Interfaces, failure behaviour | **400**, invalid `/entities/0/relations/0/cardinality`. Accepted after local repair |
| 4 | 01:18:53 | decisions | 3,423 | 3,010 / 2,564 | 4,177 | 36 of 36 | Entity fields, workflow steps | OK |
| 5 | 01:19:53 | sections:1 (summary, high-level, cloud, networking, scalability) | 4,074 | 3,574 / 1,674 | 3,500 | 32 | BR-001 to BR-004 | OK |
| 6 | 01:20:33 | sections:2 (API, data model, partitioning, consistency, caching) | 4,067 | 3,584 / 2,366 | 3,500 | 32 | BR-001 to BR-004 | OK |
| 7 | 01:21:15 | sections:3 (messaging, reliability, DR, security, access) | 3,820 | 3,377 / 1,721 | 3,500 | 22 | All FR, all BR | OK |
| 8 | 01:21:58 | sections:4 (CI/CD, IaC, observability, alerting, SLO) | 3,808 | 3,369 / 1,737 | 3,500 | 22 | All FR, all BR | OK |
| 9 | 01:22:42 | sections:5 (incidents, testing, cost, trade-offs, risks) | 4,084 | 3,590 / 2,006 | 3,500 | 32 | BR-001 to BR-004 | OK |

Every section call also omitted entity fields, entity relations, workflow steps and component interfaces.

### 3.2 Studio activity between v1 and v2

| # | Time | Call | Result |
|---|---|---|---|
| 10 | 01:24:24 | studio-read:1 | OK, 3,347 / 1,554. Question about p95 of 200 ms |
| 11 to 19 | 01:28:46 to 01:35:45 | Four failed write attempts, nine provider calls | Eight `tool_use_failed` errors (mislabelled tool names) and one 429. Nothing applied; design unchanged |

### 3.3 Design v2 change

Requirement selection is derived from code. Section batches are derived from the recorded call numbers and the 16 rewritten sections.

| # | Time | Call | In / Out | Max out | Requirements supplied | Omitted | Outcome |
|---|---|---|---|---|---|---|---|
| 20 | 01:54:11 | studio:1 | U / ~380 E | 2,000 | Key subset | n/a | 400, wrong tool label, recovered |
| 21 | 01:54:38 | change-plan | 4,636 / 1,728 | U | 20 | **All SEC, OPS, CON, DEP** | OK |
| 22 | 01:55:04 | change-details:1 | U / ~635 E | 2,400 | None | All | 400 at `/components/0`, accepted after local repair |
| 23 | 01:55:38 | change-model | U / ~2,480 E | 3,600 | 30 | CON-003, CON-004, all DEP; **current workflows and relations** | 400, invalid cardinality, accepted after local repair |
| 24 | 01:55:53 | change-decisions:1 | n/a | 2,650 | 24 | All OPS, CON, DEP | **429**, waited |
| 25 | 01:56:45 | change-decisions:1 retry | 2,816 / 1,563 | 2,650 | 24 | Same | OK |
| 26 | 01:57:30 | change-sections:1 (summary, high-level, API, data model) | 4,113 / 1,420 | 2,980 cap | 32 | All BR | OK |
| 27 | 01:58:11 | change-sections:5 (partitioning, messaging, caching, access) | 3,892 / 1,371 | 2,980 cap | 22 | **All FR**, all BR | OK |
| 28 | 01:58:50 | change-sections:9 (cloud, networking, scalability, reliability) | 3,867 / 1,254 | 2,980 cap | 22 | **All FR**, all BR | OK |
| 29 | 01:59:31 | change-sections:13 (consistency, CI/CD, testing, cost) | 4,120 / 1,483 | 2,980 cap | 32 | All BR | OK |

### 3.4 Engineering plan

| # | Time | Call | In est. | In / Out | Max out | Requirements supplied | Omitted | Outcome |
|---|---|---|---|---|---|---|---|---|
| 30 | 04:15:55 | plan-epics, attempt 1 | 3,600 | U / 3,600 (at limit) | 3,600 | 36 of 36 | Structured design | **400, output truncated**, 14,829 chars |
| 31 | 04:16:17 | plan-epics, attempt 2 | 5,627 | U / 1,973 (at limit) | **1,973** | 36 of 36, plus 7,000 chars of attempt 1 | Same | **400, output truncated**, 7,946 chars. **Accepted: 5 epics** |
| 32 | 04:16:47 | plan-items:E1 | 3,669 | 3,194 / 2,981 | 3,931 | 36 of 36 (E1 cites none, so no filter) | None | OK, 5 items |
| 33 | 04:17:33 | plan-items:E2 | 3,315 | 2,890 / 2,416 | 4,285 | 18 | **All FR, BR, DEP** | OK, 4 items |
| 34 | 04:18:13 | plan-items:E3 | 3,494 | U / ~2,895 E | 4,106 | 22 | FR-002, 003, 006 to 010; BR-002 to 004; all DEP | **400** at `/items/4/basis`. 5 generated, **4 kept** |
| 35 | 04:18:41 | plan-items:E4 | 3,493 | U / ~2,220 E | 4,107 | 20 | FR-001, 003 to 010; BR-001, 003, 004; all DEP | **400** at `/items/3/basis`. 4 generated, **3 kept** |
| 36 | 04:19:06 | plan-items:E5 | 3,547 | n/a | 4,053 | 20 | FR-001, 002, 004 to 010; BR-001 to 003; all DEP | **429**, waited |
| 37 | 04:20:09 | plan-items:E5 retry | 3,547 | 3,068 / 2,787 | 4,053 | Same as above | Same | OK, 5 items |
| 38 | 04:20:23 | plan-dependencies | 1,406 | 1,175 / 2,152 | 2,400 | None (titles only) | All | OK, 33 links |

The two 429 rows are the same request before and after waiting. No deterministic fallback generator was used in this run.

---

## 4. Requirement loss analysis

### 4.1 Why FR-006 to FR-010, consecutively

| Possible cause | Verdict | Evidence |
|---|---|---|
| Not extracted from the PRD | Ruled out | All five are in the stored requirements, marked `must`, with citations |
| Statement or context truncation | Ruled out | The rebuilt epic prompt contains all 36 requirements, uncut. No omission notice |
| Schema item limit | Ruled out | No `maxItems` in the epic schema |
| ID clean-up after generation | Ruled out | `removedInvalidReferences` is 0 |
| **Output cut off, combined with generation order** | **Main cause, class B** | See below |
| **Filter in the item calls** | **Contributing cause, class A** | `plan/generate.ts:128` |
| **No coverage check** | **Why it was not corrected, class A** | `plan/generate.ts:101-109` |

**Evidence chain for the epic call:**

1. Attempt 1 ran out of output at 3,600 tokens, 14,829 characters. [R]
2. Attempt 2 had a limit of only 1,973 tokens. [R]
3. That number is only possible if the correction included the previous answer. A plain regeneration would have had about 3,600 again. With 7,000 characters of previous answer, 1,973 matches a feedback message of about 273 characters. [C]
4. So attempt 1 was readable as JSON, was rejected for some problem, and its first 7,000 characters were shown to the model.
5. In the stored result, the fifth epic ends at character **6,879**. An answer of that shape shows almost exactly five epics in its first 7,000 characters. [C]
6. The average stored epic is 1,084 characters. Attempt 1 was twice as long, so it probably held around 10 epics. [E]
7. The stored result has two milestones, although the prompt asks for 3 to 5, and empty lists for tooling assumptions and planning notes. These are the last fields in the schema, as expected after a cut-off. [R]
8. The five epics follow requirement order: foundations, then FR-001, 004, 005, then FR-002, then FR-003. The next topics would be FR-006 onward.

**Confirmed:** both answers were truncated, and the shorter one was kept. **Not provable:** that attempt 1 contained epics for FR-006 to FR-010, because its text was not saved. Hence class B.

After that, the filter made recovery very unlikely. FR-006 to FR-010 were visible in only one of the five item calls: E1, about cloud infrastructure.

### 4.2 Unlinked is not the same as missing

| Group | Requirements | Count |
|---|---|---|
| **No real implementation work** | FR-006, FR-007, FR-008, FR-010, BR-003, CAP-002, SEC-002, CON-004, DEP-002, DEP-004 | 10 |
| **Partly covered, not linked** | FR-009, DEP-003 (event routing only), OPS-004 (some retries), NFR-002 (Multi-AZ), NFR-004 (backups, no recovery test) | 5 |
| **Covered, only the link is missing** | CON-001, CON-003, DEP-001 | 3 |

Eight of 18 components have no work item: the web, mobile and POS clients, loyalty publisher, load-test harness, and the ShipFast, Snowflake and Loyalty systems. The Fulfillment Service and Analytics Publisher appear only as routing targets in TASK-006.

### 4.3 Full traceability matrix

- All rows were extracted and passed to the architecture stage.
- "Epics" and "Items" show whether planning received the requirement. "E1 only" means just the infrastructure call saw it.
- "Validated" is the same for every row: the ID reference only, never the content.
- "Work" means actionable stories or tasks, not descriptions.

| ID | PRD statement (short) | In architecture (v2) | In relevant design sections | Epics | Items | Actionable work | Meaningful criteria | First lost or weakened | Probable cause |
|---|---|---|---|---|---|---|---|---|---|
| FR-001 | Orders from web, app, POS | Yes, 5 components, checkout workflow | Yes | Yes | E1, E3 | Partial: order API. No client work | Partial | Epics | Clients have no epic |
| FR-002 | Reserve stock, release after 15 min | Yes | Partial: no Reservation entity | Yes | E1, E4 | Yes: STORY-006 to 008 | Yes | Entities | 3 to 8 core entities |
| FR-003 | Authorize and capture by Stripe | Yes | Partial: no payment webhook | Yes | E1, E5 | Yes: STORY-009 to 011 | Yes | Workflows | No structured API contracts |
| FR-004 | Idempotent checkout | Yes, but Redis is not a component | Yes | Yes | E1, E3 | Yes: STORY-004 | Yes | Components | No consistency check |
| FR-005 | Order lifecycle | Yes | Partial | Yes | E1, E3 | Yes: STORY-005 | Yes | Minor | n/a |
| **FR-006** | 3PL requests and shipment webhooks | Component yes; **workflow lost in v2** | **No endpoint, not cited** | Yes | **E1 only** | **None** | No | v2 change, then epics | Workflows rebuilt blind; truncation |
| **FR-007** | Returns in 30 days, refunds | Refund workflow; no Return or Refund entity | **No endpoint, not cited** | Yes | **E1 only** | **None** (refund test only) | No | Entities, then epics | Entity limit; truncation |
| **FR-008** | Search by number, email, phone | **No component**; cited wrongly by the refund workflow | **No endpoint; v1 index removed in v2** | Yes | **E1 only** | **None** | No | Components | No coverage check |
| **FR-009** | Events to warehouse and loyalty | Yes | Yes, as messaging | Yes | **E1 only** | Routing only (TASK-006) | Weak | Epics | Truncation |
| **FR-010** | Daily reconciliation report | Workflow only, no component | Not described | Yes | **E1 only** | **None** | No | Components | No coverage check; truncation |
| BR-001 | Shipped only after capture | Yes | Not sent to writers | Yes | E1, E3 | Yes: STORY-005 | Yes | Sections | Rules excluded |
| BR-002 | Never oversell | Yes; dropped from workflow citations in v2 | Not sent to writers | Yes | E1, E4 | Yes: STORY-006, 007 | Yes | Sections | Rules excluded |
| **BR-003** | Shipment references its order lines | Cited by a component; **no shipment-line entity** | Not sent to writers | Yes | E1 only | **None** | No | Entities | Entity limit; no coverage check |
| BR-004 | Refund at most the captured amount | Refund workflow | Not sent to writers | Yes | E1, E5 | **Test only** (TASK-009); STORY-011 cites it without a matching criterion | Test only | Sections, then epics | Rules excluded; no refund epic |
| NFR-001 | Checkout p95 at most 400 ms | Yes | Yes, with conflicting thresholds | Yes | All | Yes: STORY-003, TASK-007 | Yes | v2 change | No consistency check |
| NFR-002 | 99.9% availability | Yes | Yes | Yes | All | Partial: Multi-AZ | No | Items | No coverage check |
| NFR-003 | Strong consistency | Yes | Yes, with an incorrect cross-service claim | Yes | All | Yes | Partial | Sections | No semantic check |
| NFR-004 | RPO 1 min, RTO 30 min | **No component, decision or workflow** | Yes, DR section | Yes | All | Backups only, no recovery test | No | Components | No coverage check |
| CAP-001 | 1,200 orders per minute | Yes | Yes | Yes | All | Partial: k6 subtasks | Weak | Items | Prompt guidance only |
| **CAP-002** | 4M per year, growing 30% | Cited; **growth not modelled** | Wrong storage figures | Yes | All | **None** | No | Analysis | No growth assumption |
| SEC-001 | Minimal PCI scope | Yes | Yes | Yes | All | Yes: STORY-002, 009, 010 | Yes | None | n/a |
| **SEC-002** | GDPR and erasure | Assigned only to Payment Service | Brief mention | Yes | All | **None** | No | Epics | Not assigned to an epic |
| SEC-003 | 7-year tamper-evident audit | Yes, but no Audit entity | Yes | Yes | All | Weak: event archive only | Weak | Entities | Entity limit |
| SEC-004 | Okta and RBAC | Yes; Okta is not a component | Yes | Yes | All | Yes: TASK-004, 008 | Yes | Minor | n/a |
| OPS-001 | ServiceNow changes | Cited | Yes | Yes | All | **Epic criterion only**, no item does it | Epic only | Items | ID-only check |
| OPS-002 | Grafana Cloud | Cited only by Event Bus | Yes | Yes | All | Yes: TASK-007, STORY-012 | Yes | Minor | n/a |
| OPS-003 | PagerDuty | **No component, decision or workflow** | Yes | Yes | All | Yes: TASK-007, STORY-012 | Yes | Minor | n/a |
| OPS-004 | Auto-retry, then manual handling | Yes | Yes, retry counts differ | Yes | All | Partial: STORY-008, 011. No manual queue | Partial | Items | No coverage check |
| CON-001 | AWS us-east-1 | Decision | Yes | Yes | All | Yes, unlinked: TASK-001 | Yes | Link only | ID-only check |
| CON-002 | Team of 12; Kotlin, Spring Boot, PostgreSQL | Technology yes, **team size lost** | n/a | Yes | All | Technology yes | Partial | **Analysis** | Merged statement; no team field |
| CON-003 | Terraform and Bitbucket | No component, decision or workflow | Yes | Yes | All | Yes, unlinked: EPIC-002, TASK-001 to 006 | Yes | Link only | ID-only check |
| **CON-004** | Under $18,000 per month | Decision | Cost drivers only | Yes | All | **None** | No | Items | Not assigned |
| DEP-001 | Stripe | Yes | Yes | Yes | E1 only | Yes, unlinked: STORY-009 to 011 | Yes | Link only | DEP hidden by the filter |
| **DEP-002** | ShipFast API and webhooks | Yes | No contract | Yes | E1 only | **None** | No | Epics | As FR-006 |
| DEP-003 | Snowflake | Yes | Yes | Yes | E1 only | Routing only | Weak | Epics | As FR-009 |
| **DEP-004** | Loyalty platform | Yes | Yes | Yes | E1 only | **None** | No | Epics | As FR-009 |

**PRD content outside the 36 requirements**

| PRD content | Result |
|---|---|
| 3 objectives | Extracted. OBJ-002 (80% less reconciliation effort) appears in the initiative outcomes with no work behind it |
| Team of 12 engineers (S8.P2) | **Lost during extraction.** CON-002 became "Use Kotlin, Spring Boot, PostgreSQL." |
| Returns within 30 days **of delivery** | Weakened to "within 30 days" |
| 140 stores, legacy monolith | Background only, not a stated requirement. Migration was never raised as an open question |
| 3 out-of-scope items | Extracted as non-goals. "Storefront UI" is out of scope, so missing web UI work may be partly correct |

---

## 5. System design generation

### 5.1 Structure

- The initial design took 9 calls: analysis, components, model, decisions, and 5 section batches.
- Of 36 sections, 25 are written by the model or partly by it. The other 11 are rendered by code: objectives, scope, functional requirements, non-functional requirements, assumptions, capacity, low-level design, service responsibilities, data flows, decision records and traceability.
- Sections are not independent calls. They are written in fixed groups of five (`sections.ts:81-87`), and in groups of four during a change.
- **Sections do not receive all relevant requirements.** Business rules are never included. Functional requirements are included only if the batch contains the API, summary or testing section (`prompts.ts:182-183`). Data model gets them only because it shares a batch with the API section.
- Entities are produced by the model call, which did receive all 36 requirements. The API section received 32.
- All four external systems are present as components, but **none has an integration contract**.

### 5.2 Were the outputs squeezed by token limits?

**No.** Section calls used 1,254 to 2,366 tokens of 2,980 to 3,500 allowed. Several sections are also shorter than the requested 140 words: the API section has about 94 and the trade-offs section about 91. The constraint was the instructions and missing checks, not output room.

### 5.3 Why specific content is missing

| Gap | What is stored | Why |
|---|---|---|
| **API contracts** | v1 has **no endpoint table**, though the section brief asks for one (`sections.ts:49`). v2 has 5 endpoints: create, get and update order; internal capture; stock lookup | There is no structured API model. Components hold only labels such as "REST". The whole API is one short text section, and nothing checks it against the requirements. **Class A** |
| Returns, refunds, search, shipment webhook, payment webhook | None have an endpoint. No relationship goes from Stripe back to our services | Same |
| **Entities** | Order, OrderItem, Inventory, Payment, Shipment, Customer | The prompt asks for 3 to 8 "core" entities (`prompts.ts:144`). The model stopped at six, inside the limit, so wording and missing checks are the likely cause. **Class B** |
| Missing entities | Return, Refund, ShipmentLine, Reservation, AuditRecord, Outbox, ReconciliationReport | The design contradicts itself here: components own `inventory_reservations` and `order_audit`, and the text describes an `outbox` table, but none are entities. Nothing compares them |
| **Entity relationships** | OrderItem, Shipment and Payment have none in v2 | The model used an unsupported relationship type at least once per version. The schema has no "many-to-one" (`schemas.ts:111`), and the repair step deletes what it cannot fix. The exact values are [U]. Impact is moderate, because most links also exist in the other direction. **Class A for the deletion** |
| **Partial shipments** | Shipment has an order ID but no order lines | BR-003 needs a shipment-to-line link. The model call saw the rule; no check caught the gap |
| **Payment failure handling** | `CaptureFailed` is published, but nothing consumes it. No release of stock after a failed capture | At most 4 workflows, happy path only. v1 described a saga for checkout; the v2 rewrite dropped it |
| **Fulfilment workflow** | Present in v1 (FR-006, BR-001, BR-003, with the webhook). **Gone in v2** | The change step rebuilds all workflows but sends `workflows: []` (`change.ts:321`), so the model cannot preserve what it cannot see. **Class A** |
| **Search indexes** | v1 had indexes on email and order number for FR-008. v2 text does not | In the change, that section was written in a batch without functional requirements. **Class B** |

### 5.4 Seven-year storage

Formulas are written by the model and calculated by code (`capacity.ts:36-122`). The arithmetic is correct. The formula is wrong:

```
stored formula:  orders_per_year * avg_order_size_bytes * (retention_days / 365)
result:          4,000,000 * 1,024 * 7                     = 28.7 GB
with 30% growth: 4,000,000 * 1,024 * ((1.3^7 - 1) / 0.3)   = 72.0 GB   (2.5 times more)
```

This assumes the first year has 4 million orders. By year 7 the volume would be about 19.3 million orders per year. The 1,024-byte order size is itself an assumption.

- "Growing 30% annually" stayed in the text of CAP-002 but never became an assumption.
- The safety check for stated figures ignores percentages (`pipeline.ts:62`). It passed because the same paragraph's 4 million figure had been captured.
- The formula engine already supports powers, so it can calculate growth. I confirmed this offline.
- The text adds to the error: it counts 4.1 GB per year **plus** 28.7 GB of audit data, although both figures describe the same order records.

### 5.5 Rendering and PDF export

Ruled out as a cause. The deterministic parts render all stored entities, fields, workflows and components. The PDF renderer writes every block, including expandable ones (`server/pdf.ts:36-43`), and has no item limit. The missing content is absent from the stored design itself.

### 5.6 Cross-section consistency

Validation covers references to unknown components, unknown requirement IDs in components, cloud and language rules, diagram syntax and failed formulas (`validate.ts:44-83`). **Requirement coverage and agreement between sections are not checked.** v2 was reported as "passed" with no warnings, despite:

| Contradiction in v2 | Detail |
|---|---|
| Latency thresholds | 400 ms in the PRD, SLO, alerts and incidents; **200 ms** fails the load-test pipeline; 300 ms triggers scaling; 100 ms and 150 ms for database writes |
| Redis | Used by ADR-006 and several sections, but **not a component** |
| Event delivery | "At-least-once" in messaging, "exactly-once" in consistency |
| Retries | 3 in the capture worker, 5 in messaging and alerting |
| Transactions | "All write paths in a single database transaction" across separately deployed services |
| Style | "Modular monolith" but four separate Fargate services |
| Unknown assumption | The security section cites ASM-007. Only five assumptions exist |
| Scaling rule | Add read replicas above 0.5 reads per second, "well below" an average of 0.63 |

The 200 ms threshold came from your Studio request to improve p95 latency. The change updated the load-test component but not the requirement, SLO or alerts, and the application did not flag the difference.

The document's own traceability section counts requirements with no component, decision or workflow. In v2 these are NFR-004, OPS-003 and CON-003. That count does not affect the validation result or approval.

---

## 6. Engineering planning

### 6.1 What planning received

| Content | Sent? |
|---|---|
| Original PRD | No, only title and file name |
| Extracted requirements | All 36 to the epic call; 18 to 36 to item calls; none to the dependency call |
| Components | ID, name, kind, technology, hosting |
| Responsibilities, interfaces, failure behaviour, requirement links | **No** |
| Entities, relationships, workflows, diagrams | **No** |
| Decisions | Titles and choices |
| Capacity | Up to 8 figures, without formulas |
| The 36 written sections | **No** |

The brief used 6,692 of its own 10,500-character allowance, so a compact list of entities and workflows could have been included. The trade-off is less room for output.

### 6.2 Why exactly these numbers

| Result | Explanation | Type |
|---|---|---|
| **5 epics** | The accepted answer was cut off at 1,973 tokens. The app's own estimate implies 9 to 12 epics (`plan/generate.ts:335-342`) | **Truncation** |
| **12 stories, 9 tasks** | The model wrote 23 items (5, 4, 5, 4, 5). Two were deleted by the repair step, leaving 21 | Model choice, minus **software deletion** |
| **84 subtasks** | 20 + 18 + 16 + 11 + 19. The deleted items' subtasks are also gone | Model choice, minus deletion |
| **98 story points** | Sum of the model's values | Model values, added by code |
| **238 to 360 hours** | Subtask totals. The model's own item estimates add up to 275 to 416, but are replaced whenever subtasks exist (`compute.ts:104-108`) | Software rule |
| **9 sprints** | Length of the longest dependency chain. See 6.6 | **Software rule** |
| Only 3 of 14 domains | Follows from the five epics | Consequence of truncation |

There is no hard-coded maximum for epics, stories or subtasks in the code.

### 6.3 The two deleted work items

`repairToSchema` replaces an invalid value with "other" if the schema allows it. Otherwise it removes the **whole enclosing list element**. The `basis` field has no "other" option (`plan/types.ts`, `TRACE_BASIS`), so one invalid label removes a complete work item.

| Epic | Rejected position | Response length | Length of items kept | Stored keys |
|---|---|---|---|---|
| E3, Order Service | Fifth item | 12,158 chars | 10,370 | T1 to T4 |
| E4, Inventory Service | Fourth item | 9,333 chars | 7,621 | T1 to T3 |

An offline replay with one invalid `basis` gave the same result: five items in, four out, no warning. The titles of the lost items are [U]. The progress display showed only the number kept.

### 6.4 Duplicates and wrong parents

| Finding | Evidence |
|---|---|
| Duplicate order endpoint | STORY-001 "Develop Create Order endpoint with inventory reservation" and STORY-003 "Implement Create Order endpoint with inventory reservation" |
| Overlapping payment work | STORY-002 (create checkout with Stripe) and STORY-009 (create Stripe PaymentIntent) |
| Wrong parent | STORY-001, STORY-002, TASK-006 and TASK-007 sit under EPIC-002, "Implement Infrastructure as Code Pipeline" |
| Epic without its own work | No item under EPIC-002 builds the pipeline or the ServiceNow link its criteria require |

Causes:

- The E2 call went off topic. The prompt named the epic, listed "Develop Order Service API" as out of scope, and said not to repeat other epics' work. This is **model behaviour**. Hiding functional requirements from that call did not prevent it.
- The E3 call was then given STORY-001 as already planned, and repeated it anyway. Also model behaviour.
- **The application did not detect either.** The parent is always the epic whose call produced the item (`plan/generate.ts:234-243`). Validation checks only that the types fit, so a story under any epic passes. There is no duplicate detection.
- Items also inherit the epic's domain, so service work is labelled `infrastructure-as-code`.

Planning has no deduplication step that could remove legitimate work. The only content removal is the repair step in 6.3.

### 6.5 Team size

1. The PRD's team of 12 was lost at extraction. The schema has no team field and the prompt does not ask for one.
2. Planning never sees the PRD, so it cannot recover it.
3. `defaultAssumptions` (`compute.ts:189-213`) then derives a fixed team from component counts: 3 backend, 1 frontend, 1 DevOps, 1 SRE, 1 QA, 1 tech lead = **8**.

The plan labels this as a default, but nothing tells the user that the PRD says otherwise.

### 6.6 Effort and sprints

The scheduler starts dependent work in the **sprint after** its blocker ends (`compute.ts:278-279`). A two-day task therefore takes a whole two-week sprint whenever something depends on it.

| Offline test on the stored plan | Sprints |
|---|---|
| As stored, 8 engineers | 9 (low, expected and high all 9) |
| 12 engineers | **9** |
| 8 engineers, no dependencies | **2** |

The longest chain has exactly nine items. Planned hours are 9.5 to 68 per sprint against a capacity of 384. The nine-sprint figure therefore reflects the dependency chain, not effort or team size. Correcting the team to 12 would not change it.

### 6.7 Order effects

Work items are generated one epic at a time, each with its own budget, so early epics do not take tokens from later ones. Early **epics within the single epic call** do take space from later ones. That is the mechanism described in 4.1.

---

## 7. Validation and repair

| Question | Answer |
|---|---|
| When does validation run? | Format checks run during each call. Coverage is calculated once, after all model calls (`generate.ts:177`, `compute.ts:652-666`) |
| Is failure feedback sent to the model? | For format problems, yes, once. For missing requirements, **never** |
| Do missing requirements trigger more work? | **No** |
| Is there targeted repair? | No. The user can ask for changes in chat afterwards |
| Is coverage semantic? | No, only whether an ID is mentioned anywhere, including on an epic (`compute.ts:581`) |
| Can an incomplete plan be completed and approved? | **Yes.** Only `errors` block saving and approval (`generate.ts:178`, `service.ts:491`). Uncovered must-haves are a warning (`compute.ts:646-647`) |
| Are duplicates detected? | Duplicate references and dependencies only |
| Is the hierarchy checked? | Types only, not meaning |
| Is every component checked for work? | No |
| Are acceptance criteria compared with requirements? | No. Only their presence is checked |
| Is design approval gated? | No completeness check (`harness.ts:557-569`) |

**Why the gaps were found but the plan was still returned.** `validatePlan` places the finding in `warnings`. Generation stops only for `errors`, of which there were none. The job was marked `succeeded`, and the user saw one line naming the first eight IDs. The software worked as written. The severity and timing are wrong, and no repair step exists.

ID-based coverage is wrong in both directions. TASK-002 (database setup) counts as covering FR-001, "place orders". EPIC-005 counts as covering refund limits with no refund story. Meanwhile Stripe work exists but is shown as uncovered.

---

## 8. Groq limits and failure handling

| Event in this run | Count | Information lost? |
|---|---|---|
| Tokens-per-minute 429 | 3 (01:29:42, 01:55:53, 04:19:06) | **No.** All retried successfully. The last cost about one minute |
| Timeouts | 0 | n/a |
| Daily quota exhaustion | 0 | n/a |
| Context-length errors | 0 | n/a |
| **Output truncation** | **2** (both epic attempts) | **Yes, the largest loss** |
| Invalid structured output | 6 (analysis, 2 model calls, change-details, E3, E4) | **Yes:** two work items, at least one relation in each model call. Effect on change-details is [U]. Analysis lost no element at the reported position |
| Tool label errors | 9 | No. Eight applied nothing; the ninth was recovered |
| Skipped batches, deterministic fallback | 0 | n/a |
| Retry exhaustion | 1 (epics, after two attempts) | Hidden: treated as success |
| **Silent recovery that removed information** | **At least 5 calls** | Epics, E3, E4, architecture-model, change-model |

**Does the application sacrifice completeness to stay within limits? Yes, at design time.** The scheduler itself behaves well: it waits rather than dropping scope. The compromise is in fixed choices made to fit small requests: one call for all epics, short sections, few entities and workflows, and reduced context.

---

## 9. Root causes, prioritised

Token and latency impact assumes about 5,500 tokens per call and 8,000 tokens per minute, so roughly 40 seconds per additional call. All impact figures are [E].

| ID | Finding | Stage | Severity | Class | Evidence | Location | Impact | Recommended correction | Cost |
|---|---|---|---|---|---|---|---|---|---|
| RC-01 | Epic output truncated twice and accepted as complete | Epics | Critical | **A** (which epics were lost: **B**) | Two provider truncation errors; 1,973 limit | `plan/generate.ts:98-112`, `llmjson.ts:97-128` | Likely source of most missing scope | Treat truncation as failure. Split into a short outline, then details | +1 to 3 calls |
| RC-02 | The retry shrinks its own output room and may replace a larger result with a smaller one | All structured calls | Critical | **A** | Rebuilt limits; stored length matches attempt 2 | `llmjson.ts:67-71, 122` | Makes truncation worse | After truncation, split or continue. Never replace with less content without comparing | Neutral |
| RC-03 | Uncovered must-haves are only a late warning | Plan validation | Critical | **A** | 18 uncovered, job succeeded | `compute.ts:646-647`, `generate.ts:178` | Incomplete plans look finished | Coverage gate with targeted repair | +1 to 4 calls when needed |
| RC-04 | Requirements that no epic cites are hidden from item calls | Work items | High | **A** | FR-006 to 010 absent from 4 of 5 rebuilt prompts | `generate.ts:127-128` | Omissions cannot recover | Require every requirement to have an owner before this stage | None |
| RC-05 | One invalid label deletes a whole work item, silently | All structured calls | High | **A** | E3 and E4 lengths and keys; offline replay | `llmjson.ts:180-181` | Two items lost here | Repair the field, not the item. Report and regenerate any drop | 0 to +1 call |
| RC-06 | Planning does not receive entities, workflows, interfaces or responsibilities | Planning | High | **A** (effect: **B**) | Rebuilt brief | `plan/prompts.ts:32-60` | Generic work, components without work | Send the relevant part of the design per domain | +300 to 900 tokens per call |
| RC-07 | API contracts have no structured model or check | Design | High | **A** | Free-text only; 0 and 5 endpoints | `schemas.ts:84-101`, `sections.ts:49` | Missing endpoints | Add structured endpoints and webhooks linked to requirements | +2 to 3 calls |
| RC-08 | Few "core" entities and "critical" workflows are requested | Design | High | **A** for the limit, **B** for the effect | Six entities, exactly four workflows | `prompts.ts:142-145` | Missing returns, refunds, shipment lines | Generate by domain; compare with owned data and requirements | +1 to 3 calls |
| RC-09 | Changes rebuild workflows without seeing the current ones | Studio change | High | **A** | v1 fulfilment workflow absent in v2 | `change.ts:321, 328` | Unrelated content lost in a change | Send current content; accept edits only; flag lost coverage | +300 to 600 tokens |
| RC-10 | Duplicate and misplaced stories go undetected | Work items | High | **A** | STORY-001/003; service work in EPIC-002 | `generate.ts:234-243`, `compute.ts:596-649` | Duplicate effort, wrong hierarchy | Similarity check; each requirement has one owning epic | 0 to +1 call |
| RC-11 | Section writers never see business rules, and often not functional requirements | Sections | Medium | **A** | Rebuilt prompts | `prompts.ts:182-183` | Rules missing from design text | Select requirements by section | +50 to 300 tokens |
| RC-12 | Growth is not modelled | Analysis, capacity | Medium | **A** | 28.7 GB against 72.0 GB | `pipeline.ts:62`, `prompts.ts:116-117` | Storage 2.5 times too low | Extract growth rates; standard growth formulas in code | About +50 tokens |
| RC-13 | PRD team size lost, then replaced by a default | Analysis, planning | Medium | **A** | CON-002 text; fixed team of 8 | `compute.ts:189-213`, `schemas.ts:41-76` | Wrong team and capacity | Extract delivery constraints; label any default clearly | About +50 tokens |
| RC-14 | Sprint count reflects the dependency chain, not effort | Scheduling | Medium | **A** | 9 sprints with 8 or 12 engineers, 2 without dependencies | `compute.ts:278-279` | Misleading timeline | Allow dependent work in the same sprint | None |
| RC-15 | No check that sections and models agree | Design | Medium | **A** | Section 5.6 | `validate.ts:44-83` | Contradictory approved design | Deterministic checks for components, IDs and thresholds | None to +1 call |
| RC-16 | Coverage counts ID mentions, not content | Validation | Medium | **A** | TASK-002 "covers" FR-001; Stripe "uncovered" | `compute.ts:578-590` | Misleading in both directions | Count work items only; add a semantic check | +1 to 2 calls |
| RC-17 | The change planner sees 20, 30 or 24 of 36 requirements | Studio change | Medium | **A** (effect: **C**) | Section 3.3 | `prompts.ts:227`, `change.ts:321, 379` | Conflicts with security or cost limits may be missed | Send all IDs in short form | +200 to 400 tokens |
| RC-18 | Fixed 7,600 budget with a conservative estimate | All | Medium | **A** | 12% to 20% over-estimate | `llmjson.ts:21`, `llm.ts:86` | Up to about 900 tokens unused per call | Calibrate from actual usage; split work rather than compress it | None |
| RC-19 | Drops, prompts, finish reasons and failed usage are not recorded | Observability | Medium | **A** | Section 0.3 | `groq.ts:195-219` | Loss is hard to notice or diagnose | Record requirement IDs sent, finish reason, dropped items, estimated usage | None |
| RC-20 | Unsupported relationship types are deleted | Design model | Low to medium | **A** | Two rejections; offline replay | `schemas.ts:111`, `llmjson.ts:180-181` | Incomplete entity links | Accept and convert "many-to-one" | None |
| RC-21 | PRDs above about 9,900 characters cannot be analysed | Analysis | Latent, high | **B** | Calculated from the code; not run | `pipeline.ts:221-222`, `schemas.ts:79-80` | Larger PRDs fail | Extract by section, then merge | +1 call per part |

### 9.1 Possible but unverified (class C)

- **Low reasoning effort** may contribute to off-topic items and weak coverage. More reasoning also uses output tokens, so it could make truncation worse.
- **Hidden reasoning** may have used part of the 3,600 tokens. At 4.1 visible characters per token, most of attempt 1 appears to be the answer itself.
- **Randomness.** Temperature is 0.4. A different run could give different omissions.
- **The 32-requirement target** may have encouraged the merge that lost the team size.

### 9.2 Investigated and ruled out (class D)

| Hypothesis | Why it is ruled out |
|---|---|
| The model's context window was exhausted | Largest recorded input 4,636 tokens of 131,072 |
| The PRD was truncated | 4,097 of 400,000 characters; sent whole to analysis |
| Requirement statements were cut | No shortened statement in any rebuilt initial-design or planning prompt |
| The epic call received only some requirements | All 36 were supplied |
| 429 errors caused skipped work | All three were retried successfully |
| The daily quota ran out | No such error |
| Old cached answers were reused | No cached calls in this run |
| PDF export dropped content | The content is absent from the stored design |
| A deterministic fallback replaced AI output | None was triggered |
| Invalid IDs were stripped from the plan | 0 removed |
| The wrong project or version was used | IDs and fingerprints match |

---

## 10. Recommended future architecture

This is a proposal only. Nothing here is specific to Orderly: requirements, domains and entities would all come from the PRD being processed.

### 10.1 Principles

1. **The provider limit is per minute, so spread work over time instead of compressing it.** Prefer several complete small calls to one compressed call.
2. **Every requirement has an owner at every stage**, checked by code.
3. **Nothing is dropped silently.** Every removal is recorded, repaired or shown to the user.
4. **Code decides completeness.** The model proposes content.

### 10.2 Evaluation of each option

| Option | Verdict | How it would work | Limits |
|---|---|---|---|
| Persistent requirement registry | **Adopt first** | One record per requirement with source text, type, numbers, owners and status at each stage | Needs a data migration for new versions |
| Requirement-aware context | **Adopt** | Each call states which IDs it must cover. Others appear as short titles | Slightly larger input |
| Domain-based decomposition | **Adopt** | Domains are derived from requirements and components; each requirement has one owner | Cross-domain rules need a shared list |
| Multi-call hierarchical generation | **Adopt** | Epic outline with titles and IDs only, then details, then items | More calls |
| Cross-stage traceability | **Adopt** | Requirement to component, entity, endpoint, workflow, work item and test | Links alone do not prove coverage |
| Section-specific retrieval | **Adopt** | Select by links in the registry. No vector search is needed at this size | Reconsider for very large PRDs |
| Deterministic math | **Extend** | Standard functions for growth, retention and peak load. Model supplies inputs only | Unusual formulas still need the model |
| Semantic validation | **Adopt, small** | A call that lists which requirements each batch truly satisfies, with quoted evidence | The model can be wrong; keep it advisory at first |
| Targeted regeneration | **Adopt** | Ask only for the missing IDs, then merge with a duplicate check | Needs clear merge rules |
| Bounded repair loops | **Adopt** | At most two rounds, stopping when nothing improves. Then mark the plan **incomplete** and list the gaps | A user decision is needed for remaining gaps |
| Checkpointing | **Extend** | Already exists per epic. Add per-domain and repair steps | Low effort |
| Rate-aware scheduling | **Keep and extend** | The scheduler already waits. Add a pre-run estimate and resume across days | Longer runs |

### 10.3 Proposed flow

```mermaid
flowchart TD
  A["PRD, by section"] --> B["Extract requirements and numbers"]
  B --> R[("Requirement registry")]
  R --> C["Components and domains"]
  C --> D["Per domain: entities, endpoints, workflows"]
  D --> G1{"Every requirement represented?<br/>checked by code"}
  G1 -->|"no, up to 2 rounds"| D
  G1 -->|yes| E["Written sections with selected context"]
  E --> F["Consistency checks"]
  F --> H["Approval, showing any gaps"]
  H --> I["Epic outline: titles and requirement IDs"]
  I --> G2{"Every requirement owned?<br/>checked by code"}
  G2 -->|no| I
  G2 -->|yes| J["Work items per epic, with its part of the design"]
  J --> G3{"Covered, no duplicates, right parent?"}
  G3 -->|"no, up to 2 rounds: missing IDs only"| J
  G3 -->|yes| K["Schedule and export"]
  G3 -->|"still missing"| L["Saved as INCOMPLETE with listed gaps"]
```

### 10.4 Estimated cost

Assumptions: a PRD of Orderly's size (36 requirements, about 18 components), 5,500 tokens per call, 8,000 tokens per minute, no major retries. All values are [E].

| | This run (recorded) | Proposed design | Proposed plan | Proposed total |
|---|---|---|---|---|
| Requests | 9 design, 8 plan | 20 to 27 | 15 to 22 | 35 to 49 |
| Tokens | 37,953 and 20,663, excluding failed calls | 110,000 to 150,000 | 80,000 to 120,000 | 190,000 to 270,000 |
| Time at 8,000 per minute | About 5 min and 5 min | 14 to 19 min | 10 to 15 min | 24 to 34 min |

**Trade-off to be aware of:** the full flow may use most or all of the free tier's 200,000 tokens per day. A design and its plan may need two days, or a smaller scope of checks. Resuming the next day must therefore work reliably. The first three fixes below are much cheaper.

### 10.5 Suggested order

| Step | Work | Addresses | Extra model use |
|---|---|---|---|
| 1 | Detect truncation, stop silent deletion, never replace a result with a smaller one, record what was dropped | RC-01, 02, 05, 19, 20 | Almost none |
| 2 | Epic outline first, with every requirement assigned | RC-01, 04, 10 | +1 to 2 calls per plan |
| 3 | Coverage gate and targeted repair. Mark plans incomplete when gaps remain | RC-03, 16 | +1 to 4 calls when needed |
| 4 | Growth, team size and scheduling fixes | RC-12, 13, 14 | Almost none |
| 5 | Preserve workflows in changes; send all requirement IDs | RC-09, 17 | Small |
| 6 | Structured endpoints and entities per domain; planning receives them | RC-06, 07, 08 | +5 to 8 calls per design |
| 7 | Section context and consistency checks | RC-11, 15 | Small |
| 8 | Support for long PRDs | RC-21 | +1 call per part |

Steps 1 to 3 come first because they address the largest loss and also reveal any remaining problems. Existing approved versions should stay as they are.

---

## 11. What needs live testing

These cannot be settled offline. Each would use Groq quota, so they need your approval.

| Question | Suggested test | Approx. tokens [E] |
|---|---|---|
| Does attempt 1 contain FR-006 to FR-010 epics? (RC-01, class B) | One epic call with full response logging, on a copy | 7,000 |
| Does an outline-first call assign all 36 requirements? | 2 to 3 runs | 10,000 to 15,000 |
| Does targeted repair converge within two rounds? | Start from this plan's 18 gaps, on a copy | 10,000 to 20,000 |
| How often are `basis` and `cardinality` invalid, and with what values? | Log the values during the tests above | None extra |
| How much output is hidden reasoning, at low and medium effort? | Record reasoning tokens for the same call | 14,000 |
| Do business rules in section prompts improve the text? | One section batch with and without | 11,000 |
| Is a semantic coverage check reliable? | Compare with the matrix in 4.3 | 6,000 to 12,000 |

---

## 12. Your hypotheses, checked

| Hypothesis | Verdict |
|---|---|
| API contracts incomplete for returns, refunds, search and webhooks | **Confirmed.** None exists in v2 |
| Entities and relationships incomplete | **Confirmed** |
| Partial shipments incomplete | **Confirmed.** No link to order lines |
| Seven-year storage ignores growth | **Confirmed.** 28.7 GB against about 72.0 GB |
| Weak distributed transaction and payment failure handling | **Confirmed.** Worse in v2 than in v1 |
| Inconsistent performance thresholds | **Confirmed.** Introduced by the v2 change |
| Requirements extracted correctly but weak downstream | **Confirmed**, with small extraction losses (team size, "of delivery") |
| 36 items, 18 linked | **Confirmed** as ID links. Real coverage differs, see 4.2 |
| FR-006 to FR-010 all unreferenced | **Confirmed** |
| Missing fulfilment, returns, refunds, search, loyalty and reconciliation work | **Confirmed** |
| Incomplete security, DR and operational readiness | **Confirmed.** No GDPR, recovery-test, cost-control or audit-table work |
| Duplicate stories, wrong parents | **Confirmed** |
| Team assumptions differ from the PRD | **Confirmed.** 8 instead of 12 |
| The app detected 18 gaps and still finished | **Confirmed.** By design of the warning |
| Context-window limits are the cause | **Not supported as stated.** Output truncation, selective context and missing checks are |

---

## Appendix: reproducibility

- Rebuilt calls used `designBrief`, `epicsUser`, `itemsUser`, `depsUser`, `writerUser`, `architectUser`, `plannerUser`, `estimateTokens` and `strictJsonSchema` from the current source.
- `src/agent/prompts.ts` and `src/agent/studio.ts` were changed on the day of this run to fix the Studio tool-label problem. The exact matches in 0.2 indicate the rebuilt initial and planning prompts equal those used.
- Offline replays covered the repair step, the scheduler and the growth formula. They used copies in memory.
- Provider limits come from Groq's public documentation, read through search results: [model page](https://console.groq.com/docs/model/openai/gpt-oss-120b), [rate limits](https://console.groq.com/docs/rate-limits), [changelog](https://console.groq.com/docs/changelog). Cached copies differ, so confirm them in the Groq console.
