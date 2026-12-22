# TraceForge coverage benchmark — results

Generated 2026-12-17T09:23:56.041Z · engine: deterministic (no LLM). Re-run with `npm run bench`.

> Honest scope: two sample PRDs written for this project, and expert checklists written by the same team. These figures show the auditor behaves as designed on these inputs; they are **not** evidence of universal completeness.

## Relay — Nationwide Real-Time Chat Platform

43 requirements → 166 obligations (166 applicable) → 214 work items. Coverage: first pass 91% → after refinement 100%.

**A. Inventory recall vs expert checklist:** 71/76 = **93.4%**. 67.5% of generated obligations match a checklist concept (the rest are PRD-specific requirement obligations or concepts the checklist does not list).

Not in the inventory: Feature flags for risky functionality; API versioning and deprecation policy; Accessibility testing (WCAG); Mobile app release pipeline (store submission); Backward-compatible client protocol versioning.

**B. Ablation — gap detection by the auditor**

| Experiment | Items removed | Truly uncovered | Flagged | Recall | Precision | Strict precision | Coverage after |
|---|---|---|---|---|---|---|---|
| remove monitoring & observability | 12 | 13 | 12 | 92.3% | 100% | 100% | 92.8% |
| remove security & compliance | 14 | 13 | 11 | 84.6% | 100% | 100% | 93.4% |
| remove reliability & DR | 9 | 11 | 7 | 63.6% | 100% | 100% | 95.8% |
| remove incident & operations | 8 | 9 | 9 | 100% | 100% | 100% | 94.6% |
| remove random 15% of tasks/stories (seed 1) | 26 | 22 | 20 | 90.9% | 100% | 100% | 88% |
| remove random 15% of tasks/stories (seed 2) | 37 | 33 | 25 | 75.8% | 100% | 100% | 84.9% |
| remove random 15% of tasks/stories (seed 3) | 21 | 21 | 17 | 81% | 100% | 100% | 89.8% |
| remove random 15% of tasks/stories (seed 4) | 29 | 26 | 24 | 92.3% | 100% | 100% | 85.5% |
| remove random 15% of tasks/stories (seed 5) | 20 | 15 | 14 | 93.3% | 100% | 100% | 91.6% |

<details><summary>18 undetected cases — the auditor accepted another remaining item as evidence (judge for yourself whether each substitute is legitimate)</summary>

- Replication lag alert below 50% of RPO ← “Cross-region replication to Central US with lag monitoring”
- Security testing: DAST and penetration test before launch ← “Automated security tests in pipeline”
- Personal data classified and masked in logs and non-production ← “Structured logging with correlation IDs and PII redaction”
- Timeouts and bounded retries on all outbound calls ← “Integrate Apple Push Notification service with timeouts, retries and circuit breaker”
- Circuit breakers on external dependencies ← “Integrate Apple Push Notification service with timeouts, retries and circuit breaker”
- Zone redundancy for compute and data tiers verified ← “Provision Azure Cosmos DB (NoSQL API) with high availability and continuous backup”
- Graceful degradation when dependencies fail ← “Integrate Apple Push Notification service with timeouts, retries and circuit breaker”
- Provision the Central US standby region with replicated data services ← “Cross-region replication to Central US with lag monitoring”
- Conversations & Membership module: unit and integration tests ← “Conversations & Membership: automated test suite”
- Messaging module: unit and integration tests ← “Messaging: automated test suite”
- Trust & Safety Moderation module: unit and integration tests ← “Trust & Safety Moderation: automated test suite”
- Retention & Purge Job: unit and integration tests ← “Retention & Purge Job: automated test suite”
- End-to-end tests of critical journeys in staging ← “End-to-end tests of critical journeys”
- Automated security tests in the pipeline ← “Automated security tests in pipeline”
- Retention and purge (730 days) with deletion audit ← “Provision Azure Blob Storage buckets with lifecycle and immutability”
- Business metrics emitted and dashboarded ← “Service and business dashboards in Grafana”
- Media & Attachments module: unit and integration tests ← “Media & Attachments: automated test suite”
- Local setup instructions validated by a new engineer ← “Developer environment: one-command local start”

</details>

Recall counts an obligation as truly uncovered when every item that evidenced it before removal is gone; a miss means the auditor found substitute evidence in another remaining item. Precision counts a flag as correct when at least one of the obligation's evidencing items was removed; strict precision only when all were.

