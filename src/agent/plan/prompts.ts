import type { Component, DesignState, Requirement } from '../schemas';
import { findDiscrepancies } from '../studio';
import { SECURITY_RULES, trunc } from '../prompts';
import { requirementScope, shared, terms } from './coverage';
import { DOMAINS, PRIORITIES, TRACE_BASIS, type EpicOutline, type PlanningAssumptions, type WorkItem } from './types';

/**
 * Prompts for the Engineering Planning Agent. The user-facing assistant is still "AI Architect"; during planning it
 * reasons as an engineering delivery lead, principal software engineer, DevOps engineer and production engineer.
 * Context is compact and selective: the approved design is summarised once per request, never the whole document.
 */

export const PLANNER_SYSTEM = `You are the AI Architect acting as the Engineering Delivery Lead for this project: an experienced engineering delivery lead, principal software engineer, DevOps engineer and production engineer. You turn an APPROVED system design into a realistic, production-oriented engineering plan of Jira-ready work.

${SECURITY_RULES}

Source of truth: the approved design summary below (requirements, constraints, components, decisions). Conversation suggestions that were never applied are NOT requirements. Respect the approved technology choices and organizational constraints; never introduce a redundant tool where an approved one exists. Where tooling is unspecified, make a reasonable engineering assumption and state it.

Think through what must be built, provisioned, integrated, tested, deployed, monitored, documented and maintained; what can run in parallel; and what is required before production release. Plan only work this project needs — never pad the backlog, never fabricate bugs (nothing is implemented yet), never invent requirement, decision or component IDs: cite only IDs that appear in the context, or set basis "engineering-practice".

Writing rules (critical): concise, actionable, scoped to the item. No background essays, no restating the PRD, no definitions of well-known technologies, no copying the parent's description.
- Titles: short and action-oriented ("Provision the primary database with automated backups", "Make webhook processing idempotent"). Never vague ("Work on database", "Improve security", "Do testing").
- Epic description 40–80 words; story/task description 25–70 words; subtask description 10–40 words.
- expectedOutcome: one sentence describing an observable, verifiable result.
- acceptanceCriteria: 2–5 concrete, independently verifiable conditions.
Estimates assume experienced engineers using AI-assisted tools and include implementation, tests, review, documentation and deployment verification. Story points (1, 2, 3, 5, 8, 13) express relative complexity; hours are an independent range (not a fixed conversion from points) with a one-sentence rationale and a confidence. Be realistic, not aggressive.`;

export function assumptionsText(a: PlanningAssumptions): string {
  return `TEAM AND PLANNING ASSUMPTIONS: ${a.team.map((t) => `${t.count} × ${t.role}`).join(', ')}; ${a.sprintWeeks}-week sprints; ${a.experience}`;
}

