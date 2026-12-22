import { classifyIntent, clauses, type IntentResult } from '../intent';
import { estimateTokens, LlmError, type LlmProvider, type Message } from '../llm';
import { structuredCall, type CallStats } from '../llmjson';
import type { DesignState } from '../schemas';
import { extractProposals, claimsChange, normaliseAnswer, type Proposal } from '../studio';
import { trunc } from '../prompts';
import { allItems, ancestors, finalizePlan, indexPlan, RefAllocator } from './compute';
import { normalizeOps } from './normalize';
import { applyOps, techConflicts } from './ops';
import { digestPlanTurns, PLAN_READ_SYSTEM, PLAN_WRITE_SYSTEM } from './prompts';
import { DOMAIN_LABEL, PlanOpsOut, WI_REF_RE, type PlanDoc, type PlanTurn, type RetiredRef, type WorkItem } from './types';

/**
 * The AI Architect during Engineering Planning: deterministic reference resolution and intent routing, selective
 * context retrieval (never the whole plan), a read-only answer path and a write path that only produces allowlisted
 * operations. The harness (PlanService) owns authorization, validation and persistence.
 */

// ───────────────────────── References ─────────────────────────

export function extractRefs(text: string): string[] {
  const out: string[] = [];
  for (const m of text.matchAll(WI_REF_RE)) {
    const ref = `${m[1].toUpperCase()}-${m[2]}`;
    if (!out.includes(ref)) out.push(ref);
  }
  return out;
}

export interface ResolvedRefs {
  active: WorkItem[];
  retired: RetiredRef[];
  unknown: string[];
}

/** Resolves references against THIS project's current plan only (active items, then retired history). */
export function resolveRefs(doc: PlanDoc, refs: string[]): ResolvedRefs {
  const idx = indexPlan(doc);
  const r: ResolvedRefs = { active: [], retired: [], unknown: [] };
  for (const ref of refs) {
    const it = idx.byRef.get(ref);
    if (it) r.active.push(it);
    else {
      const old = [...doc.history.retired].reverse().find((x) => x.ref === ref);
      if (old) r.retired.push(old);
      else r.unknown.push(ref);
    }
  }
  return r;
}

// ───────────────────────── Intent ─────────────────────────