**C. Mutation (acceptance criteria weakened to "Done"):** 48/56 detected = **85.7%**.

**D. Robustness (titles replaced with "Work package N", criteria unchanged):** 0 false gaps out of 166 covered obligations; coverage 100%.

## Orderly — E-commerce Order Management System

42 requirements → 175 obligations (173 applicable) → 224 work items. Coverage: first pass 91.3% → after refinement 100%.

**A. Inventory recall vs expert checklist:** 75/78 = **96.2%**. 68.6% of generated obligations match a checklist concept (the rest are PRD-specific requirement obligations or concepts the checklist does not list).

Not in the inventory: Feature flags for risky functionality; API versioning and deprecation policy; Accessibility testing (WCAG).

**B. Ablation — gap detection by the auditor**

| Experiment | Items removed | Truly uncovered | Flagged | Recall | Precision | Strict precision | Coverage after |
|---|---|---|---|---|---|---|---|
| remove monitoring & observability | 12 | 13 | 12 | 92.3% | 100% | 100% | 93.1% |
| remove security & compliance | 14 | 13 | 11 | 84.6% | 100% | 100% | 93.6% |
| remove reliability & DR | 9 | 11 | 7 | 63.6% | 100% | 100% | 96% |
| remove incident & operations | 9 | 10 | 10 | 100% | 100% | 100% | 94.2% |
| remove random 15% of tasks/stories (seed 1) | 29 | 22 | 19 | 86.4% | 100% | 100% | 89% |
| remove random 15% of tasks/stories (seed 2) | 28 | 23 | 20 | 87% | 100% | 100% | 88.4% |
| remove random 15% of tasks/stories (seed 3) | 27 | 24 | 20 | 83.3% | 100% | 100% | 88.4% |
| remove random 15% of tasks/stories (seed 4) | 23 | 24 | 22 | 91.7% | 100% | 100% | 87.3% |
| remove random 15% of tasks/stories (seed 5) | 20 | 21 | 18 | 85.7% | 100% | 100% | 89.6% |

<details><summary>16 undetected cases — the auditor accepted another remaining item as evidence (judge for yourself whether each substitute is legitimate)</summary>

- Replication lag alert below 50% of RPO ← “Cross-region replication to us-west-2 with lag monitoring”
- Security testing: DAST and penetration test before launch ← “Automated security tests in pipeline”
- Personal data classified and masked in logs and non-production ← “Structured logging with correlation IDs and PII redaction”
- Timeouts and bounded retries on all outbound calls ← “Integrate Stripe with timeouts, retries and circuit breaker”
- Circuit breakers on external dependencies ← “Integrate Stripe with timeouts, retries and circuit breaker”
- Zone redundancy for compute and data tiers verified ← “Provision Amazon Aurora PostgreSQL with high availability and continuous backup”
- Graceful degradation when dependencies fail ← “Integrate Stripe with timeouts, retries and circuit breaker”
- Returns & Refunds module: unit and integration tests ← “Returns & Refunds: automated test suite”
- Cross-region replication to us-west-2 with lag monitoring ← “Replication lag alerting”
- Checkout module: unit and integration tests ← “Checkout: automated test suite”
- Business metrics emitted and dashboarded ← “Service and business dashboards in Grafana”
- Retention & Purge Job: unit and integration tests ← “Retention & Purge Job: automated test suite”
- Contract tests for APIs and events ← “Integrate Stripe with timeouts, retries and circuit breaker”
- End-to-end tests of critical journeys in staging ← “End-to-end tests of critical journeys”
- Automated security tests in the pipeline ← “Automated security tests in pipeline”
- Order Lifecycle module: unit and integration tests ← “Order Lifecycle: automated test suite”

</details>

Recall counts an obligation as truly uncovered when every item that evidenced it before removal is gone; a miss means the auditor found substitute evidence in another remaining item. Precision counts a flag as correct when at least one of the obligation's evidencing items was removed; strict precision only when all were.

**C. Mutation (acceptance criteria weakened to "Done"):** 47/58 detected = **81%**.

**D. Robustness (titles replaced with "Work package N", criteria unchanged):** 0 false gaps out of 173 covered obligations; coverage 100%.