/** Compact, authoritative summary of the approved design. Requirements are trimmed to fit `maxChars` (must-haves first). */
export function designBrief(design: DesignState, version: number, opts: { maxChars?: number; requirementFilter?: (id: string) => boolean } = {}): string {
  const a = design.architecture;
  const max = opts.maxChars ?? 10_500;
  const head = [
    `APPROVED SYSTEM DESIGN v${version}: ${design.analysis.productName} — ${design.analysis.productType}`,
    `SUMMARY: ${trunc(design.analysis.summary, 320)}`,
    design.analysis.objectives.length ? `OBJECTIVES:\n${design.analysis.objectives.map((o) => `${o.id}: ${trunc(o.text, 120)}`).join('\n')}` : '',
    design.constraints.length ? `ORGANIZATIONAL CONSTRAINTS (authoritative):\n${design.constraints.map((c) => `${c.id} [${c.category}] ${trunc(c.value, 110)}`).join('\n')}` : 'ORGANIZATIONAL CONSTRAINTS: none stated (tooling such as CI/CD, IaC, source control, monitoring and incident tools is unspecified unless an ADR or component names it).',
    `PLATFORM: ${a.platform.provider} (${a.platform.regions.join(', ') || 'regions n/a'}; ${trunc(a.platform.regionStrategy, 100)}). Style: ${a.style}. Environments: ${a.deployment.environments.join(', ') || 'n/a'}.`,
    `COMPONENTS (id | name | kind | technology @ hosting):\n${a.components.map((c) => `${c.id} | ${trunc(c.name, 40)} | ${c.kind} | ${trunc(c.technology, 50)} @ ${trunc(c.hosting, 36)}`).join('\n')}`,
    `DECISIONS:\n${design.decisions.map((d) => `${d.id} ${trunc(d.title, 60)} → ${trunc(d.chosen, 70)}`).join('\n')}`,
    design.capacity.length ? `CAPACITY (computed): ${design.capacity.filter((c) => c.value !== null).slice(0, 8).map((c) => `${c.label} ≈ ${Math.round((c.value ?? 0) * 100) / 100} ${c.unit}`).join('; ')}` : '',
  ].filter(Boolean).join('\n\n');
  const disc = findDiscrepancies(design);
  const tail = disc.length ? `\n\nDISCREPANCIES (flag, do not resolve): ${disc.join(' | ')}` : '';
  const reqs = design.requirements
    .filter((r) => !r.supersededBy && (!opts.requirementFilter || opts.requirementFilter(r.id)))
    .sort((x, y) => ['must', 'should', 'could'].indexOf(x.priority) - ['must', 'should', 'could'].indexOf(y.priority));
  const lines: string[] = [];
  let budget = max - head.length - tail.length - 120;
  let omitted = 0;
  for (const r of reqs) {
    const l = `${r.id} (${r.priority}) ${trunc(r.statement, 120)}`;
    if (budget - l.length < 0) { omitted++; continue; }
    budget -= l.length + 1;
    lines.push(l);
  }
  return `${head}\n\nREQUIREMENTS:\n${lines.join('\n')}${omitted ? `\n(${omitted} lower-priority requirement(s) omitted for length.)` : ''}${tail}`;
}

const nonEmpty = (xs: (string | false | null | undefined)[]) => xs.filter(Boolean).join('\n\n');
const exclusions = (design: DesignState) => [...design.analysis.nonGoals.map((g) => g.text), ...design.requirements.filter((r) => requirementScope(r) === 'excluded').map((r) => `${r.id} ${r.statement}`)];
const excludedText = (design: DesignState) => { const x = exclusions(design); return x.length ? `EXPLICITLY OUT OF SCOPE (plan no work for these): ${x.slice(0, 12).map((s) => trunc(s, 90)).join(' | ')}` : ''; };
const reqLine = (r: Requirement, max: number) => `${r.id} (${r.priority}) ${trunc(r.statement, max)}`;

/** Applicability checklist: what delivering and operating a system can require. Never a list of epics to create. */
const LIFECYCLE = `Lifecycle checklist (apply only what this project needs): product functionality and business rules; APIs and contracts; client and channel integration in scope; database schema and migrations; external integrations (outbound calls and inbound webhooks); events and background jobs; idempotency, consistency and failure recovery; cloud environments, networking, compute, data stores and messaging as code; repositories, CI/CD, secrets, deployment validation and rollback; logs, metrics, traces, dashboards, SLOs, alerting, incident and on-call integration, dead-letter and manual handling, runbooks, production readiness; authentication, authorization, data protection, audit, retention and deletion; backup, restore and disaster recovery, capacity and cost monitoring; integration, contract, end-to-end, load, concurrency, security and recovery testing; API, deployment and operations documentation.`;

// ── Step 1: the complete scope as a compact outline ──

export const OUTLINE_TASK = `TASK: List EVERY engineering epic this project needs, as a compact outline. Do not write tickets, acceptance criteria or long descriptions.
- One epic per coherent capability. Product functionality is split by business capability and named after it (not "Software engineering"); technical domains get an epic only where real work exists, and thin domains are merged. The number of epics follows from the scope.
- requirementIds: the requirements this epic must implement or verify. EVERY requirement listed above must appear in at least one epic; cross-cutting ones may appear in several. Cite a requirement only where the epic really delivers it.
- A business rule belongs to the epic that enforces it, an external system to the epic that integrates it, a measurable target to the epic that builds it and to the one that tests it.
- objective: one sentence, at most 25 words, stating what is delivered.
- componentIds / decisionIds: the approved components it builds or changes and the decisions it follows. dependsOn: epic keys that must come first.
- domain: ${DOMAINS.join(', ')}. key = E1, E2…
${LIFECYCLE}`;

