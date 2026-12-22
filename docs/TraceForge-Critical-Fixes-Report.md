# TraceForge AI: Critical Engineering-Planning Fixes

Date: 2026-12-21. Basis: [TraceForge-Root-Cause-Analysis.md](TraceForge-Root-Cause-Analysis.md).

**Evidence labels.** *Mocked*: automated tests or rehearsals with a scripted offline model. *UI smoke*: the real app in a browser, with the mock model and a scratch database. *Unverified live*: needs GroqCloud. **No live inference was used in this work.**

## 1. Executive summary

- The critical defects are fixed in code: RC-01 to RC-05, plus the relevant parts of RC-06, RC-10, RC-13, RC-14, RC-16 and RC-19.
- Planning now starts with a compact epic outline. Every mandatory requirement gets an owning epic before any ticket is written. Coverage is then checked, and only missing work is planned, for at most two rounds.
- A plan that still has gaps is saved and marked **Needs review**. It cannot be approved without acknowledging the gaps, and it is never marked ready for Jira publishing.
- The known Orderly omission (FR-006 to FR-010) is detected in the stored plan and routed to repair (*mocked*, on a scratch copy).
- 224 of 224 tests pass, against a baseline of 197. Types and both builds are clean. No regression was found.
- Existing projects, designs and plans are unchanged: all 12 live database tables are identical to the backup.
- **Not proven:** how good or complete a plan from the live model is. Mocked tests cannot show that.

## 2. Backup

| | |
|---|---|
| Location | `/Users/Ayushi/Desktop/traceforge-ai-backups/20261221-221004` (outside the project) |
| Size | 25 MB, 188 files with checksums |
| Contents | `app/` source, `database/` SQLite copies and schema, `SHA256SUMS`, `RESTORE.md` (added later, not in the checksums) |
| Not included | API key, `.secrets`, `.env*`, `.git`, `node_modules`, logs, build output |
| Integrity | Checksums verified again after the work; SQLite `integrity_check` ok; every table matched the live database |
| Usability | A restored copy ran the full baseline: 197 tests, types and builds |

## 3. Restoration

Exact commands are in `RESTORE.md` in the backup folder. In short:

1. Stop the server and verify `SHA256SUMS`.
2. Copy back the 14 changed files listed in section 6 and delete the 5 added ones. Avoid restoring the whole folder if Forge/Jira work has happened since.
3. The database normally needs no restore, because there was no migration. To restore it, replace `.data/traceforge.sqlite` with `database/data-traceforge.sqlite` and remove stale `-wal` and `-shm` files.
4. Run `npm test`, then `npm run dev`.

## 4. Root causes addressed

| ID | Fix |
|---|---|
| RC-01 | Cut-off replies are detected from the finish reason, the provider's rejection message and broken JSON. Complete entries are kept; the last one is not trusted; the rest is requested. |
| RC-02 | Planning no longer uses the "30% shorter" retry. Follow-ups ask only for missing entries and never replace accepted ones. |
| RC-03 | Uncovered must-haves trigger repair. If any remain, the plan is marked Needs review instead of finishing quietly. |
| RC-04 | Each work-item request shows its requirements in full and lists the others with their owners. Unowned requirements are assigned first. |
| RC-05 | Invalid labels are corrected and recorded. An unusable item is retried once, then recorded with its reason and requirements and sent to repair. |
| RC-06 (part) | Work-item requests now include responsibilities, interfaces, failure behaviour, workflows, entities and connections, as far as they fit. |
| RC-10 (part) | Near-identical items are merged with their criteria kept. Items are moved only when exactly one other epic owns what they cite. |
| RC-13 (planning part) | An unambiguous team size in the PRD is used. For Orderly this gives 12 instead of 8. The split across roles is still an assumption. |
| RC-14 | Dependent work can start in the sprint its blocker finishes in. Capacity per person is respected. |
| RC-16 | An ID mention is not coverage. A requirement needs implementing work and verifiable criteria; performance and recovery targets also need a matching test. |
| RC-19 (planning part) | Each run records requests, tokens, finish reasons, truncation, retries, repairs and unresolved items. It stores no prompts or document text. |

One further fix: the planner's prompt used an Azure-specific example title. It is now neutral.

## 5. Root causes deferred

