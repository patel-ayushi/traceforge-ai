import { LlmError, type LlmProvider } from '../llm';
import type { CallStats } from '../llmjson';
import { trunc } from '../prompts';
import type { DesignState, Requirement } from '../schemas';
import { allItems, finalizePlan, newUuid, RefAllocator, wouldCycle } from './compute';
import { activeRequirements, candidatesFor, DUPLICATE_AT, duplicatePairs, evaluateCoverage, lifecycleGaps, linkIsSupported, mandatory, shared, standardItems, terms, titleSimilarity, workMode, workSignature } from './coverage';
import { normalizeEpics, normalizeItems, type Rejected } from './normalize';
import { addDependency, snapFib } from './ops';
import { collectList, planRequest, type PlanCallContext } from './planCall';
import { charterUser, depsUser, epicItemsUser, extendUser, outlineUser, PLANNER_SYSTEM, repairUser, REVIEW_SYSTEM, reviewUser, scopeBrief, type RepairGap } from './prompts';
import {
  CharterOut,
  CoverageReviewOut,
  DepsOut,
  EpicItemsOut,
  OutlineExtendOut,
  OutlineOut,
  PLAN_SCHEMA_VERSION,
  REF_PREFIX,
  RepairOut,
  type EpicDetail,
  type EpicOutline,
  type EpicsOut,
  type ItemOut,
  type PlanCoverage,
  type PlanDiagnostics,
  type PlanDoc,
  type PlanningAssumptions,
  type RetiredRef,
  type WorkItem,
} from './types';

/**
 * Staged, resumable engineering-plan generation. Every finished model call is checkpointed, so a rate limit, an
 * exhausted allowance, a cancellation or a restart never repeats it:
 *   1 scope (deterministic) → 2 compact epic outline; every mandatory requirement gets an owning epic before any
 *   ticket is written → 3 work items per epic, in batches of a few requirements → 4 coverage check (rules, then a
 *   content review) → 5 at most two rounds that plan only the missing work → 6 dependencies → 7 deterministic
 *   assembly, estimates, schedule and validation.
 * A cut-off reply is never treated as finished, and nothing the model wrote is dropped without a record.
 */

export interface PlanGenContext {
  llm: LlmProvider;
  design: DesignState;
  designVersion: number;
  designApprovedAt: string;
  designFingerprint: string;
  prd: { title: string; fileName: string };
  projectId: string;
  planId: string;
  planVersion: number;
  assumptions: PlanningAssumptions;
  /** Counters and retired references from earlier plans of this project: identifiers are never reused. */
  idCounters: Record<string, number>;
  retired: RetiredRef[];
  signal?: AbortSignal;
  stats: CallStats;
  diagnostics: PlanDiagnostics;
  progress: { stage(id: string, status: 'running' | 'done' | 'skipped' | 'failed', detail?: string): void; setEpics(epics: { key: string; title: string }[]): void };
  checkpoint: { get<T>(k: string): T | undefined; set(k: string, v: unknown): void };
}

export const PLAN_STAGES = [
  { id: 'context', label: 'Analyzing engineering scope' },
  { id: 'epics', label: 'Planning engineering epics' },
  { id: 'coverage', label: 'Validating requirement coverage' },
  { id: 'dependencies', label: 'Validating dependencies' },
  { id: 'assemble', label: 'Validating estimates and schedule' },
];
/** Shown only when it actually runs. */
export const REPAIR_STAGE = { id: 'repair', label: 'Resolving missing engineering work' };
export const REPAIR_STAGES = [PLAN_STAGES[2], REPAIR_STAGE, PLAN_STAGES[3], PLAN_STAGES[4]];
export const MAX_REPAIR_ROUNDS = 2;

export const epicStageId = (key: string) => `items:${key}`;

const VAGUE = /^(?:work on|handle|improve|do|misc|various|general|stuff|things|tbd|todo)\b/i;

export function planFileName(product: string, version: number): string {
  return `${(product || 'Project').replace(/[^A-Za-z0-9]+/g, '-').replace(/^-|-$/g, '').slice(0, 60) || 'Project'}-Engineering-Plan-v${version}.json`;
}
export function designPdfName(product: string, version: number): string {
  return `${(product || 'Project').replace(/[^A-Za-z0-9]+/g, '-').replace(/^-|-$/g, '').slice(0, 60)}-system-design-v${version}-approved.pdf`;
}

/** Checkpoint names. Versioned so results saved by the earlier planner are never mixed with these. */
const CP = {
  draft: 'v2:outline-draft',
  outline: 'v2:outline',
  charter: 'v2:charter',
  items: (epic: string, part: number) => `v2:items:${epic}:${part}`,
  review: (pass: number) => `v2:review:${pass}`,
  repair: (round: number, batch: number) => `v2:repair:${round}:${batch}`,
  deps: 'v2:dependencies',
};

/** Requirements per work-item request: small enough that the reply fits the output allowance with room to spare. */
const REQS_PER_BATCH = 6;
const REVIEW_BATCH = 12;
const REPAIR_BATCH = 4;
const chunk = <T,>(xs: T[], n: number): T[][] => Array.from({ length: Math.ceil(xs.length / n) }, (_, i) => xs.slice(i * n, i * n + n));

const callContext = (ctx: PlanGenContext): PlanCallContext => ({ llm: ctx.llm, projectId: ctx.projectId, signal: ctx.signal, stats: ctx.stats, diagnostics: ctx.diagnostics });

// ───────────────────────── Outline and ownership ─────────────────────────

interface OutlineResult { epics: EpicOutline[]; notes: string[] }

/** Merges validated epics into the outline: known IDs only, unique keys, and no second epic for the same capability. */
function addEpics(into: EpicOutline[], add: EpicOutline[], design: DesignState): Map<string, string> {
  const req = new Set(activeRequirements(design).map((r) => r.id));
  const cmp = new Set(design.architecture.components.map((c) => c.id));
  const dec = new Set(design.decisions.map((d) => d.id));
  const keys = new Map<string, string>();
  const fresh: EpicOutline[] = [];
  for (const e of add) {
    const clean = { ...e, requirementIds: e.requirementIds.filter((x) => req.has(x)), componentIds: e.componentIds.filter((x) => cmp.has(x)), decisionIds: e.decisionIds.filter((x) => dec.has(x)) };
    const same = into.find((x) => titleSimilarity(x.title, e.title) >= DUPLICATE_AT);
    if (same) {
      for (const k of ['requirementIds', 'componentIds', 'decisionIds'] as const) same[k] = [...new Set([...same[k], ...clean[k]])];
      keys.set(e.key, same.key);
      continue;
    }
    const key = `E${into.length + 1}`;
    keys.set(e.key, key);
    const row = { ...clean, key };
    into.push(row);
    fresh.push(row);
  }
  for (const e of fresh) e.dependsOn = [...new Set(e.dependsOn.map((k) => keys.get(k) ?? k))].filter((k) => k !== e.key && into.some((x) => x.key === k));
  return keys;
}