export function outlineUser(design: DesignState, version: number, a: PlanningAssumptions, maxChars = 11_000): string {
  const arch = design.architecture;
  const flows = arch.workflows.length ? `WORKFLOWS: ${arch.workflows.map((w) => `${trunc(w.name, 50)}${w.requirementIds.length ? ` [${w.requirementIds.join(', ')}]` : ''}`).join('; ')}` : '';
  const data = arch.entities.length ? `DATA ENTITIES: ${arch.entities.map((e) => e.name).join(', ')}` : '';
  const extra = nonEmpty([trunc(flows, 900), trunc(data, 400), excludedText(design)]);
  const brief = designBrief(design, version, { maxChars: maxChars - extra.length, requirementFilter: activeFilter(design) });
  return nonEmpty([brief, extra, assumptionsText(a), OUTLINE_TASK]);
}
const activeFilter = (design: DesignState) => { const ok = new Set(design.requirements.filter((r) => requirementScope(r) === 'active').map((r) => r.id)); return (id: string) => ok.has(id); };

const outlineLines = (epics: EpicOutline[], cites = true) => epics.map((e) => `${e.key}: ${trunc(e.title, 80)} [${e.domain}] ${trunc(e.objective, 110)}${cites && e.requirementIds.length ? ` (${e.requirementIds.join(', ')})` : ''}`).join('\n');

export function extendUser(design: DesignState, version: number, epics: EpicOutline[], missing: Requirement[]): string {
  const ids = new Set(missing.map((r) => r.id));
  const comps = design.architecture.components.filter((c) => c.requirementIds.some((x) => ids.has(x)));
  const flows = design.architecture.workflows.filter((w) => w.requirementIds.some((x) => ids.has(x)));
  return nonEmpty([
    `APPROVED SYSTEM DESIGN v${version}: ${design.analysis.productName} — ${design.analysis.productType}. ${trunc(design.analysis.summary, 240)}`,
    `CURRENT EPICS (keep all of them unchanged):\n${outlineLines(epics, false)}`,
    `REQUIREMENTS WITHOUT AN OWNER:\n${missing.map((r) => reqLine(r, 260)).join('\n')}`,
    comps.length ? `RELATED COMPONENTS (id | name | kind | technology @ hosting):\n${comps.map((c) => compLine(c)).join('\n')}` : '',
    flows.length ? `RELATED WORKFLOWS: ${flows.map((w) => `${w.name} [${w.requirementIds.join(', ')}]`).join('; ')}` : '',
    excludedText(design),
    `TASK: Give every requirement listed above an owner. For each one, return an assignment with the key(s) of the epic(s) that genuinely should implement or verify it. If no current epic fits, add a new epic to newEpics (key N1, N2…, same compact format) that cites it. Do not force a requirement into an unrelated epic.`,
  ]);
}

export function charterUser(design: DesignState, version: number, epics: EpicOutline[]): string {
  return nonEmpty([
    `APPROVED SYSTEM DESIGN v${version}: ${design.analysis.productName} — ${design.analysis.productType}. ${trunc(design.analysis.summary, 500)}`,
    design.analysis.objectives.length ? `OBJECTIVES:\n${design.analysis.objectives.map((o) => `${o.id}: ${trunc(o.text, 160)}`).join('\n')}` : '',
    design.constraints.length ? `ORGANIZATIONAL CONSTRAINTS (authoritative):\n${design.constraints.map((c) => `${c.id} [${c.category}] ${trunc(c.value, 110)}`).join('\n')}` : 'ORGANIZATIONAL CONSTRAINTS: none stated.',
    excludedText(design),
    `EPICS:\n${epics.map((e) => `${e.key}: ${trunc(e.title, 80)} — ${trunc(e.objective, 110)}`).join('\n')}`,
    `TASK: Write the initiative and milestones for this plan.
- initiative: title (product objective), description (50–100 words), businessObjective (one sentence), scope (3–6 items), outcomes (3–5 measurable outcomes).
- milestones: 3–5 meaningful delivery milestones, each with a one-sentence description and the epic keys that must be complete.
- toolingAssumptions: explicit assumptions where the design leaves tooling unspecified, or [].
- planningNotes: up to 4 short delivery risks.`,
  ]);
}