- RC-07, RC-08, RC-09, RC-11, RC-15, RC-17, RC-20: system design generation and changes.
- RC-12: growth in the capacity model.
- RC-18: the shared 7,600-token request budget.
- RC-21: PRDs above about 9,900 characters.
- RC-02 and RC-05 outside planning: the shared helper keeps its old behaviour for the Design Studio.
- RC-19 outside planning.

These still limit plans. Planning cannot add detail that the approved design does not contain.

## 6. Files

**Added:** `src/agent/plan/coverage.ts`, `normalize.ts`, `planCall.ts`, `team.ts`; `tests/plan-coverage.test.ts`.

**Changed (14):**

| File | Change |
|---|---|
| `src/agent/plan/generate.ts` | New workflow and repair |
| `src/agent/plan/prompts.ts` | Outline, work item, review and repair prompts |
| `src/agent/plan/service.ts` | Repair action, approval gate, gap reporting |
| `src/agent/plan/compute.ts` | Coverage in validation, scheduling |
| `src/agent/plan/types.ts` | Additive types |
| `src/agent/plan/agent.ts` | Label correction for chat edits |
| `src/agent/llmjson.ts` *(shared)* | Optional `prepare` step; default unchanged |
| `src/agent/repo.ts` *(shared)* | Two optional job fields |
| `server/groq.ts` *(shared)* | Adds a "truncated" marker to one error |
| `server/main.ts` | Repair route, acknowledgement flag, diagnostics log |
| `static/ui/src/local/client.ts`, `static/ui/src/local/plan/PlanStudio.tsx` | Gap banner, chip, approval dialog |
| `tests/agent/planMock.ts`, `tests/engineering-plan.test.ts` | Mock follows the new steps; one assertion changed (section 11) |

`manifest.yml`, `src/app`, `src/core` and `package.json` are byte-identical to the backup. No dependency was added.

## 7. Workflow

**Before:** one large epic request → items per epic → dependencies → late warnings → plan shown as finished.

**Now:**

1. **Scope.** Active requirements only; superseded and out-of-scope ones are excluded.
2. **Epic outline.** Unowned requirements are sent back in batches, up to twice. After that the application assigns an owner and says so in the planning notes.
3. **Initiative and milestones.**
4. **Work items.** At most six requirements per request.
5. **Clean-up.** Placement and duplicates.
6. **Coverage.** Rules first, then an AI review that can lower a result but not raise it.
7. **Repair.** At most two rounds, missing scope only. Existing items keep their references and text; items may gain criteria or subtasks.
8. **Dependencies, estimates, schedule, validation.**

Every finished request is saved. A rate limit or restart resumes without repeating it.

For an existing plan, **Plan missing work** runs steps 6 to 8 and saves the result as a new version. The old version is not modified.

## 8. Token use

| Orderly | Requests | Tokens |
|---|---|---|
| Previous estimate for a full plan | 11–17 | 66K–122K |
| New estimate for a full plan | 14–30 | 73K–189K |
| Rehearsal, no repair needed (*mocked*) | 18 | not measurable with a mock |
| Rehearsal, repair of the stored v1 (*mocked*) | 11 | roughly 45K–60K, estimated from prompt sizes |

- The upper figure is close to the free daily limit of 200K tokens. A run that hits it stops and can be resumed the next day.
- Savings: accepted output is never regenerated, and prompts carry only the relevant part of the design.
- Extra cost: ownership, coverage review and repair. The review of unchanged work is not repeated.
- In the rehearsal every request fitted the per-request budget.

## 9. Baseline (before)

197 of 197 tests in 12 files; server and UI types clean; both builds succeeded. No existing failures.

## 10. Results (after)

224 of 224 tests in 13 files; server and UI types clean; both builds succeeded. The builds ran in a scratch copy, so the project's build output was not replaced.

## 11. Regression comparison

- All 197 earlier tests still pass. **One assertion was deliberately changed:** test 20 required dependent work to start in a *later* sprint. It now allows the *same* sprint, which is the RC-14 fix.
- The offline mock was rewritten to follow the new steps, so earlier planning tests now exercise the new workflow.
- Sprint counts will differ from before. In the rehearsal the stored plan went from 9 to 4 sprints while work doubled (98 to 198 points, mock-written items). Existing plans keep their stored schedule; a new version is scheduled the new way.