export function unowned(design: DesignState, epics: EpicOutline[]): Requirement[] {
  const owned = new Set(epics.flatMap((e) => e.requirementIds));
  return activeRequirements(design).filter((r) => !owned.has(r.id)).sort((a, b) => Number(mandatory(b)) - Number(mandatory(a)));
}

/** Last resort after the model was asked twice: ownership by architecture overlap, or a visible catch-all epic. */
function assignByArchitecture(design: DesignState, epics: EpicOutline[], missing: Requirement[], diag: PlanDiagnostics): void {
  const rest: Requirement[] = [];
  for (const r of missing) {
    const comps = new Set(design.architecture.components.filter((c) => c.requirementIds.includes(r.id)).map((c) => c.id));
    const want = terms(r.statement);
    const best = epics
      .map((e) => ({ e, s: 2 * e.componentIds.filter((c) => comps.has(c)).length + shared(want, terms(`${e.title} ${e.objective}`)) }))
      .sort((a, b) => b.s - a.s)[0];
    if (best && best.s >= 2) best.e.requirementIds.push(r.id);
    else rest.push(r);
    diag.ownershipAssignedByApplication.push(r.id);
  }
  if (rest.length) {
    const comps = design.architecture.components.filter((c) => c.requirementIds.some((x) => rest.some((r) => r.id === x))).map((c) => c.id);
    epics.push({ key: `E${epics.length + 1}`, title: 'Deliver remaining approved requirements', objective: `Implements approved requirements that no other epic owns: ${rest.map((r) => trunc(r.statement, 60)).join('; ')}`.slice(0, 400), domain: 'software-engineering', requirementIds: rest.map((r) => r.id), componentIds: comps, decisionIds: [], dependsOn: [] });
  }
}

async function planOutline(ctx: PlanGenContext): Promise<OutlineResult> {
  const { design, checkpoint, diagnostics: diag } = ctx;
  const saved = checkpoint.get<OutlineResult>(CP.outline);
  if (saved) return saved;
  const cc = callContext(ctx);
  const active = activeRequirements(design);
  const notes: string[] = [];
  let epics = checkpoint.get<EpicOutline[]>(CP.draft);
  if (!epics) {
    const draft: EpicOutline[] = [];
    const list = await collectList<EpicOutline>(cc, {
      stage: 'epics', purpose: 'plan-epics', name: 'engineering_outline', schema: OutlineOut, system: PLANNER_SYSTEM, requirementIds: active.map((r) => r.id),
      user: (level) => outlineUser(design, ctx.designVersion, ctx.assumptions, [11_000, 9_000, 7_000][level]),
      maxCompletionTokens: 4200, minCompletionTokens: 2200,
      parse: (data, _have, final) => {
        const n = normalizeEpics(data.epics);
        diag.normalizedFields.push(...n.fixes);
        const vague = final ? [] : n.items.filter((e) => VAGUE.test(e.title.trim()));
        const ok = n.items.filter((e) => !vague.includes(e));
        const before = draft.length;
        addEpics(draft, ok, design);
        return { items: draft.slice(before), fix: vague.length ? vague.map((e) => `"${e.title}" (${e.requirementIds.join(', ')}): use a specific title that names the capability.`).join('\n') : null };
      },
      have: () => draft.map((e) => `${e.key}: ${trunc(e.title, 70)} (${e.requirementIds.join(', ')})`).join('\n'),
      remaining: () => { const m = unowned(design, draft); return m.length ? `epics for ${m.slice(0, 40).map((r) => r.id).join(', ')}` : null; },
    });
    if (!draft.length) throw new LlmError('invalid-output', 'The model did not return a usable list of engineering epics.');
    if (!list.complete) notes.push('The epic outline reached the output limit; ownership of every mandatory requirement was completed in follow-up steps.');
    epics = draft;
    checkpoint.set(CP.draft, epics);
  }
  // Every requirement needs an owner. Only the unowned ones are asked about, at most twice, in small batches.
  for (let round = 1; round <= 2; round++) {
    const missing = round === 1 ? unowned(design, epics) : unowned(design, epics).filter(mandatory);
    if (!missing.length) break;
    ctx.progress.stage('epics', 'running', `Finding an owner for ${missing.length} requirement(s)`);
    for (const batch of chunk(missing, 14)) {
      const r = await planRequest(cc, { stage: 'epics', purpose: 'plan-epics:extend', name: 'engineering_outline_extension', schema: OutlineExtendOut, system: PLANNER_SYSTEM, user: extendUser(design, ctx.designVersion, epics, batch), maxCompletionTokens: 2400, minCompletionTokens: 900, requirementIds: batch.map((x) => x.id), attempt: round });
      if (!r.data) continue;
      const n = normalizeEpics(r.data.newEpics);
      const ask = new Set(batch.map((x) => x.id));
      const keys = addEpics(epics, n.items, design);
      for (const a of Array.isArray(r.data.assignments) ? (r.data.assignments as { requirementId?: unknown; epicKeys?: unknown }[]) : []) {
        const id = String(a?.requirementId ?? '');
        if (!ask.has(id) || !Array.isArray(a.epicKeys)) continue;
        for (const k of a.epicKeys.map(String)) {
          const e = epics.find((x) => x.key === (keys.get(k) ?? k));
          if (e && !e.requirementIds.includes(id)) e.requirementIds.push(id);
        }
      }
      checkpoint.set(CP.draft, epics);
    }
  }
  const left = unowned(design, epics).filter(mandatory);
  if (left.length) {
    assignByArchitecture(design, epics, left, diag);
    notes.push(`The application assigned ${left.map((r) => r.id).join(', ')} to an epic because the model did not; check that placement.`);
  }
  const out = { epics, notes };
  checkpoint.set(CP.outline, out);
  return out;
}

async function planCharter(ctx: PlanGenContext, epics: EpicOutline[]): Promise<CharterOut> {
  const saved = ctx.checkpoint.get<CharterOut>(CP.charter);
  if (saved) return saved;
  const d = ctx.design;
  const product = d.analysis.productName || ctx.prd.title;
  const own = epics.map((e) => e.key);
  // Facts from the approved design; used only for parts the model did not deliver.
  const out: CharterOut = {
    initiative: { title: `Deliver ${product}`, description: trunc(d.analysis.summary, 600), businessObjective: d.analysis.objectives[0]?.text ?? `Deliver ${product} on the approved architecture.`, scope: d.analysis.inScope.slice(0, 6), outcomes: d.analysis.objectives.map((o) => o.text).slice(0, 5) },
    milestones: [], toolingAssumptions: [], planningNotes: [],
  };
  let note = '';
  for (let attempt = 1; attempt <= 2; attempt++) {
    const r = await planRequest(callContext(ctx), { stage: 'epics', purpose: 'plan-charter', name: 'plan_charter', schema: CharterOut, system: PLANNER_SYSTEM, user: charterUser(d, ctx.designVersion, epics) + note, maxCompletionTokens: 2400, minCompletionTokens: 1000, requirementIds: [], attempt });
    for (const k of ['initiative', 'milestones', 'toolingAssumptions', 'planningNotes'] as const) {
      const p = CharterOut.shape[k].safeParse(r.data?.[k]);
      if (p.success && (!Array.isArray(p.data) || p.data.length)) Object.assign(out, { [k]: p.data });
    }
    if (r.data && !r.truncated) break;
    note = '\n\nYour previous reply was cut off or invalid. Return the complete JSON with shorter text.';
  }
  out.milestones = out.milestones.map((m) => ({ ...m, epicKeys: m.epicKeys.filter((k) => own.includes(k)) })).filter((m) => m.epicKeys.length);
  ctx.checkpoint.set(CP.charter, out);
  return out;
}