// ── Step 2: work items for one epic, with the part of the design it needs ──

const compLine = (c: Component) => `${c.id} | ${trunc(c.name, 40)} | ${c.kind} | ${trunc(c.technology, 50)} @ ${trunc(c.hosting, 36)}`;

/**
 * Focused context for a set of requirements: their full statements, the obligations and design elements that touch
 * the same components, and a one-line index of everything owned elsewhere. Requirements in scope are never cut;
 * supporting detail is added in order of relevance while it fits.
 */
export function scopeBrief(design: DesignState, version: number, o: { requirementIds: string[]; componentIds: string[]; decisionIds: string[]; owners?: Map<string, string[]>; maxChars?: number }): string {
  const a = design.architecture;
  const active = design.requirements.filter((r) => requirementScope(r) === 'active');
  const own = new Set(o.requirementIds);
  const primary = active.filter((r) => own.has(r.id));
  const compIds = new Set([...o.componentIds, ...a.components.filter((c) => c.requirementIds.some((x) => own.has(x))).map((c) => c.id)]);
  const comps = a.components.filter((c) => compIds.has(c.id));
  const flows = a.workflows.filter((w) => w.requirementIds.some((x) => own.has(x)) || w.steps.filter((s) => compIds.has(s.from) && compIds.has(s.to)).length > 1);
  const near = new Set([...comps.flatMap((c) => c.requirementIds), ...flows.flatMap((w) => w.requirementIds)]);
  const related = active.filter((r) => !own.has(r.id) && r.kind !== 'functional' && near.has(r.id));
  const others = active.filter((r) => !own.has(r.id) && !related.includes(r));
  const want = terms([...primary.map((r) => r.statement), ...comps.flatMap((c) => c.dataOwned)].join(' '));
  const entities = a.entities.filter((e) => compIds.has(e.storeId) || shared(terms(e.name.replace(/([a-z])([A-Z])/g, '$1 $2')), want) > 0);
  const decs = design.decisions.filter((d) => o.decisionIds.includes(d.id) || d.componentIds.some((c) => compIds.has(c)) || d.requirementIds.some((x) => own.has(x)));
  const links = a.relationships.filter((r) => compIds.has(r.from) || compIds.has(r.to));
  const name = new Map(a.components.map((c) => [c.id, c.name]));
  const fixed = nonEmpty([
    `APPROVED SYSTEM DESIGN v${version}: ${design.analysis.productName} — ${design.analysis.productType}`,
    `PLATFORM: ${a.platform.provider} (${a.platform.regions.join(', ') || 'regions n/a'}). Style: ${trunc(a.style, 80)}. Environments: ${a.deployment.environments.join(', ') || 'n/a'}.`,
    design.constraints.length ? `ORGANIZATIONAL CONSTRAINTS (authoritative):\n${design.constraints.map((c) => `${c.id} [${c.category}] ${trunc(c.value, 90)}`).join('\n')}` : '',
    `REQUIREMENTS THIS WORK MUST DELIVER:\n${primary.map((r) => reqLine(r, 400)).join('\n') || '(none cited: engineering practice)'}`,
  ]);
  const optional = [
    related.length ? `OBLIGATIONS ON THE SAME COMPONENTS (respect them; cite one only where an item delivers it):\n${related.map((r) => reqLine(r, 150)).join('\n')}` : '',
    comps.length ? `COMPONENTS (id | name | kind | technology @ hosting):\n${comps.map((c) => `${compLine(c)}${[c.responsibilities.length ? `\n  does: ${trunc(c.responsibilities.join('; '), 170)}` : '', c.interfaces.length ? `\n  interfaces: ${trunc(c.interfaces.join('; '), 100)}` : '', c.failureBehavior ? `\n  on failure: ${trunc(c.failureBehavior, 100)}` : ''].join('')}`).join('\n')}` : '',
    excludedText(design),
    decs.length ? `DECISIONS:\n${decs.map((d) => `${d.id} ${trunc(d.title, 60)} → ${trunc(d.chosen, 80)}`).join('\n')}` : '',
    flows.length ? `WORKFLOWS:\n${flows.map((w) => `${trunc(w.name, 50)}: ${w.steps.map((s) => trunc(s.action, 60)).join(' → ')}`).map((s) => trunc(s, 460)).join('\n')}` : '',
    entities.length ? `DATA ENTITIES: ${entities.map((e) => `${e.name}(${trunc(e.fields.map((f) => f.name).join(', '), 110)})`).join('; ')}` : '',
    links.length ? `CONNECTIONS: ${links.slice(0, 14).map((l) => `${name.get(l.from) ?? l.from} → ${name.get(l.to) ?? l.to}: ${trunc(l.label, 40)} (${l.mode})`).join('; ')}` : '',
    others.length ? `REQUIREMENTS OWNED BY OTHER EPICS (for awareness only):\n${others.map((r) => `${r.id} ${trunc(r.statement, 56)}${o.owners?.get(r.id)?.length ? ` → ${o.owners.get(r.id)!.join(', ')}` : ''}`).join('\n')}` : '',
  ].filter(Boolean);
  const max = o.maxChars ?? 8_600;
  let out = fixed;
  const left: string[] = [];
  for (const s of optional) {
    if (out.length + s.length + 2 <= max) out += `\n\n${s}`;
    else left.push(s.split(/[:\n]/)[0].toLowerCase());
  }
  return left.length ? `${out}\n\n(Not shown for length: ${left.map((s) => trunc(s, 50)).join('; ')}.)` : out;
}