Issues found and fixed during the work: a rule that wrongly reported a data epic as empty, and repair requests that left too little room for the reply.

## 12. Preserved functionality

| Area | Evidence |
|---|---|
| PRD parsing, requirements, design, Studio chat, question/change routing, versions, approval | Existing automated tests |
| Diagrams and PDF export | Existing automated tests; not opened again in the browser |
| Jira publisher | Existing automated tests; files unchanged |
| Visual and Raw views, version history, light and dark theme, plan questions, plan approval | UI smoke and automated tests |
| Old plans stay readable and unchanged | Automated test, UI smoke, rehearsal on a copy of the real database |
| Live data | All 12 tables identical to the backup |

The server on port 5178 was not restarted, so it still runs the old server code.

## 13. New acceptance tests

All are *mocked*. 27 tests were added in `tests/plan-coverage.test.ts`.

| Scenarios from the request | Result |
|---|---|
| 1–4 truncation, incomplete lists, retry capacity, invalid fields | Pass |
| 5–8 ownership, targeted repair, items and IDs preserved | Pass |
| 9–11 initiative-only, test-only, duplicates | Pass |
| 12–13 invalid parents, circular dependencies | Pass |
| 14–16 rate limits, repair limit, no silent success | Pass |
| 17–18, 22, 28 designs, old plans, restart | Pass |
| 19, 25 Raw view, JSON schema and keys | Pass |
| 20, 21, 26 questions, change requests, PDF, diagrams | Pass (existing suites) |
| 23–24 clinical PRD fixture, out-of-scope items | Pass |
| 27 other callers of the shared helper | Pass |

Orderly regression: with FR-006 to FR-010 left out of the replies, repair requests exactly those and none of FR-001 to FR-003. On a copy of the real plan v1 the rules report 19 open must-haves, including all five.

## 14. Remaining risks and limits

- **Coverage is not a guarantee.** Rules see structure and wording. The AI review can be wrong in either direction.
- The rules use English wording. Other languages or unusual titles may be misjudged.
- A strict reviewer may leave a plan in Needs review after two rounds. You can continue, add work through chat, or approve with the gaps acknowledged.
- Runs use more requests, and a full run plus a repair may not fit in one day's free allowance.
- Team size is read from a few clear phrasings only; conflicting statements are ignored.
- Items are not split between people unless they have subtasks for that role.
- Plan generations that were interrupted before this change restart from the beginning.

## 15. Needs live verification

1. Whether the model follows the outline, review and repair formats, and how often replies are cut off.
2. Whether the outline covers the whole scope without follow-up.
3. Usefulness and accuracy of the coverage review.
4. Specificity of repaired items.
5. Actual tokens, waiting time and resume after a real rate limit.

## 16. Notes for Forge and Jira work

- The plan JSON keeps its schema version, keys and hierarchy. `traceability.coverage` is a new optional field; ignore it if absent.
- Publish only plans with status `ready-for-jira-publishing`. A plan approved with open gaps has status `approved`.
- References and UUIDs stay stable through repair. Merged duplicates appear in `history.retired` with their replacement.
- Items of one dependency chain may now share a sprint. Use `dependencies` for order, not sprint numbers.
- New route: `POST /api/projects/:id/plan/repair`. The approve route accepts an optional `acknowledgeGaps`.

## 17. Controlled live test

1. Restart the local server so it loads the new code.
2. Start with a day's unused allowance. Check that the app shows the AI as available.
3. Open Orderly, Engineering plan. The banner should list 19 open must-haves for plan v1.
4. Choose **Plan missing work** (about 11 requests). Do not start anything else meanwhile.
5. When it finishes, check that:
   - v2 exists and v1 still opens unchanged;
   - FR-006 to FR-010 each have a story or task that builds the behaviour, not only a test;
   - existing references and titles are the same in both versions.
6. Read five added items critically: is the work specific, and is the estimate believable?
7. Look at `plan.diagnostics` in `.data/logs/server.log` for truncations, retries and actual tokens.
8. On another day, generate a full plan for a different PRD and repeat the checks. Cancel once in the middle and resume it.
9. If anything looks wrong, stop. v1 is unaffected, and section 3 restores the old code.