// ───────────────────────── Work items ─────────────────────────

interface ItemsResult { items: ItemOut[]; detail: EpicDetail | null; rejected: Omit<Rejected, 'raw'>[]; complete: boolean }

/** Work items for one part of an epic. The requirements of this part are always shown in full. */
async function planItems(ctx: PlanGenContext, epic: EpicOutline, part: string[], partNo: number, parts: string[][], epics: EpicOutline[], tooling: string[], planned: { epic: string; item: ItemOut }[], taken: Set<string>): Promise<ItemsResult> {
  const { design, diagnostics: diag } = ctx;
  const owners = new Map<string, string[]>();
  for (const e of epics) for (const id of e.requirementIds) owners.set(id, [...(owners.get(id) ?? []), e.key]);
  const near = new Set([...part, ...epic.componentIds]);
  const rank = (i: ItemOut) => [...i.requirementIds, ...i.componentIds].filter((x) => near.has(x)).length;
  const plannedText = trunc([...planned].sort((a, b) => rank(b.item) - rank(a.item)).map((x) => `${x.epic}: ${trunc(x.item.title, 70)}`).join('\n'), 1500);
  const partText = parts.length > 1 ? `This request covers part ${partNo + 1} of ${parts.length} of the epic: only ${part.join(', ')}. The other parts are planned separately.` : undefined;
  const pending = new Map<string, Rejected>();
  let detail: EpicDetail | null = null;
  const r = await collectList<ItemOut>(callContext(ctx), {
    stage: `items:${epic.key}`, purpose: `plan-items:${epic.key}${partNo ? `#${partNo + 1}` : ''}`, name: 'epic_work_items', schema: EpicItemsOut, system: PLANNER_SYSTEM, requirementIds: part,
    user: (level) => epicItemsUser(scopeBrief(design, ctx.designVersion, { requirementIds: part, componentIds: parts.length > 1 ? [] : epic.componentIds, decisionIds: epic.decisionIds, owners, maxChars: [7_600, 5_600, 3_800][level] }), ctx.assumptions, { ...epic, requirementIds: part }, { epics, planned: plannedText, tooling, part: partText }),
    maxCompletionTokens: 4600, minCompletionTokens: 2400,
    parse: (data, have, final) => {
      const e = EpicItemsOut.shape.epic.safeParse(data.epic);
      if (e.success && !detail) detail = e.data;
      const n = normalizeItems(data.items, taken);
      diag.normalizedFields.push(...n.fixes.map((f) => `${epic.key} ${f}`));
      for (const x of n.rejected) pending.set(x.title.toLowerCase(), x);
      const items = n.items.filter((i) => !have.some((h) => workMode(h) === workMode(i) && titleSimilarity(h.title, i.title) >= 0.95));
      const vague = final ? [] : items.filter((i) => VAGUE.test(i.title));
      const fix = [...n.rejected.map((x) => `${x.key}: ${x.reason} ${JSON.stringify(x.raw).slice(0, 900)}`), ...vague.map((i) => `${i.key}: title "${i.title}" is vague; name the exact work. ${JSON.stringify(i).slice(0, 700)}`)];
      for (const v of vague) { taken.delete(v.key); pending.set(v.title.toLowerCase(), { key: v.key, title: v.title, reason: 'Its title was too vague and no corrected version was returned.', requirementIds: v.requirementIds, raw: v }); }
      return { items: items.filter((i) => !vague.includes(i)), fix: fix.length ? fix.slice(0, 3).join('\n') : null };
    },
    have: (items) => items.map((i) => `${i.key}: ${trunc(i.title, 70)} (${i.requirementIds.join(', ')})`).join('\n'),
    remaining: (items) => { const c = new Set(items.flatMap((i) => i.requirementIds)); const m = part.filter((x) => !c.has(x)); return m.length ? `work for ${m.join(', ')}` : null; },
  });
  // An entry that never came back in a usable form is recorded, and its scope goes to targeted repair.
  const rejected = [...pending.values()].filter((x) => !r.items.some((i) => (x.key === i.key && x.requirementIds.every((q) => i.requirementIds.includes(q))) || titleSimilarity(i.title, x.title) >= DUPLICATE_AT)).map(({ raw: _raw, ...x }) => x);
  diag.rejectedItems.push(...rejected.map((x) => ({ epicKey: epic.key, title: trunc(x.title, 120), reason: x.reason, requirementIds: x.requirementIds })));
  return { items: r.items, detail, rejected, complete: r.complete };
}

// ───────────────────────── Tidy up: placement and duplicates ─────────────────────────

const SPECIFIC = /^(?:FR|BR|DEP)-/;

/** Moves an item to the one epic that owns everything specific it cites. Ambiguous cases are left alone. */
function placeItems(doc: PlanDoc): string[] {
  const notes: string[] = [];
  const epics = doc.initiative.children;
  for (const e of epics) for (const i of [...e.children]) {
    const cites = i.trace.requirements.filter((x) => SPECIFIC.test(x));
    if (!cites.length || cites.some((x) => e.trace.requirements.includes(x))) continue;
    const owners = epics.filter((x) => cites.every((c) => x.trace.requirements.includes(c)));
    if (owners.length !== 1) continue;
    e.children = e.children.filter((x) => x !== i);
    i.parentRef = owners[0].ref;
    i.domain = owners[0].domain;
    owners[0].children.push(i);
    notes.push(`${i.ref} was moved from ${e.ref} to ${owners[0].ref}, which owns ${cites.join(', ')}.`);
  }
  return notes;
}