export const ITEMS_TASK = `TASK: Write the work items of ONE epic (named above).
- Every requirement under "REQUIREMENTS THIS WORK MUST DELIVER" needs at least one item that actually implements it and cites it in requirementIds, with an acceptance criterion that would fail if the requirement were not met. A measurable target (latency, throughput, recovery time) also needs an item or criterion that tests it. Testing alone is not implementation.
- Cite a requirement only on items that deliver it. Stay inside this epic: no work owned by other epics and nothing already planned.
- Stories: independently valuable business or user-facing capability. Tasks: technical work (infrastructure, configuration, integration, testing, documentation, operational preparation).
- As many items as the scope needs, usually 3–7. Subtasks (0–4 per item) only where they are distinct, actionable steps; their hours are the detailed estimate of their parent.
- role: one of the team roles listed. storyPoints: 1, 2, 3, 5, 8 or 13. hoursLow/hoursHigh: realistic range for the whole item including its subtasks.
- basis: ${TRACE_BASIS.join(', ')}. priority: ${PRIORITIES.join(', ')}.
- blockedBy: keys of items IN THIS EPIC that must finish first. externalWaitDays/Reason: only for genuine external lead time, otherwise null.
- key = T1, T2… within the epic.
- epic: description (30–70 words), expectedOutcome (one sentence), 2–4 acceptanceCriteria and priority for the epic itself.`;

export function epicItemsUser(brief: string, a: PlanningAssumptions, epic: EpicOutline, o: { epics: EpicOutline[]; planned: string; tooling: string[]; part?: string }): string {
  const cites = [...epic.requirementIds, ...epic.decisionIds, ...epic.componentIds];
  return nonEmpty([
    brief,
    `${assumptionsText(a)}. Team roles: ${a.team.map((t) => t.role).join(', ')}.`,
    o.tooling.length ? `TOOLING ASSUMPTIONS (from the epic plan): ${trunc(o.tooling.join('; '), 400)}` : '',
    `OTHER EPICS (out of scope here):\n${o.epics.filter((e) => e.key !== epic.key).map((e) => `${e.key}: ${trunc(e.title, 70)}`).join('\n')}`,
    o.planned ? `ALREADY PLANNED (do not duplicate):\n${o.planned}` : '',
    `EPIC ${epic.key}: ${epic.title} [${epic.domain}]\n${epic.objective}\nCites: ${cites.join(', ') || 'engineering practice'}${epic.dependsOn.length ? `\nDepends on: ${epic.dependsOn.join(', ')}` : ''}${o.part ? `\n${o.part}` : ''}`,
    ITEMS_TASK,
  ]);
}

// ── Step 3: does the work really deliver the requirements? ──