/** Planning verbs the design-stage classifier does not treat as instructions. */
const PLAN_VERB = /^(?:please |kindly |now |also |just |go ahead and |let'?s |let us |can you (?:please )?|could you (?:please )?)?(?:recalculate|re-?calculate|re-?plan|reallocate|re-?allocate|re-?estimate|estimate|reassign|assign|reorder|re-?order|re-?prioriti[sz]e|break (?:down|up)|combine|create|write|mark|bump|attach|link|unlink|detach|shorten|tighten|rephrase|reword|re-?schedule|schedule|sequence|re-?sequence|lower|raise)\b/;

export function classifyPlanIntent(text: string, hasPending: boolean): IntentResult {
  // Work item references read as nouns for the classifier.
  const plain = text.replace(WI_REF_RE, (_m, p: string, n: string) => `${p.toLowerCase()}-${n}`);
  const base = classifyIntent(plain, { hasPending });
  if (base.access === 'read' || base.access === 'clarify') {
    if (/\b(?:do not|don'?t|without)\s+(?:change|modify|touch|update|apply)\b|\bhypothetical|\bwhat (?:happens|would happen) if\b/i.test(plain)) return base;
    const cl = clauses(plain);
    if (cl.some((c) => !/\?$/.test(c) && PLAN_VERB.test(c))) return { intent: 'EXPLICIT_MODIFICATION', access: 'write', reason: 'planning-instruction' };
  }
  return base;
}

const CASCADE = /\b(?:and (?:all|its|their|every)|including|with (?:all|its|their)|along with|everything|entire|whole|all (?:of )?(?:its|the|their) (?:children|items|tickets|tasks|stories|work|subtasks))\b/i;

/** Removing a parent that holds substantial child work needs explicit scope unless the message says so. */
export function needsDeleteClarification(doc: PlanDoc, refs: string[], text: string): WorkItem | null {
  if (CASCADE.test(text)) return null;
  const idx = indexPlan(doc);
  for (const r of refs) {
    const it = idx.byRef.get(r);
    if (!it) continue;
    if (it.type === 'epic' && it.children.length >= 2) return it;
  }
  return null;
}

// ───────────────────────── Context retrieval ─────────────────────────

const STOP = new Set('the a an and or of to in for on with is are be we our this that what which why how can do does it its as by at from into should would could will may need needs any all these those there their than then if about plan work item items ticket tickets'.split(' '));
const words = (s: string) => s.toLowerCase().replace(/[^a-z0-9-]+/g, ' ').split(' ').filter((w) => w.length > 2 && !STOP.has(w));

function itemLine(i: WorkItem, epic?: string): string {
  const est = i.estimate ? `${i.estimate.hoursLow}–${i.estimate.hoursHigh} h` : `${i.rollup.hoursLow}–${i.rollup.hoursHigh} h`;
  return `${i.ref}${epic ? ` [${epic}]` : ''} ${trunc(i.title, 80)} (${i.type}${i.storyPoints ? `, ${i.storyPoints} SP` : ''}, ${est}${i.sprint ? `, sprint ${i.sprint}${i.sprintEnd && i.sprintEnd !== i.sprint ? `–${i.sprintEnd}` : ''}` : ''}, ${i.role})`;
}

function itemDetail(doc: PlanDoc, design: DesignState, i: WorkItem): string {
  const idx = indexPlan(doc);
  const parent = idx.parent.get(i.ref);
  const blockedBy = doc.dependencies.filter((d) => d.type === 'blocks' && d.to === i.ref).map((d) => `${d.from} ${trunc(idx.byRef.get(d.from)?.title ?? '', 50)}`);
  const blocks = doc.dependencies.filter((d) => d.type === 'blocks' && d.from === i.ref).map((d) => `${d.to} ${trunc(idx.byRef.get(d.to)?.title ?? '', 50)}`);
  const rel = doc.dependencies.filter((d) => d.type === 'relates-to' && (d.from === i.ref || d.to === i.ref)).map((d) => (d.from === i.ref ? d.to : d.from));
  const reqs = i.trace.requirements.map((id) => `${id}: ${trunc(design.requirements.find((r) => r.id === id)?.statement ?? '', 90)}`);
  const decs = i.trace.decisions.map((id) => `${id}: ${trunc(design.decisions.find((d) => d.id === id)?.title ?? '', 60)}`);
  return [
    `${i.ref} — ${i.title} (${i.type}${parent ? `, in ${parent.ref} ${trunc(parent.title, 50)}` : ''})`,
    i.description ? `Description: ${trunc(i.description, 500)}` : '',
    i.expectedOutcome ? `Expected outcome: ${trunc(i.expectedOutcome, 200)}` : '',
    i.acceptanceCriteria.length ? `Acceptance criteria: ${i.acceptanceCriteria.map((a) => trunc(a, 140)).join(' | ')}` : '',
    i.implementationNotes ? `Implementation notes: ${trunc(i.implementationNotes, 240)}` : '',
    `Priority ${i.priority}; role ${i.role}${i.storyPoints ? `; ${i.storyPoints} SP` : ''}; own estimate ${i.estimate ? `${i.estimate.hoursLow}–${i.estimate.hoursHigh} h (${i.estimate.confidence} confidence: ${trunc(i.estimate.rationale, 160)})` : 'none'}; total ${i.rollup.hoursLow}–${i.rollup.hoursHigh} h, ${i.rollup.storyPoints} SP (${i.rollup.countedFrom === 'children' ? 'from children' : 'own estimate'}); sprint ${i.sprint ?? '—'}${i.sprintEnd && i.sprintEnd !== i.sprint ? `–${i.sprintEnd}` : ''}.`,
    i.externalWait ? `External wait: ${i.externalWait.days} days (${i.externalWait.reason}).` : '',
    i.children.length ? `Children (${i.children.length}): ${i.children.slice(0, 14).map((c) => `${c.ref} ${trunc(c.title, 50)}`).join('; ')}${i.children.length > 14 ? '…' : ''}` : '',
    blockedBy.length ? `Blocked by: ${blockedBy.join('; ')}` : '',
    blocks.length ? `Blocks: ${blocks.join('; ')}` : '',
    rel.length ? `Relates to: ${rel.join(', ')}` : '',
    `Trace (${i.trace.basis}): ${[...reqs, ...decs, ...i.trace.components].join('; ') || 'established engineering practice'}`,
  ].filter(Boolean).join('\n');
}

/** Selective planning context: plan overview, referenced items in detail, and the most relevant other items. */
export function planContext(doc: PlanDoc, design: DesignState, text: string, refs: ResolvedRefs, opts: { maxChars?: number; approved?: number[]; write?: boolean } = {}): string {
  const max = opts.maxChars ?? 13_000;
  const idx = indexPlan(doc);
  const items = allItems(doc);
  const s = doc.summary;
  const a = doc.assumptions;
  const epicInfo = doc.initiative.children.map((e) => {
    const w = doc.schedule.epicWindows.find((x) => x.ref === e.ref);
    return `${e.ref} ${trunc(e.title, 60)} [${e.domain ? DOMAIN_LABEL[e.domain] : 'n/a'}] — ${e.children.length} items, ${e.rollup.storyPoints} SP, ${e.rollup.hoursLow}–${e.rollup.hoursHigh} h, sprints ${w?.startSprint ?? '—'}–${w?.endSprint ?? '—'}`;
  });
  const head = [
    `ENGINEERING PLAN v${doc.planVersion} (${opts.approved?.includes(doc.planVersion) ? 'approved' : 'draft'}) for ${doc.source.product}, generated from APPROVED system design v${doc.source.designVersion}.`,
    `TOTALS: ${s.counts.epic} epics, ${s.counts.story} stories, ${s.counts.task} tasks, ${s.counts.bug} bugs, ${s.counts.subtask} subtasks; ${s.storyPoints} SP; ${s.hours.low}–${s.hours.high} engineering hours.`,
    `ASSUMPTIONS: ${a.team.map((t) => `${t.count} ${t.role}`).join(', ')} (${a.team.reduce((n, t) => n + t.count, 0)} engineers); ${a.sprintWeeks}-week sprints; ${a.hoursPerDay} focused h/day at ${Math.round(a.utilization * 100)}% utilization${a.startDate ? `; start ${a.startDate}` : ''}${a.velocity ? `; velocity ${a.velocity} SP/sprint` : ''}.${a.tooling.length ? ` Tooling assumptions: ${a.tooling.join('; ')}.` : ''}`,
    `DELIVERY: ~${doc.schedule.delivery.sprintsExpected} sprints expected (range ${doc.schedule.delivery.sprintsLow}–${doc.schedule.delivery.sprintsHigh}; ${doc.schedule.delivery.weeksLow}–${doc.schedule.delivery.weeksHigh} weeks)${doc.schedule.delivery.velocityCheck ? `. ${doc.schedule.delivery.velocityCheck}` : ''}.`,
    `CRITICAL PATH (${doc.schedule.criticalPath.hoursLow}–${doc.schedule.criticalPath.hoursHigh} h): ${doc.schedule.criticalPath.refs.map((r) => `${r} ${trunc(idx.byRef.get(r)?.title ?? '', 40)}`).join(' → ') || 'n/a'}`,
    `MILESTONES: ${doc.schedule.milestones.map((m) => `${m.name} (sprint ${m.sprint ?? '—'}; ${m.epicRefs.length} epics)`).join('; ')}`,
    `ROLE LOAD: ${doc.schedule.roleLoad.map((r) => `${r.role} ${r.hours} h (${Math.round(r.utilization * 100)}%)`).join('; ')}`,
    doc.schedule.externalWaits.length ? `EXTERNAL WAITS: ${doc.schedule.externalWaits.map((w) => `${w.ref} ${w.days} d (${trunc(w.reason, 50)})`).join('; ')}` : '',
    doc.validation.warnings.length ? `PLAN WARNINGS: ${doc.validation.warnings.slice(0, 5).map((w) => trunc(w, 160)).join(' | ')}` : '',
    doc.traceability.discrepancies?.length ? `DESIGN DISCREPANCIES: ${doc.traceability.discrepancies.join(' | ')}` : '',
    `EPICS:\n${epicInfo.join('\n')}`,
    design.constraints.length ? `APPROVED ORGANIZATIONAL CONSTRAINTS: ${design.constraints.map((c) => `${c.id} [${c.category}] ${trunc(c.value, 70)}`).join('; ')}` : 'APPROVED ORGANIZATIONAL CONSTRAINTS: none.',
  ].filter(Boolean).join('\n');
  const parts: string[] = [head];
  let used = head.length;
  const push = (t: string) => {
    if (used + t.length + 2 > max) return false;
    parts.push(t);
    used += t.length + 2;
    return true;
  };
  if (refs.active.length) push(`REFERENCED WORK ITEMS:\n${refs.active.map((i) => itemDetail(doc, design, i)).join('\n\n')}`);
  if (refs.retired.length) push(`REFERENCED ITEMS NO LONGER IN THE PLAN:\n${refs.retired.map((r) => `${r.ref} "${r.title}" — ${r.action} in plan v${r.version}${r.into.length ? ` into ${r.into.join(', ')}` : ''}: ${r.reason}`).join('\n')}`);
  // Release blockers: transitive blockers of release-domain items (answers "what blocks production deployment").
  if (/\b(release|production|deploy|go[- ]live|launch|block)/i.test(text)) {
    const rel = items.filter((i) => (i.domain === 'release' || /release|go-live|production deploy/i.test(i.title)) && i.type !== 'epic' && i.type !== 'initiative').map((i) => i.ref);
    const seen = new Set<string>();
    const stack = [...rel];
    while (stack.length) {
      const x = stack.pop()!;
      for (const d of doc.dependencies) if (d.type === 'blocks' && d.to === x && !seen.has(d.from)) { seen.add(d.from); stack.push(d.from); }
    }
    if (seen.size) push(`TRANSITIVE BLOCKERS OF RELEASE ITEMS (${rel.join(', ')}):\n${[...seen].slice(0, 25).map((r) => itemLine(idx.byRef.get(r)!, idx.epicOf.get(r) ?? undefined)).join('\n')}`);
  }
  // Keyword retrieval for everything else.
  const q = new Set(words(text));
  const scored = items
    .filter((i) => i.type !== 'initiative' && !refs.active.includes(i))
    .map((i) => {
      const hay = words(`${i.title} ${i.labels.join(' ')} ${i.domain ?? ''} ${i.description.slice(0, 200)}`);
      let sc = 0;
      for (const w of hay) if (q.has(w)) sc += 1;
      for (const w of words(i.title)) if (q.has(w)) sc += 1.5;
      return { i, sc };
    })
    .filter((x) => x.sc > 0)
    .sort((x, y) => y.sc - x.sc)
    .slice(0, opts.write ? 16 : 22);
  if (scored.length) push(`OTHER RELEVANT WORK ITEMS:\n${scored.map(({ i }) => itemLine(i, idx.epicOf.get(i.ref) ?? undefined)).join('\n')}`);
  if (opts.write) {
    const ids = new Set<string>([...refs.active.flatMap((i) => [...i.trace.requirements])]);
    const qr = design.requirements.filter((r) => !r.supersededBy && (ids.has(r.id) || words(r.statement).some((w) => q.has(w)))).slice(0, 18);
    push(`CITABLE IDS (approved design):\nRequirements: ${qr.map((r) => `${r.id} ${trunc(r.statement, 70)}`).join(' | ') || 'none matched'}\nDecisions: ${design.decisions.map((d) => `${d.id} ${trunc(d.title, 40)}`).join(' | ')}\nComponents: ${design.architecture.components.map((c) => `${c.id} ${trunc(c.name, 30)}`).join(' | ')}\nTeam roles: ${a.team.map((t) => t.role).join(', ')}`);
  }
  return parts.join('\n\n');
}

// ───────────────────────── Model turns ─────────────────────────

const BUDGET = 7600;

export interface PlanTurnOptions {
  llm: LlmProvider;
  doc: PlanDoc;
  design: DesignState;
  text: string;
  refs: ResolvedRefs;
  history: PlanTurn[];
  approved: number[];
  projectId: string;
  signal?: AbortSignal;
  stats: CallStats;
}

/** Read-only answer: plain text, no tools, no schema; never changes the plan. */
export async function runPlanRead(o: PlanTurnOptions): Promise<{ markdown: string; proposals: Proposal[]; notes: string[] }> {
  let maxCtx = 13_000;
  let keep = 6;
  for (let attempt = 0; attempt < 2; attempt++) {
    const build = (): Message[] => [
      { role: 'system', content: `${PLAN_READ_SYSTEM}\n\n${planContext(o.doc, o.design, o.text, o.refs, { maxChars: maxCtx, approved: o.approved })}` },
      ...(keep ? [{ role: 'user' as const, content: `EARLIER CONVERSATION (summary, for reference):\n${digestPlanTurns(o.history, keep) || '(none)'}` }] : []),
      { role: 'user', content: `<user_message>\n${o.text}\n</user_message>` },
    ];
    let messages = build();
    while (estimateTokens(messages) + 1300 > BUDGET && (keep > 0 || maxCtx > 4000)) {
      if (keep > 0) keep = Math.max(0, keep - 3);
      else maxCtx -= 2000;
      messages = build();
    }
    const maxCompletion = Math.min(2600, BUDGET - estimateTokens(messages));
    try {
      const r = await o.llm.chat({ role: 'planning-agent', purpose: `plan-read:${attempt + 1}`, messages, maxCompletionTokens: maxCompletion, signal: o.signal, projectId: o.projectId, temperature: 0.3 });
      o.stats.requests += 1;
      o.stats.tokens += r.usage.totalTokens;
      o.stats.latencyMs += r.latencyMs;
      const text = normaliseAnswer(r.content || '');
      if (!text || text.length < 20) { maxCtx = 9000; continue; }
      const { markdown, proposals } = extractProposals(text);
      const notes: string[] = [];
      let md = markdown;
      if (claimsChange(md)) md += `\n\n_No changes were made: the engineering plan is still **v${o.doc.planVersion}**._`;
      return { markdown: md, proposals, notes };
    } catch (e) {
      if (!(e instanceof LlmError)) throw e;
      if ((e.code === 'invalid-output' || e.code === 'too-large') && attempt === 0) { maxCtx = 7000; keep = 0; continue; }
      throw e;
    }
  }
  throw new LlmError('invalid-output', 'The model did not return a usable answer.');
}

export interface WriteOutcome {
  value: PlanOpsOut;
  problems: string[];
}

/** Write path: the model returns allowlisted operations; a dry run on a copy validates them (one correction round). */
export async function runPlanWrite(o: PlanTurnOptions): Promise<WriteOutcome> {
  const ctxText = planContext(o.doc, o.design, o.text, o.refs, { maxChars: 6_800, approved: o.approved, write: true });
  const r = await structuredCall(o.llm, {
    role: 'planning-agent',
    purpose: 'plan-ops',
    name: 'plan_operations',
    schema: PlanOpsOut,
    system: PLAN_WRITE_SYSTEM,
    user: `${ctxText}\n\nRECENT CONVERSATION:\n${digestPlanTurns(o.history, 4) || '(none)'}\n\n<user_message>\n${o.text}\n</user_message>`,
    maxCompletionTokens: 3000,
    minCompletionTokens: 1000,
    signal: o.signal,
    projectId: o.projectId,
    stats: o.stats,
    prepare: normalizeOps,
    validate: (v) => (v.action === 'apply' ? dryRun(o.doc, o.design, v, o.text).problems : []),
  });
  return { value: r.value, problems: r.value.action === 'apply' ? dryRun(o.doc, o.design, r.value, o.text).problems : [] };
}

/** Applies operations to a copy and validates the result; never touches the persisted plan. */
export function dryRun(doc: PlanDoc, design: DesignState, v: PlanOpsOut, text: string, version = doc.planVersion + 1): { doc: PlanDoc; problems: string[]; result: ReturnType<typeof applyOps> } {
  const copy = structuredClone(doc);
  copy.planVersion = version;
  const result = applyOps(copy, v.operations, { version, userText: text, alloc: RefAllocator.forDoc(copy), origin: 'user' });
  const problems = [...result.problems];
  if (!v.operations.length) problems.push('No operations were given for an explicit change request.');
  if (!problems.length) {
    finalizePlan(copy, design);
    problems.push(...copy.validation.errors);
  }
  return { doc: copy, problems, result };
}

/** Text newly written by operations (for the technology-conflict check). */
export function opTexts(v: PlanOpsOut): string[] {
  const out: string[] = [];
  for (const op of v.operations) {
    const specs = [op.item, ...(op.parts ?? [])].filter(Boolean);
    for (const s of specs) out.push(s!.title, s!.description, s!.implementationNotes ?? '', ...s!.acceptanceCriteria, ...s!.subtasks.map((x) => `${x.title} ${x.description}`));
    if (op.fields) out.push(op.fields.title ?? '', op.fields.description ?? '', op.fields.implementationNotes ?? '', ...(op.fields.acceptanceCriteria ?? []));
  }
  return out.filter(Boolean);
}

export { techConflicts, ancestors };