/** Combines near-identical items across epics. Criteria, citations and distinct subtasks are kept; the reference is retired. */
function mergeDuplicates(doc: PlanDoc, version: number): string[] {
  const notes: string[] = [];
  for (let guard = 0; guard < 50; guard++) {
    const hit = duplicatePairs(doc, DUPLICATE_AT)[0];
    if (!hit) break;
    const epicOf = (i: WorkItem) => doc.initiative.children.find((e) => e.children.includes(i))!;
    const fit = (i: WorkItem) => [...hit.a.trace.requirements, ...hit.b.trace.requirements].filter((x) => epicOf(i).trace.requirements.includes(x)).length;
    const [keep, drop] = fit(hit.b) > fit(hit.a) ? [hit.b, hit.a] : [hit.a, hit.b];
    mergeInto(keep, { acceptanceCriteria: drop.acceptanceCriteria, requirementIds: drop.trace.requirements });
    for (const k of ['decisions', 'components', 'constraints'] as const) keep.trace[k] = [...new Set([...keep.trace[k], ...drop.trace[k]])];
    for (const c of drop.children) if (!keep.children.some((x) => titleSimilarity(x.title, c.title) >= DUPLICATE_AT)) { c.parentRef = keep.ref; keep.children.push(c); }
    if (keep.estimate && drop.estimate) keep.estimate = { ...keep.estimate, hoursLow: Math.max(keep.estimate.hoursLow, drop.estimate.hoursLow), hoursHigh: Math.max(keep.estimate.hoursHigh, drop.estimate.hoursHigh) };
    keep.storyPoints = Math.max(keep.storyPoints ?? 1, drop.storyPoints ?? 1);
    const from = epicOf(drop);
    from.children = from.children.filter((x) => x !== drop);
    const old = doc.dependencies;
    doc.dependencies = [];
    for (const d of old) addDependency(doc, d.from === drop.ref ? keep.ref : d.from, d.to === drop.ref ? keep.ref : d.to, d.type, d.reason, d.origin);
    doc.history.retired.push({ ref: drop.ref, uuid: drop.uuid, type: drop.type, title: drop.title, action: 'merged', version, into: [keep.ref], reason: 'Duplicate of the same planned work.' });
    notes.push(`${drop.ref} "${trunc(drop.title, 70)}" duplicated ${keep.ref} and was merged into it.`);
  }
  return notes;
}

const sameText = (a: string, b: string) => a.toLowerCase().replace(/[^a-z0-9]+/g, '') === b.toLowerCase().replace(/[^a-z0-9]+/g, '');
/** Adds scope to an item without touching what it already has. Returns whether anything new was added. */
function mergeInto(i: WorkItem, add: { acceptanceCriteria: string[]; requirementIds: string[] }): boolean {
  const fresh = add.acceptanceCriteria.map((x) => x.trim()).filter((x) => x && !i.acceptanceCriteria.some((y) => sameText(x, y)));
  i.acceptanceCriteria.push(...fresh);
  i.trace.requirements = [...new Set([...i.trace.requirements, ...add.requirementIds])];
  return fresh.length > 0;
}

// ───────────────────────── Coverage review and targeted repair ─────────────────────────

const coverageOf = (doc: PlanDoc): PlanCoverage => doc.traceability.coverage!;

/** Asks for a content review of requirements whose current work has not been reviewed yet. */
async function reviewCoverage(ctx: PlanGenContext, doc: PlanDoc, pass: number): Promise<void> {
  const { design } = ctx;
  type Saved = { requirementId: string; verdict: 'covered' | 'partial' | 'missing'; gap: string; unlinkedRef: string | null; evidence: string | null }[];
  const cov = coverageOf(doc);
  const cited = (id: string) => standardItems(doc).filter((i) => i.trace.requirements.includes(id));
  const due = () => activeRequirements(design)
    .map((r) => ({ r, cited: cited(r.id), candidates: [] as WorkItem[] }))
    .filter((x) => cov.reviews[x.r.id]?.signature !== workSignature(x.cited))
    .map((x) => ({ ...x, candidates: x.cited.length ? [] : candidatesFor(x.r, standardItems(doc), design) }))
    .filter((x) => x.cited.length || x.candidates.length);
  const apply = (found: Saved) => {
    for (const v of found) {
      const r = design.requirements.find((x) => x.id === v.requirementId)!;
      let verdict = v.verdict;
      if (v.unlinkedRef) {
        const item = standardItems(doc).find((i) => i.ref === v.unlinkedRef!.toUpperCase().replace(/^@/, ''));
        if (linkIsSupported(r, item, v.evidence)) {
          if (!item!.trace.requirements.includes(r.id)) item!.trace.requirements.push(r.id);
          if (verdict === 'missing') verdict = 'covered';
        }
      }
      // "Partial" without a stated gap cannot be acted on: leave the requirement to the rules.
      if (verdict !== 'covered' && !v.gap.trim()) continue;
      cov.reviews[r.id] = { verdict, gap: trunc(v.gap.trim(), 240), signature: workSignature(cited(r.id)) };
    }
  };
  let found = ctx.checkpoint.get<Saved>(CP.review(pass)) ?? [];
  apply(found);
  for (let attempt = 1; attempt <= 2; attempt++) {
    const seen = new Set(found.map((v) => v.requirementId));
    for (const batch of chunk(due().filter((x) => !seen.has(x.r.id)), REVIEW_BATCH)) {
      const ids = new Set(batch.map((x) => x.r.id));
      const r = await planRequest(callContext(ctx), { stage: 'coverage', purpose: `plan-coverage:${pass}`, name: 'coverage_review', schema: CoverageReviewOut, system: REVIEW_SYSTEM, user: reviewUser(batch), maxCompletionTokens: 1900, minCompletionTokens: 900, requirementIds: [...ids], attempt });
      const rows = (Array.isArray(r.data?.reviews) ? r.data!.reviews : []).flatMap((x) => { const p = CoverageReviewOut.shape.reviews.element.safeParse(x); return p.success && ids.delete(p.data.requirementId) ? [p.data] : []; });
      apply(rows);
      found = [...found, ...rows];
      ctx.checkpoint.set(CP.review(pass), found);
    }
  }
  const seen = new Set(found.map((v) => v.requirementId));
  cov.reviewCompleted = due().every((x) => seen.has(x.r.id));
  finalizePlan(doc, design);
}

function findGaps(doc: PlanDoc, design: DesignState, round: number): RepairGap[] {
  const cov = coverageOf(doc);
  const items = standardItems(doc);
  const byId = new Map(design.requirements.map((r) => [r.id, r]));
  const gaps: RepairGap[] = cov.rows.filter((r) => (r.status === 'partial' || r.status === 'missing') && r.priority !== 'could').map((r) => {
    const linked = items.filter((i) => i.trace.requirements.includes(r.id));
    return { id: r.id, statement: byId.get(r.id)!.statement, gap: r.gap ?? 'No work delivers this.', related: linked.length ? linked.slice(0, 5) : candidatesFor(byId.get(r.id)!, items, design, 3) };
  });
  for (const e of doc.initiative.children.filter((x) => cov.openEpics.includes(x.ref))) gaps.push({ id: e.ref, statement: `${e.title}. ${e.description}`, gap: 'No work item under this epic matches its objective.', related: e.children.slice(0, 4) });
  cov.rejectedItems.forEach((x, n) => gaps.push({ id: `WORK-${n + 1}`, statement: `${x.title}${x.requirementIds.length ? ` (${x.requirementIds.join(', ')})` : ''}`, gap: `This planned item could not be used: ${x.reason} Plan it again.`, related: [] }));
  if (round === 1) for (const g of lifecycleGaps(doc, design)) gaps.push({ id: `DELIVERY-${g.id}`, statement: g.need, gap: 'No planned work covers this delivery need.', related: [] });
  return gaps;
}