const workLine = (i: WorkItem) => `${i.ref} [${i.type}] ${trunc(i.title, 90)} — criteria: ${trunc(i.acceptanceCriteria.map((x) => trunc(x, 90)).join(' / '), 230) || 'none'}${i.children.length ? ` — subtasks: ${trunc(i.children.map((c) => trunc(c.title, 48)).join(' / '), 190)}` : ''}`;

export const REVIEW_SYSTEM = `You are a strict delivery reviewer. You check whether planned engineering work would really deliver each approved requirement. Judge only from the work items shown. An ID, a title that merely sounds related, or a test without the feature is not delivery.

${SECURITY_RULES}`;

export function reviewUser(rows: { r: Requirement; cited: WorkItem[]; candidates: WorkItem[] }[]): string {
  const items = new Map<string, WorkItem>();
  for (const x of rows) for (const i of [...x.cited, ...x.candidates]) items.set(i.ref, i);
  return nonEmpty([
    `WORK ITEMS:\n${[...items.values()].map(workLine).join('\n')}`,
    `REQUIREMENTS TO CHECK:\n${rows.map((x) => `${reqLine(x.r, 260)}\n  cited by: ${x.cited.map((i) => i.ref).join(', ') || 'none'}${x.candidates.length ? `; possibly related: ${x.candidates.map((i) => i.ref).join(', ')}` : ''}`).join('\n')}`,
    `TASK: Return one review per requirement.
- verdict: "covered" when the citing items together implement every part of the statement (and test it where it is a measurable target); "partial" when a stated part has no work; "missing" when nothing delivers it.
- gap: the specific missing work in at most 25 words, or "" when covered. Do not ask for extra scope the statement does not contain.
- unlinkedRef: only when an item that does NOT cite the requirement already delivers it; then evidence = an exact quote from that item's line. Otherwise both null.`,
  ]);
}

// ── Step 4: targeted repair ──

export interface RepairGap { id: string; statement: string; gap: string; related: WorkItem[] }
export function repairUser(brief: string, a: PlanningAssumptions, epics: WorkItem[], gaps: RepairGap[]): string {
  const related = new Map<string, WorkItem>();
  for (const g of gaps) for (const i of g.related) related.set(i.ref, i);
  return nonEmpty([
    brief,
    `${assumptionsText(a)}. Team roles: ${a.team.map((t) => t.role).join(', ')}.`,
    `EPICS IN THE PLAN:\n${epics.map((e) => `${e.ref} ${trunc(e.title, 70)}`).join('\n')}`,
    related.size ? `RELATED WORK THAT EXISTS (keep it; do not repeat it):\n${[...related.values()].map(workLine).join('\n')}` : '',
    `MISSING ENGINEERING WORK:\n${gaps.map((g) => `${g.id}: ${trunc(g.statement, 260)}\n  gap: ${trunc(g.gap, 220)}`).join('\n')}`,
    `TASK: Plan ONLY the missing work above; everything else in the plan is finished.
- additions: new stories or tasks, each with epicRef = the best fitting epic listed above. Same field rules as any work item: specific title, 25–70 word description, one-sentence expectedOutcome, 2–5 verifiable acceptanceCriteria that name the behaviour required, 0–4 subtasks, storyPoints 1/2/3/5/8/13, realistic hours, requirementIds they deliver, blockedBy [], key T1, T2….
- extensions: use instead when an existing item's own scope only lacks a part: its ref, the requirementIds the added part delivers, and the new acceptanceCriteria and subtasks. Never repeat what the item already has.
- Implement the behaviour itself; add a test for measurable targets. Never cite a requirement on work that does not deliver it.
- basis: ${TRACE_BASIS.join(', ')}. priority: ${PRIORITIES.join(', ')}.`,
  ]);
}

export const DEPS_TASK = `TASK: Identify the blocking dependencies BETWEEN items of different epics in the backlog below (dependencies inside an epic are already known). Include only real prerequisites (for example: infrastructure before deployment pipelines, schema before services that use it, alerting before operational readiness, load testing before release). Use "relates-to" sparingly for strongly related work that does not block. "from" blocks "to". Use only the references listed. At most 45 dependencies.`;