interface RepairResult { additions: { epicRef: string; item: ItemOut }[]; extensions: { ref: string; requirementIds: string[]; acceptanceCriteria: string[]; subtasks: ItemOut['subtasks'] }[] }

async function requestRepair(ctx: PlanGenContext, doc: PlanDoc, gaps: RepairGap[], round: number, continued = false): Promise<RepairResult> {
  const { design, diagnostics: diag } = ctx;
  const reqs = gaps.filter((g) => design.requirements.some((r) => r.id === g.id)).map((g) => g.id);
  const comps = [...new Set(gaps.flatMap((g) => g.related.flatMap((i) => i.trace.components)))].slice(0, 6);
  for (let level = 0; ; level++) {
    const brief = scopeBrief(design, ctx.designVersion, { requirementIds: reqs, componentIds: reqs.length ? [] : comps, decisionIds: [], maxChars: [5_200, 3_800, 2_600][level] });
    try {
      const r = await planRequest(callContext(ctx), { stage: 'repair', purpose: `plan-repair:${round}`, name: 'plan_repair', schema: RepairOut, system: PLANNER_SYSTEM, user: repairUser(brief, ctx.assumptions, doc.initiative.children, gaps), maxCompletionTokens: 4600, minCompletionTokens: level < 2 ? 3000 : 2200, requirementIds: reqs, attempt: continued ? 2 : 1 });
      const out: RepairResult = { additions: [], extensions: [] };
      const list = (k: string) => (Array.isArray(r.data?.[k]) ? (r.data![k] as Record<string, unknown>[]) : []);
      for (const a of list('additions')) {
        const n = normalizeItems([a?.item]);
        diag.normalizedFields.push(...n.fixes.map((f) => `repair ${f}`));
        diag.rejectedItems.push(...n.rejected.map((x) => ({ epicKey: String(a?.epicRef ?? ''), title: trunc(x.title, 120), reason: x.reason, requirementIds: x.requirementIds })));
        if (n.items[0]) out.additions.push({ epicRef: String(a.epicRef ?? '').toUpperCase().replace(/^@/, ''), item: n.items[0] });
      }
      for (const x of list('extensions')) {
        const p = RepairOut.shape.extensions.element.safeParse({ ...x, subtasks: Array.isArray(x?.subtasks) ? x.subtasks : [] });
        if (p.success) out.extensions.push({ ...p.data, ref: p.data.ref.toUpperCase().replace(/^@/, '') });
      }
      if (r.truncated && !continued) {
        // Keep the complete entries and ask once more, only for the gaps the cut-off reply did not reach.
        const got = new Set([...out.additions.flatMap((a) => a.item.requirementIds), ...out.extensions.flatMap((x) => x.requirementIds)]);
        const answered = out.additions.length + out.extensions.length;
        const rest = gaps.filter((g, n) => (reqs.includes(g.id) ? !got.has(g.id) : n >= answered));
        if (rest.length) {
          const more = await requestRepair(ctx, doc, rest, round, true);
          out.additions.push(...more.additions);
          out.extensions.push(...more.extensions);
        }
      }
      return out;
    } catch (e) {
      if (e instanceof LlmError && e.code === 'too-large' && level < 2) continue;
      throw e;
    }
  }
}

/** Merges repair output into the draft: existing items keep their reference, text and criteria; scope is only added. */
function applyRepair(ctx: PlanGenContext, doc: PlanDoc, rep: RepairResult, gaps: RepairGap[]): { added: string[]; modified: string[] } {
  const { design } = ctx;
  const alloc = RefAllocator.forDoc(doc);
  const byId = new Map(activeRequirements(design).map((r) => [r.id, r]));
  const asked = new Set(gaps.map((g) => g.id));
  const added: string[] = [];
  const modified: string[] = [];
  const epics = doc.initiative.children;
  const extend = (i: WorkItem, x: { requirementIds: string[]; acceptanceCriteria: string[]; subtasks: ItemOut['subtasks'] }) => {
    const text = terms([...x.acceptanceCriteria, ...x.subtasks.flatMap((s) => [s.title, s.description])].join(' '));
    // A citation is added only together with new scope that is about that requirement.
    const ids = x.requirementIds.filter((id) => asked.has(id) && byId.has(id) && shared(terms(byId.get(id)!.statement), text) > 0);
    const subs = x.subtasks.filter((s) => s.title.trim() && s.hoursHigh > 0 && !i.children.some((c) => titleSimilarity(c.title, s.title) >= DUPLICATE_AT));
    const news = x.acceptanceCriteria.some((a) => a.trim() && !i.acceptanceCriteria.some((y) => sameText(a, y)));
    if (!news && !subs.length) return;
    mergeInto(i, { acceptanceCriteria: x.acceptanceCriteria, requirementIds: ids });
    if (i.children.length) for (const s of subs) i.children.push(buildSubtask(ctx.planVersion, alloc, i, s, i.estimate?.confidence ?? 'medium'));
    else if (subs.length && i.estimate) {
      // The item is estimated as a whole: add the hours instead of replacing its estimate with the new part only.
      i.estimate = { ...i.estimate, hoursLow: i.estimate.hoursLow + subs.reduce((n, s) => n + Math.max(0.5, s.hoursLow), 0), hoursHigh: i.estimate.hoursHigh + subs.reduce((n, s) => n + Math.max(0.5, s.hoursHigh), 0) };
      i.description = `${i.description} Also includes: ${subs.map((s) => s.title.trim()).join('; ')}.`.trim();
    }
    i.updatedInVersion = ctx.planVersion;
    if (!added.includes(i.ref) && !modified.includes(i.ref)) modified.push(i.ref);
  };
  for (const x of rep.extensions) {
    const i = standardItems(doc).find((y) => y.ref === x.ref);
    if (i) extend(i, x);
  }
  for (const { epicRef, item } of rep.additions) {
    const clean = { ...item, requirementIds: item.requirementIds.filter((id) => byId.has(id)) };
    const twin = standardItems(doc).find((i) => workMode(i) === workMode(clean) && titleSimilarity(i.title, clean.title) >= DUPLICATE_AT);
    if (twin) { extend(twin, clean); continue; }
    const owner = epics.find((e) => e.ref === epicRef) ?? epics.find((e) => clean.requirementIds.some((id) => e.trace.requirements.includes(id))) ?? epics[epics.length - 1];
    const w = buildItem(ctx.planVersion, alloc, owner, clean);
    owner.children.push(w);
    added.push(w.ref);
  }
  return { added, modified };
}

/** Checks coverage and plans only what is missing, for at most MAX_REPAIR_ROUNDS rounds. Anything left stays visible. */
export async function closeGaps(ctx: PlanGenContext, doc: PlanDoc): Promise<{ added: string[]; modified: string[] }> {
  const { design, progress, checkpoint, diagnostics: diag } = ctx;
  const all = { added: [] as string[], modified: [] as string[] };
  const describe = () => { const c = coverageOf(doc); const act = c.rows.filter((r) => r.status !== 'excluded' && r.status !== 'superseded'); return `${act.filter((r) => r.status === 'covered').length} of ${act.length} requirements have the engineering work the checks look for`; };
  progress.stage('coverage', 'running');
  await reviewCoverage(ctx, doc, 0);
  progress.stage('coverage', 'done', describe());
  for (let round = 1; round <= MAX_REPAIR_ROUNDS; round++) {
    const gaps = findGaps(doc, design, round);
    if (!gaps.length) break;
    progress.stage('repair', 'running', `Round ${round} of at most ${MAX_REPAIR_ROUNDS}: planning ${gaps.length} missing item(s) of scope`);
    diag.repairRounds = round;
    for (const [n, batch] of chunk(gaps, REPAIR_BATCH).entries()) {
      let rep = checkpoint.get<RepairResult>(CP.repair(round, n));
      if (!rep) {
        rep = await requestRepair(ctx, doc, batch, round);
        checkpoint.set(CP.repair(round, n), rep);
      }
      const x = applyRepair(ctx, doc, rep, batch);
      all.added.push(...x.added);
      all.modified.push(...x.modified.filter((r) => !all.modified.includes(r)));
    }
    const cov = coverageOf(doc);
    cov.repairRounds = round;
    // A rejected item is settled once equivalent work exists or everything it was meant to deliver is covered.
    finalizePlan(doc, design);
    const ok = new Set(coverageOf(doc).rows.filter((r) => r.status === 'covered').map((r) => r.id));
    coverageOf(doc).rejectedItems = coverageOf(doc).rejectedItems.filter((x) => !standardItems(doc).some((i) => titleSimilarity(i.title, x.title) >= 0.6) && !(x.requirementIds.length && x.requirementIds.every((id) => ok.has(id))));
    await reviewCoverage(ctx, doc, round);
    const c = coverageOf(doc);
    const open = c.openRequirements.length + c.openEpics.length;
    progress.stage('repair', open ? (round === MAX_REPAIR_ROUNDS ? 'failed' : 'running') : 'done', `${all.added.length} item(s) added, ${all.modified.length} extended${open ? `; still open: ${[...c.openRequirements, ...c.openEpics].slice(0, 8).join(', ')}` : ''}`);
    progress.stage('coverage', 'done', describe());
  }
  const c = coverageOf(doc);
  diag.unresolved = [...c.openRequirements, ...c.openEpics, ...c.rejectedItems.map((x) => trunc(x.title, 80))];
  return all;
}

// ───────────────────────── Dependencies ─────────────────────────

/** Adds dependencies between epics. With `focus`, only links that involve those items are requested and accepted. */
async function planDependencies(ctx: PlanGenContext, doc: PlanDoc, hints: string, focus?: string[]): Promise<void> {
  const { checkpoint, progress } = ctx;
  type Dep = { from: string; to: string; type: 'blocks' | 'relates-to'; reason: string };
  let deps = checkpoint.get<Dep[]>(CP.deps);
  let cutOff = false;
  progress.stage('dependencies', 'running');
  if (!deps) {
    const lines: string[] = [];
    for (const ep of doc.initiative.children) for (const i of ep.children) lines.push(`${i.ref} [${ep.ref}] ${trunc(i.title, 64)}`);
    const shown = lines.slice(0, 220);
    const text = shown.join('\n') + (lines.length > shown.length ? `\n(${lines.length - shown.length} more items not listed)` : '');
    const r = await planRequest(callContext(ctx), { stage: 'dependencies', purpose: 'plan-dependencies', name: 'plan_dependencies', schema: DepsOut, system: PLANNER_SYSTEM, user: depsUser(doc.source.product, text, hints, focus), maxCompletionTokens: 2600, minCompletionTokens: 1000, requirementIds: [] });
    cutOff = r.truncated;
    deps = (Array.isArray(r.data?.dependencies) ? (r.data!.dependencies as Record<string, unknown>[]) : []).flatMap((d) => {
      const t = String(d?.type ?? '').toLowerCase().replace(/[\s_]+/g, '-');
      const [a, b] = [d?.from, d?.to].map((x) => String(x ?? '').toUpperCase().replace(/^@/, ''));
      const reason = String(d?.reason ?? '');
      if (t === 'blocks' || t === 'relates-to') return [{ from: a, to: b, type: t, reason } as Dep];
      if (t === 'depends-on' || t === 'is-blocked-by' || t === 'blocked-by') return [{ from: b, to: a, type: 'blocks', reason } as Dep];
      return [];
    });
    checkpoint.set(CP.deps, deps);
  }
  let dropped = 0;
  for (const d of deps) {
    if (focus && !focus.includes(d.from) && !focus.includes(d.to)) continue;
    if (addDependency(doc, d.from, d.to, d.type, d.reason, 'ai')) dropped++;
  }
  if (dropped) doc.history.planningNotes.push(`${dropped} suggested dependency link(s) were discarded because they referenced unknown items, duplicated the hierarchy or would have created a cycle.`);
  if (cutOff) doc.history.planningNotes.push('The dependency list reached the output limit; links after that point were not suggested.');
  progress.stage('dependencies', 'done', `${doc.dependencies.length} dependencies${dropped ? ` (${dropped} invalid or circular suggestion(s) discarded)` : ''}`);
}

function finish(ctx: PlanGenContext, doc: PlanDoc): PlanDoc {
  ctx.progress.stage('assemble', 'running');
  finalizePlan(doc, ctx.design);
  if (doc.validation.errors.length) throw new LlmError('invalid-output', `The generated plan failed validation: ${doc.validation.errors.slice(0, 3).join(' ')}`);
  ctx.diagnostics.finalStatus = coverageOf(doc).status;
  const s = doc.summary;
  ctx.progress.stage('assemble', 'done', `${s.counts.epic} epics · ${s.counts.story + s.counts.task + s.counts.bug} stories and tasks · ${s.counts.subtask} subtasks · ${s.storyPoints} SP · ~${doc.schedule.delivery.sprintsExpected} sprints`);
  return doc;
}

// ───────────────────────── Entry points ─────────────────────────