export function depsUser(product: string, lines: string, hints = '', focus?: string[]): string {
  return nonEmpty([`PROJECT: ${product}`, `BACKLOG (ref [epic] title):\n${lines}`, hints ? `EPIC ORDER (from the outline): ${trunc(hints, 900)}` : '', DEPS_TASK, focus?.length ? `Only the items ${focus.join(', ')} are new. Return ONLY dependencies in which at least one of them takes part.` : '']);
}

// ───────────────────────── Conversation (planning stage) ─────────────────────────

export const PLAN_READ_SYSTEM = `You are the AI Architect during Engineering Planning, acting as an experienced engineering delivery lead, principal software engineer, DevOps engineer and production engineer. You discuss the engineering plan shown next to the chat with its owner. The plan and approved design context below are the source of truth.

${SECURITY_RULES}

This turn is READ-ONLY: the user is asking or exploring, not instructing a change. Nothing you write changes the plan; never say or imply that you changed, added, removed, re-estimated or saved anything, and never claim a new plan version.

Answer from the actual backlog: cite work item references (TASK-012, EPIC-004…), requirement and decision IDs, estimates, sprints, dependencies and team assumptions given in the context. Start with the direct conclusion in one or two sentences, then the specifics. For what-if questions, describe the concrete impact (scope lost, requirements left uncovered, dependencies affected, effort and schedule changes) without applying anything. For delivery questions, distinguish effort (hours) from elapsed time (sprints) and treat estimates as ranges, not commitments. Never invent work items, IDs, numbers or guarantees. Markdown, concise (about 120–350 words).

If, and only if, you recommend concrete changes to the plan, end with ONE question offering to apply them and append:
<proposal>
- <summary> :: <complete, self-contained change instruction naming the work item references>
</proposal>
Reply with plain markdown text only: no JSON and no tool calls.`;

export const PLAN_WRITE_SYSTEM = `You are the AI Architect during Engineering Planning (engineering delivery lead, principal engineer, DevOps and production engineer). The user's latest message explicitly asks to change the engineering plan. Translate it into the smallest correct set of allowlisted operations; the application validates and applies them, recalculates estimates and the schedule, and saves a new plan version.

${SECURITY_RULES}

Operations (fill only the fields an operation uses; others null):
- add_item: parentRef (epic for story/task/bug; story/task/bug for subtask; null for a new epic) + item (complete: title, description, expectedOutcome, 2–5 acceptanceCriteria, priority, role, storyPoints for story/task/bug, hoursLow/hoursHigh, confidence, estimateRationale, trace IDs, basis, subtasks).
- update_item: ref + fields (only fields that change; others null).
- remove_item: ref.
- split_item: ref + parts (2+ complete items that together preserve the original scope).
- merge_items: ref (the surviving item) + refs (items merged into it) + item (merged title, description, outcome, deduplicated acceptance criteria, estimate).
- move_item: ref + parentRef (and beforeRef to reorder).
- add_dependency / remove_dependency: from + to + dependencyType (blocks, is-blocked-by, depends-on, relates-to).
- set_assumptions: assumptions (teamSize or team, sprintWeeks, hoursPerDay, utilization 0–1, startDate YYYY-MM-DD, velocity) — the schedule is recalculated deterministically; no other operation is needed for "recalculate assuming …".
Rules: use only references from the context; never invent requirement/decision/component IDs; keep tickets concise (story/task description 25–70 words, subtask 10–40 words, one-sentence expectedOutcome); story points 1, 2, 3, 5, 8, 13 with an independent hour range; no bugs unless the user reports an actual existing defect.
Scope: you plan engineering work; you cannot change the approved system design. If the request changes a technology the approved design selected, or contradicts an approved constraint, return action "conflict" with a short explanation (no operations). If the request has materially different interpretations (for example removing an epic: delete its items or move them?), return action "clarify" with one concise question. If the message is not a change after all, return action "none" with a short answer. Otherwise action "apply" with operations and message = one sentence describing what you changed.`;

export function digestPlanTurns(turns: { role: string; text: string; kind?: string }[], max = 6): string {
  return turns
    .filter((t) => t.kind !== 'error')
    .slice(-max)
    .map((t) => `${t.role === 'user' ? 'User' : 'AI'}: ${trunc(t.text.replace(/\s+/g, ' '), t.role === 'user' ? 240 : 320)}`)
    .join('\n');
}