/** Runs the model stages (resuming from checkpoints) and returns the assembled, finalised plan document. */
export async function generatePlan(ctx: PlanGenContext): Promise<PlanDoc> {
  const { design, progress, checkpoint } = ctx;

  // 1. Scope (deterministic, no model call).
  progress.stage('context', 'running');
  const active = activeRequirements(design);
  const skipped = design.requirements.length - active.length;
  progress.stage('context', 'done', `${active.length} active requirements${skipped ? ` (${skipped} superseded or out of scope)` : ''}, ${design.architecture.components.length} components, ${design.decisions.length} decisions from approved v${ctx.designVersion}`);

  // 2. Compact outline with an owner for every mandatory requirement, then the initiative and milestones.
  progress.stage('epics', 'running');
  const { epics, notes } = await planOutline(ctx);
  progress.setEpics(epics.map((e) => ({ key: e.key, title: e.title })));
  const charter = await planCharter(ctx, epics);
  progress.stage('epics', 'done', `${epics.length} epics; every must-have requirement has an owner`);

  // 3. Work items: one small request per epic, or per part of an epic that owns many requirements.
  const results = new Map<string, ItemsResult[]>();
  for (const e of epics) {
    const parts = e.requirementIds.length ? chunk(e.requirementIds, REQS_PER_BATCH) : [[]];
    const done: ItemsResult[] = [];
    results.set(e.key, done);
    const taken = new Set<string>();
    for (const [n, part] of parts.entries()) {
      let r = checkpoint.get<ItemsResult>(CP.items(e.key, n));
      if (!r) {
        progress.stage(epicStageId(e.key), 'running', parts.length > 1 ? `${e.title} (part ${n + 1} of ${parts.length})` : e.title);
        const planned = [...results].flatMap(([k, rs]) => rs.flatMap((x) => x.items.map((item) => ({ epic: k, item }))));
        r = await planItems(ctx, e, part, n, parts, epics, charter.toolingAssumptions, planned, taken);
        checkpoint.set(CP.items(e.key, n), r);
      }
      r.items.forEach((i) => taken.add(i.key));
      done.push(r);
    }
    const count = done.reduce((n, r) => n + r.items.length, 0);
    const rejected = done.reduce((n, r) => n + r.rejected.length, 0);
    progress.stage(epicStageId(e.key), 'done', `${count} items${rejected ? `; ${rejected} unusable item(s) sent to repair` : ''}`);
    if (done.some((r) => !r.complete)) notes.push(`Work items for "${trunc(e.title, 60)}" reached the output limit; the coverage check decides what is still missing.`);
  }
  if (![...results.values()].some((rs) => rs.some((r) => r.items.length))) throw new LlmError('invalid-output', 'The model did not return any usable work items.');

  // 4. Assemble (identifiers are deterministic for the same checkpoints), correct placement and duplicates.
  const full: EpicsOut = {
    ...charter,
    epics: epics.map((e) => {
      const d = results.get(e.key)!.find((r) => r.detail)?.detail;
      return { key: e.key, title: e.title, domain: e.domain, description: d?.description || e.objective, expectedOutcome: d?.expectedOutcome || e.objective, acceptanceCriteria: d?.acceptanceCriteria.length ? d.acceptanceCriteria : ['Every work item in this epic meets its acceptance criteria.'], priority: d?.priority ?? 'high', requirementIds: e.requirementIds, decisionIds: e.decisionIds, componentIds: e.componentIds, basis: e.requirementIds.length ? 'requirement' : 'architecture' };
    }),
  };
  const doc = assemble(ctx, full, (k) => results.get(k)!.flatMap((r) => r.items));
  doc.traceability = { coverage: { reviews: {}, repairRounds: 0, reviewCompleted: false, rejectedItems: [...results.values()].flat().flatMap((r) => r.rejected).map((x) => ({ title: x.title, reason: x.reason, requirementIds: x.requirementIds })) } } as unknown as PlanDoc['traceability'];
  doc.history.planningNotes.push(...notes, ...placeItems(doc), ...mergeDuplicates(doc, ctx.planVersion));
  finalizePlan(doc, design);

  // 5–6. Coverage, bounded repair, then dependencies over the complete backlog.
  await closeGaps(ctx, doc);
  const ref = new Map(epics.map((e, i) => [e.key, doc.initiative.children[i]?.ref]));
  await planDependencies(ctx, doc, epics.filter((e) => e.dependsOn.length).map((e) => `${ref.get(e.key)} after ${e.dependsOn.map((k) => ref.get(k)).join(', ')}`).join('; '));
  return finish(ctx, doc);
}

/** Plans only the missing work of an existing plan. Returns a new draft; the given document is not modified. */
export async function repairPlan(ctx: PlanGenContext, current: PlanDoc): Promise<{ doc: PlanDoc; added: string[]; modified: string[] }> {
  const doc = structuredClone(current);
  const now = new Date().toISOString();
  Object.assign(doc, { planVersion: ctx.planVersion, createdAt: now, status: 'draft', assumptions: ctx.assumptions, source: { ...doc.source, engineeringPlanFile: planFileName(doc.source.product, ctx.planVersion) } });
  doc.traceability = { ...doc.traceability, coverage: { ...evaluateCoverage(doc, ctx.design, doc.traceability.coverage), repairRounds: 0 } };
  finalizePlan(doc, ctx.design);
  const { added, modified } = await closeGaps(ctx, doc);
  if (added.length) await planDependencies(ctx, doc, '', added);
  else ctx.progress.stage('dependencies', 'skipped', 'No new work items');
  return { doc: finish(ctx, doc), added, modified };
}

// ───────────────────────── Assembly ─────────────────────────

const itemBase = (v: number) => ({ implementationNotes: null, externalWait: null, sprint: null, sprintEnd: null, bugEvidence: null, origin: 'ai' as const, createdInVersion: v, updatedInVersion: v, rollup: { storyPoints: 0, hoursLow: 0, hoursHigh: 0, countedFrom: 'own-estimate' as const } });

function buildSubtask(v: number, alloc: RefAllocator, parent: WorkItem, s: ItemOut['subtasks'][number], confidence: ItemOut['confidence']): WorkItem {
  const sl = Math.max(0.5, s.hoursLow);
  return {
    ...itemBase(v),
    uuid: newUuid(),
    ref: alloc.next('subtask'),
    type: 'subtask',
    parentRef: parent.ref,
    title: s.title.trim(),
    description: s.description.trim(),
    expectedOutcome: '',
    acceptanceCriteria: [],
    priority: parent.priority,
    role: s.role?.trim() || parent.role,
    domain: parent.domain,
    storyPoints: null,
    estimate: { hoursLow: sl, hoursHigh: Math.max(sl, s.hoursHigh), confidence, rationale: 'Subtask estimate; rolls up into the parent item.' },
    labels: [],
    trace: { requirements: [], decisions: [], components: parent.trace.components.slice(0, 3), constraints: [], basis: parent.trace.basis },
    children: [],
  };
}

function buildItem(v: number, alloc: RefAllocator, epic: WorkItem, i: ItemOut): WorkItem {
  const hl = Math.max(0.5, i.hoursLow);
  const item: WorkItem = {
    ...itemBase(v),
    uuid: newUuid(),
    ref: alloc.next(i.type),
    type: i.type,
    parentRef: epic.ref,
    title: i.title.trim(),
    description: i.description.trim(),
    expectedOutcome: i.expectedOutcome.trim(),
    acceptanceCriteria: i.acceptanceCriteria.map((x) => x.trim()).filter(Boolean),
    implementationNotes: i.implementationNotes?.trim() || null,
    priority: i.priority,
    role: i.role.trim() || 'Backend Engineer',
    domain: epic.domain,
    storyPoints: snapFib(i.storyPoints),
    estimate: { hoursLow: hl, hoursHigh: Math.max(hl, i.hoursHigh), confidence: i.confidence, rationale: i.estimateRationale.trim() },
    externalWait: i.externalWaitDays && i.externalWaitDays > 0 ? { days: Math.round(i.externalWaitDays), reason: (i.externalWaitReason ?? 'External lead time').trim() } : null,
    labels: [...new Set(i.labels.map((l) => l.toLowerCase().trim().replace(/\s+/g, '-')).filter(Boolean))].slice(0, 6),
    trace: { requirements: [...i.requirementIds], decisions: [...i.decisionIds], components: [...i.componentIds], constraints: [], basis: i.basis },
    children: [],
  };
  for (const s of i.subtasks) item.children.push(buildSubtask(v, alloc, item, s, i.confidence));
  return item;
}

/** Builds the nested plan from the model's epic and item outputs: identifiers, hierarchy and within-epic dependencies. */
export function assemble(ctx: Pick<PlanGenContext, 'design' | 'designVersion' | 'designApprovedAt' | 'designFingerprint' | 'prd' | 'projectId' | 'planId' | 'planVersion' | 'assumptions' | 'idCounters' | 'retired' | 'llm'>, epics: EpicsOut, itemsOf: (epicKey: string) => ItemOut[]): PlanDoc {
  const product = ctx.design.analysis.productName || ctx.prd.title;
  const counters = { ...ctx.idCounters };
  const alloc = new RefAllocator(counters, ctx.retired.map((r) => r.ref));
  const v = ctx.planVersion;
  const base = itemBase(v);
  const ini = epics.initiative;
  const initiative: WorkItem = {
    ...base,
    uuid: newUuid(),
    ref: alloc.next('initiative'),
    type: 'initiative',
    parentRef: null,
    title: ini.title || `${product}`,
    description: `${ini.description}${ini.scope.length ? ` Scope: ${ini.scope.join('; ')}.` : ''}`.trim(),
    expectedOutcome: ini.businessObjective,
    acceptanceCriteria: ini.outcomes,
    priority: 'highest',
    role: 'Tech Lead',
    domain: null,
    storyPoints: null,
    estimate: null,
    labels: [],
    trace: { requirements: [], decisions: ctx.design.decisions.map((d) => d.id), components: [], constraints: ctx.design.constraints.map((c) => c.id), basis: 'architecture' },
    children: [],
  };
  const keyToRef = new Map<string, string>();
  const deps: { from: string; to: string }[] = [];
  for (const e of epics.epics) {
    const epic: WorkItem = {
      ...base,
      uuid: newUuid(),
      ref: alloc.next('epic'),
      type: 'epic',
      parentRef: initiative.ref,
      title: e.title,
      description: e.description,
      expectedOutcome: e.expectedOutcome,
      acceptanceCriteria: e.acceptanceCriteria,
      priority: e.priority,
      role: 'Tech Lead',
      domain: e.domain,
      storyPoints: null,
      estimate: null,
      labels: [e.domain],
      trace: { requirements: [...e.requirementIds], decisions: [...e.decisionIds], components: [...e.componentIds], constraints: [], basis: e.basis },
      children: [],
    };
    keyToRef.set(e.key, epic.ref);
    const local = new Map<string, string>();
    for (const i of itemsOf(e.key)) {
      const item = buildItem(v, alloc, epic, i);
      local.set(i.key, item.ref);
      epic.children.push(item);
    }
    for (const i of itemsOf(e.key)) for (const b of i.blockedBy) {
      const from = local.get(b);
      const to = local.get(i.key);
      if (from && to && from !== to) deps.push({ from, to });
    }
    initiative.children.push(epic);
  }
  const now = new Date().toISOString();
  const mock = /mock|scripted/i.test(ctx.llm.provider);
  const doc: PlanDoc = {
    schemaVersion: PLAN_SCHEMA_VERSION,
    kind: 'traceforge.engineering-plan',
    projectId: ctx.projectId,
    planId: ctx.planId,
    planVersion: v,
    status: 'draft',
    createdAt: now,
    generatedBy: { provider: ctx.llm.provider, model: ctx.llm.model, mode: mock ? 'mock' : 'ai' },
    source: {
      product,
      designVersion: ctx.designVersion,
      designApprovedAt: ctx.designApprovedAt,
      designFingerprint: ctx.designFingerprint,
      prd: ctx.prd,
      approvedDesignPdf: designPdfName(product, ctx.designVersion),
      engineeringPlanFile: planFileName(product, v),
    },
    hierarchy: {
      levels: ['initiative', 'epic', 'story | task | bug', 'subtask'],
      jiraIssueTypes: { initiative: 'Initiative', epic: 'Epic', story: 'Story', task: 'Task', bug: 'Bug', subtask: 'Sub-task' },
      referenceNote: `References such as ${REF_PREFIX.task}-001 are stable local identifiers, not Jira issue keys. Each item's uuid is its immutable identity for mapping to Jira issues when the plan is published.`,
    },
    assumptions: { ...ctx.assumptions, tooling: [...new Set([...ctx.assumptions.tooling, ...epics.toolingAssumptions])] },
    initiative,
    dependencies: [],
    schedule: { milestones: epics.milestones.map((m, i) => ({ id: `MS-${i + 1}`, name: m.name, description: m.description, epicRefs: m.epicKeys.map((k) => keyToRef.get(k)).filter((x): x is string => !!x), sprint: null, date: null })) } as PlanDoc['schedule'],
    summary: {} as PlanDoc['summary'],
    traceability: {} as PlanDoc['traceability'],
    validation: { errors: [], warnings: [] },
    history: { idCounters: counters, retired: [...ctx.retired], planningNotes: epics.planningNotes.slice(0, 6) },
  };
  // Within-epic dependencies: drop any that would form a cycle (reported, never silently resolved).
  let cyc = 0;
  for (const d of deps) {
    if (wouldCycle(doc.dependencies, d.from, d.to)) { cyc++; continue; }
    addDependency(doc, d.from, d.to, 'blocks', 'Prerequisite within the epic.', 'ai');
  }
  if (cyc) doc.history.planningNotes.push(`${cyc} circular within-epic prerequisite(s) were discarded.`);
  return doc;
}

/** Honest pre-generation estimate of model usage (not a measurement). */
export function estimatePlanUsage(design: DesignState): { requests: [number, number]; tokens: [number, number]; minutes: [number, number] } {
  const c = design.architecture.components.length;
  const reqs = activeRequirements(design).length;
  const epicsLow = Math.min(13, Math.max(4, Math.round(3 + c / 4)));
  const epicsHigh = Math.min(16, epicsLow + 4);
  const review = Math.max(1, Math.ceil(reqs / REVIEW_BATCH));
  // outline, charter and dependencies; items per epic; coverage review; then up to two repair rounds with re-checks.
  const req: [number, number] = [3 + epicsLow + review, 5 + Math.ceil(epicsHigh * 1.2) + review * 2 + 4];
  return { requests: req, tokens: [req[0] * 5200, req[1] * 6300], minutes: [Math.ceil((req[0] * 5200) / 8000), Math.ceil((req[1] * 6300) / 8000) + 1] };
}
