import type { DesignState } from '../schemas';
import { allItems, ancestors, indexPlan, newUuid, RefAllocator, resizeTeam, walk, wouldCycle } from './compute';
import {
  FIBONACCI,
  STANDARD_TYPES,
  allowedParent,
  type AssumptionPatch,
  type Dependency,
  type FieldPatch,
  type ItemSpec,
  type PlanDoc,
  type PlanOp,
  type WiType,
  type WorkItem,
} from './types';

/**
 * Allowlisted engineering-plan operations. The model proposes operations; this module validates and applies them to
 * a COPY of the plan. Problems are returned (never thrown) so the caller can ask the model for one correction, or
 * keep the previous valid plan. Identifiers come from the allocator only; deleted identifiers are retired, not reused.
 */

export interface OpContext {
  version: number;
  userText: string;
  alloc: RefAllocator;
  origin: 'ai' | 'user';
}

export interface OpResult {
  added: string[];
  modified: string[];
  removed: string[];
  notes: string[];
  problems: string[];
  applied: string[];
}

export function snapFib(n: number | null | undefined): number {
  const v = Number(n);
  if (!Number.isFinite(v) || v <= 0) return 1;
  return [...FIBONACCI].reduce((best, f) => (Math.abs(f - v) < Math.abs(best - v) ? f : best), 1 as number);
}

const clean = (s: string | null | undefined, max = 2000) => String(s ?? '').replace(/\s+/g, ' ').trim().slice(0, max);
const cleanList = (xs: string[] | null | undefined, max = 8) => [...new Set((xs ?? []).map((x) => clean(x, 400)).filter(Boolean))].slice(0, max);

function hours(low: number | null | undefined, high: number | null | undefined): { low: number; high: number } | null {
  if (low === null || low === undefined || high === null || high === undefined) return null;
  const l = Math.max(0, Number(low));
  const h = Math.max(l, Number(high));
  if (!Number.isFinite(l) || !Number.isFinite(h) || h <= 0) return null;
  return { low: Math.round(l * 10) / 10, high: Math.round(h * 10) / 10 };
}

/** Builds a work item (and its subtasks) from a specification. Returns problems instead of inventing missing estimates. */
export function itemFromSpec(spec: ItemSpec, parent: WorkItem, ctx: OpContext, problems: string[], bugEvidence: string | null = null): WorkItem | null {
  const type = spec.type as WiType;
  if (!allowedParent(type, parent.type)) {
    problems.push(`A ${type} cannot be placed under ${parent.ref} (${parent.type}).`);
    return null;
  }
  const standard = STANDARD_TYPES.includes(type);
  const h = hours(spec.hoursLow, spec.hoursHigh);
  const subtasks = standard ? spec.subtasks ?? [] : [];
  if ((standard && !h && !subtasks.length) || (type === 'subtask' && !h)) {
    problems.push(`"${clean(spec.title, 80)}" needs an hour estimate (hoursLow and hoursHigh).`);
    return null;
  }
  if (type === 'bug' && !bugEvidence) {
    problems.push('Bugs are created only for an actual existing defect described by the user; use a task for planned work.');
    return null;
  }
  const ref = ctx.alloc.next(type);
  const item: WorkItem = {
    uuid: newUuid(),
    ref,
    type,
    parentRef: parent.ref,
    title: clean(spec.title, 160),
    description: clean(spec.description),
    expectedOutcome: clean(spec.expectedOutcome, 400),
    acceptanceCriteria: cleanList(spec.acceptanceCriteria),
    implementationNotes: spec.implementationNotes ? clean(spec.implementationNotes, 800) : null,
    priority: spec.priority,
    role: clean(spec.role, 60) || parent.role || 'Backend Engineer',
    domain: spec.domain ?? parent.domain ?? null,
    storyPoints: standard ? snapFib(spec.storyPoints ?? 3) : null,
    estimate: h ? { hoursLow: h.low, hoursHigh: h.high, confidence: spec.confidence ?? 'medium', rationale: clean(spec.estimateRationale, 400) || 'Estimated by the AI Architect.' } : null,
    rollup: { storyPoints: 0, hoursLow: 0, hoursHigh: 0, countedFrom: 'own-estimate' },
    externalWait: null,
    sprint: null,
    sprintEnd: null,
    labels: cleanList(spec.labels, 6).map((l) => l.toLowerCase().replace(/\s+/g, '-')),
    trace: { requirements: cleanList(spec.requirementIds, 12), decisions: cleanList(spec.decisionIds, 8), components: cleanList(spec.componentIds, 8), constraints: [], basis: spec.basis },
    bugEvidence: type === 'bug' ? bugEvidence : null,
    origin: ctx.origin,
    createdInVersion: ctx.version,
    updatedInVersion: ctx.version,
    children: [],
  };
  for (const st of subtasks) {
    const sh = hours(st.hoursLow, st.hoursHigh);
    if (!sh) {
      problems.push(`Subtask "${clean(st.title, 80)}" needs an hour estimate.`);
      continue;
    }
    item.children.push({
      ...item,
      uuid: newUuid(),
      ref: ctx.alloc.next('subtask'),
      type: 'subtask',
      parentRef: ref,
      title: clean(st.title, 160),
      description: clean(st.description, 600),
      expectedOutcome: '',
      acceptanceCriteria: [],
      implementationNotes: null,
      role: clean(st.role, 60) || item.role,
      storyPoints: null,
      estimate: { hoursLow: sh.low, hoursHigh: sh.high, confidence: item.estimate?.confidence ?? 'medium', rationale: 'Subtask estimate; rolls up into the parent.' },
      labels: [],
      trace: { requirements: [], decisions: [], components: [...item.trace.components], constraints: [], basis: item.trace.basis },
      bugEvidence: null,
      children: [],
    });
  }
  return item;
}

function retire(doc: PlanDoc, it: WorkItem, action: 'removed' | 'merged' | 'split', version: number, into: string[], reason: string) {
  walk(it, (x) => {
    doc.history.retired.push({ ref: x.ref, uuid: x.uuid, type: x.type, title: x.title, action: x === it ? action : 'removed', version, into: x === it ? into : [], reason: x === it ? reason : `Removed with ${it.ref}.` });
  });
}

function detach(doc: PlanDoc, ref: string): { item: WorkItem; parent: WorkItem; index: number } | null {
  const idx = indexPlan(doc);
  const item = idx.byRef.get(ref);
  const parent = idx.parent.get(ref);
  if (!item || !parent) return null;
  const index = parent.children.indexOf(item);
  parent.children.splice(index, 1);
  return { item, parent, index };
}

function nextDepId(doc: PlanDoc): string {
  const n = (doc.history.idCounters.DEP ?? 0) + 1;
  doc.history.idCounters.DEP = n;
  return `DEP-${String(n).padStart(3, '0')}`;
}

export function addDependency(doc: PlanDoc, from: string, to: string, type: Dependency['type'], reason: string, origin: 'ai' | 'user'): string | null {
  const idx = indexPlan(doc);
  const f = idx.byRef.get(from);
  const t = idx.byRef.get(to);
  if (!f || !t) return `Dependency ${from} → ${to} references a work item that does not exist.`;
  if (from === to) return `${from} cannot depend on itself.`;
  if (f.type === 'initiative' || t.type === 'initiative') return 'The initiative cannot take part in dependencies.';
  if (type === 'blocks' && (ancestors(idx, to).includes(from) || ancestors(idx, from).includes(to))) return `${from} and ${to} are parent and child; the hierarchy already orders them.`;
  const dup = doc.dependencies.some((d) => d.type === type && ((d.from === from && d.to === to) || (type === 'relates-to' && d.from === to && d.to === from)));
  if (dup) return null;
  if (type === 'blocks' && wouldCycle(doc.dependencies, from, to)) return `${from} blocks ${to} would create a circular dependency.`;
  doc.dependencies.push({ id: nextDepId(doc), type, from, to, fromUuid: f.uuid, toUuid: t.uuid, reason: clean(reason, 300), origin });
  return null;
}

function applyPatch(it: WorkItem, f: FieldPatch, ctx: OpContext, notes: string[], problems: string[]) {
  if (f.title) it.title = clean(f.title, 160);
  if (f.description) it.description = clean(f.description);
  if (f.expectedOutcome) it.expectedOutcome = clean(f.expectedOutcome, 400);
  if (f.acceptanceCriteria) it.acceptanceCriteria = cleanList(f.acceptanceCriteria);
  if (f.implementationNotes !== null && f.implementationNotes !== undefined) it.implementationNotes = clean(f.implementationNotes, 800) || null;
  if (f.priority) it.priority = f.priority;
  if (f.role) it.role = clean(f.role, 60);
  if (f.labels) it.labels = cleanList(f.labels, 6).map((l) => l.toLowerCase().replace(/\s+/g, '-'));
  if (f.requirementIds) it.trace.requirements = cleanList(f.requirementIds, 12);
  if (f.decisionIds) it.trace.decisions = cleanList(f.decisionIds, 8);
  if (f.componentIds) it.trace.components = cleanList(f.componentIds, 8);
  if (f.storyPoints !== null && f.storyPoints !== undefined) {
    if (!STANDARD_TYPES.includes(it.type)) problems.push(`${it.ref} is a ${it.type}; story points apply to stories, tasks and bugs only.`);
    else {
      const sp = snapFib(f.storyPoints);
      if (sp !== f.storyPoints) notes.push(`${it.ref}: ${f.storyPoints} points snapped to the Fibonacci value ${sp}.`);
      it.storyPoints = sp;
    }
  }
  const h = hours(f.hoursLow ?? it.estimate?.hoursLow, f.hoursHigh ?? it.estimate?.hoursHigh);
  if ((f.hoursLow !== null && f.hoursLow !== undefined) || (f.hoursHigh !== null && f.hoursHigh !== undefined)) {
    if (!h) problems.push(`${it.ref}: the hour range is invalid.`);
    else {
      it.estimate = { hoursLow: h.low, hoursHigh: h.high, confidence: f.confidence ?? it.estimate?.confidence ?? 'medium', rationale: f.estimateRationale ? clean(f.estimateRationale, 400) : it.estimate?.rationale ?? '' };
      if (it.children.length) notes.push(`${it.ref} has subtasks, so its effort total stays the sum of its subtasks; its own estimate is kept for reference.`);
    }
  } else if (it.estimate && (f.confidence || f.estimateRationale)) {
    it.estimate = { ...it.estimate, confidence: f.confidence ?? it.estimate.confidence, rationale: f.estimateRationale ? clean(f.estimateRationale, 400) : it.estimate.rationale };
  }
  it.updatedInVersion = ctx.version;
}

function applyAssumptions(doc: PlanDoc, a: AssumptionPatch, notes: string[], problems: string[]) {
  const cur = doc.assumptions;
  const next = { ...cur, team: cur.team.map((t) => ({ ...t })) };
  if (a.team && a.team.length) next.team = a.team.map((t) => ({ role: clean(t.role, 60), count: Math.max(0, Math.round(t.count)) })).filter((t) => t.role && t.count > 0);
  if (a.teamSize !== null && a.teamSize !== undefined) {
    if (!(a.teamSize >= 1 && a.teamSize <= 200)) problems.push('Team size must be between 1 and 200 engineers.');
    else if (!a.team) {
      const demand = new Map<string, number>();
      for (const r of doc.schedule?.roleLoad ?? []) demand.set(r.role, r.hours);
      next.team = resizeTeam(next.team, a.teamSize, demand);
    }
  }
  if (a.sprintWeeks !== null && a.sprintWeeks !== undefined) {
    if (!(a.sprintWeeks >= 1 && a.sprintWeeks <= 6)) problems.push('Sprint length must be 1–6 weeks.');
    else next.sprintWeeks = Math.round(a.sprintWeeks);
  }
  if (a.hoursPerDay !== null && a.hoursPerDay !== undefined) {
    if (!(a.hoursPerDay >= 1 && a.hoursPerDay <= 10)) problems.push('Focused hours per day must be 1–10.');
    else next.hoursPerDay = a.hoursPerDay;
  }
  if (a.utilization !== null && a.utilization !== undefined) {
    const u = a.utilization > 1 ? a.utilization / 100 : a.utilization;
    if (!(u >= 0.3 && u <= 1)) problems.push('Utilization must be between 30% and 100%.');
    else next.utilization = Math.round(u * 100) / 100;
  }
  if (a.startDate) {
    if (!/^\d{4}-\d{2}-\d{2}$/.test(a.startDate) || Number.isNaN(Date.parse(a.startDate))) problems.push('Start date must be an ISO date (YYYY-MM-DD).');
    else next.startDate = a.startDate;
  }
  if (a.velocity !== null && a.velocity !== undefined) {
    if (!(a.velocity > 0 && a.velocity < 10000)) problems.push('Velocity must be a positive number of story points per sprint.');
    else next.velocity = a.velocity;
  }
  next.source = 'user';
  const teamText = (t: typeof cur.team) => t.map((x) => `${x.count} ${x.role}`).join(', ');
  if (teamText(cur.team) !== teamText(next.team)) notes.push(`Team: ${teamText(cur.team)} → ${teamText(next.team)}.`);
  for (const k of ['sprintWeeks', 'hoursPerDay', 'utilization', 'startDate', 'velocity'] as const) if (cur[k] !== next[k]) notes.push(`${k}: ${cur[k] ?? '—'} → ${next[k] ?? '—'}.`);
  doc.assumptions = next;
}

const titleKey = (s: string) => s.toLowerCase().replace(/[^a-z0-9]+/g, ' ').trim();

/** Applies operations in order to `doc` (a working copy). The caller validates the result and persists it atomically. */
export function applyOps(doc: PlanDoc, ops: PlanOp[], ctx: OpContext): OpResult {
  const r: OpResult = { added: [], modified: [], removed: [], notes: [], problems: [], applied: [] };
  const bugEvidence = /\b(bug|defect|regression|broken|fails?|failing|error)\b/i.test(ctx.userText) ? `Reported by the user in conversation: "${clean(ctx.userText, 300)}"` : null;
  for (const op of ops) {
    const before = r.problems.length;
    const idx = indexPlan(doc);
    const get = (ref: string | null | undefined) => (ref ? idx.byRef.get(ref.replace(/^@/, '').toUpperCase()) : undefined);
    switch (op.op) {
      case 'add_item': {
        if (!op.item) { r.problems.push('add_item needs an item.'); break; }
        const parent = op.item.type === 'epic' ? doc.initiative : get(op.parentRef);
        if (!parent) { r.problems.push(`add_item: parent ${op.parentRef ?? '(missing)'} does not exist.`); break; }
        const dup = parent.children.find((c) => titleKey(c.title) === titleKey(op.item!.title));
        if (dup) { r.notes.push(`"${dup.title}" already exists as ${dup.ref}; not added again.`); break; }
        const it = itemFromSpec(op.item, parent, ctx, r.problems, bugEvidence);
        if (!it) break;
        const before = op.beforeRef ? parent.children.findIndex((c) => c.ref === op.beforeRef) : -1;
        if (before >= 0) parent.children.splice(before, 0, it);
        else parent.children.push(it);
        walk(it, (x) => r.added.push(x.ref));
        r.applied.push(`Added ${it.ref} under ${parent.ref}`);
        break;
      }
      case 'update_item': {
        const it = get(op.ref);
        if (!it || !op.fields) { r.problems.push(`update_item: ${op.ref ?? '(missing)'} does not exist or no fields were given.`); break; }
        applyPatch(it, op.fields, ctx, r.notes, r.problems);
        r.modified.push(it.ref);
        r.applied.push(`Updated ${it.ref}`);
        break;
      }
      case 'remove_item': {
        const it = get(op.ref);
        if (!it) { r.problems.push(`remove_item: ${op.ref ?? '(missing)'} does not exist.`); break; }
        if (it.type === 'initiative') { r.problems.push('The initiative cannot be removed.'); break; }
        const gone = new Set<string>();
        walk(it, (x) => gone.add(x.ref));
        const dropped = doc.dependencies.filter((d) => gone.has(d.from) || gone.has(d.to));
        doc.dependencies = doc.dependencies.filter((d) => !dropped.includes(d));
        for (const d of dropped) {
          const other = gone.has(d.from) ? d.to : d.from;
          if (!gone.has(other)) r.notes.push(`Dependency ${d.from} ${d.type === 'blocks' ? 'blocks' : 'relates to'} ${d.to} was removed with ${it.ref}.`);
        }
        detach(doc, it.ref);
        retire(doc, it, 'removed', ctx.version, [], clean(op.reason, 300) || 'Removed at the user’s request.');
        r.removed.push(...gone);
        r.applied.push(`Removed ${it.ref}${gone.size > 1 ? ` and ${gone.size - 1} child item(s)` : ''}`);
        break;
      }
      case 'split_item': {
        const it = get(op.ref);
        if (!it || !STANDARD_TYPES.concat(['subtask']).includes(it.type)) { r.problems.push(`split_item: ${op.ref ?? '(missing)'} must be an existing story, task, bug or subtask.`); break; }
        const parts = op.parts ?? [];
        if (parts.length < 2) { r.problems.push(`split_item: ${it.ref} needs at least two resulting items.`); break; }
        const parent = idx.parent.get(it.ref)!;
        const built: WorkItem[] = [];
        for (const p of parts) {
          const spec = { ...p, type: it.type === 'subtask' ? 'subtask' : p.type === 'story' || p.type === 'task' || p.type === 'bug' ? p.type : it.type } as ItemSpec;
          const x = itemFromSpec(spec, parent, ctx, r.problems, it.type === 'bug' ? it.bugEvidence : bugEvidence);
          if (!x) break;
          if (!x.trace.requirements.length && !x.trace.decisions.length && !x.trace.components.length) x.trace = { ...it.trace };
          x.domain = x.domain ?? it.domain;
          built.push(x);
        }
        if (built.length !== parts.length) break;
        // Scope preservation: existing subtasks move to the first part unless the parts define their own.
        if (it.children.length && built.every((b) => !b.children.length)) {
          for (const c of it.children) { c.parentRef = built[0].ref; built[0].children.push(c); }
          r.notes.push(`${it.ref}'s subtasks moved to ${built[0].ref}.`);
        } else if (it.children.length) {
          for (const c of it.children) retire(doc, c, 'split', ctx.version, built.map((b) => b.ref), `Replaced by the subtasks of ${built.map((b) => b.ref).join(', ')}.`);
          r.removed.push(...it.children.map((c) => c.ref));
        }
        const pos = parent.children.indexOf(it);
        parent.children.splice(pos, 1, ...built);
        const incoming = doc.dependencies.filter((d) => d.to === it.ref);
        const outgoing = doc.dependencies.filter((d) => d.from === it.ref);
        doc.dependencies = doc.dependencies.filter((d) => d.to !== it.ref && d.from !== it.ref);
        for (const b of built) {
          for (const d of incoming) addDependency(doc, d.from, b.ref, d.type, d.reason, d.origin);
          for (const d of outgoing) addDependency(doc, b.ref, d.to, d.type, d.reason, d.origin);
        }
        retire(doc, { ...it, children: [] }, 'split', ctx.version, built.map((b) => b.ref), clean(op.reason, 300) || 'Split into smaller items.');
        for (const b of built) walk(b, (x) => { if (x.createdInVersion === ctx.version) r.added.push(x.ref); });
        r.removed.push(it.ref);
        r.applied.push(`Split ${it.ref} into ${built.map((b) => b.ref).join(', ')}`);
        break;
      }
      case 'merge_items': {
        const keep = get(op.ref);
        const others = (op.refs ?? []).map((x) => get(x)).filter((x): x is WorkItem => !!x && x !== keep);
        const missing = (op.refs ?? []).filter((x) => !get(x));
        if (!keep || !others.length || missing.length) { r.problems.push(`merge_items needs an existing target item (ref) and at least one other existing item (refs)${missing.length ? `; ${missing.join(', ')} not found` : ''}.`); break; }
        const level = (x: WorkItem) => (STANDARD_TYPES.includes(x.type) ? 'standard' : x.type);
        if (keep.type === 'initiative' || !others.every((o) => level(o) === level(keep))) { r.problems.push('Only items at the same level can be merged (stories/tasks/bugs together, subtasks together, or epics together).'); break; }
        if (others.some((o) => ancestors(idx, keep.ref).includes(o.ref) || ancestors(idx, o.ref).includes(keep.ref))) { r.problems.push('An item cannot be merged with its own parent or child.'); break; }
        const all = [keep, ...others];
        if (op.item) {
          keep.title = clean(op.item.title, 160) || keep.title;
          keep.description = clean(op.item.description) || keep.description;
          keep.expectedOutcome = clean(op.item.expectedOutcome, 400) || keep.expectedOutcome;
          if (op.item.implementationNotes) keep.implementationNotes = clean(op.item.implementationNotes, 800);
        } else keep.description = `${keep.description} Also covers: ${others.map((o) => o.title).join('; ')}.`.trim();
        const acs: string[] = [];
        for (const a of [...(op.item?.acceptanceCriteria ?? []), ...all.flatMap((x) => x.acceptanceCriteria)]) if (!acs.some((y) => titleKey(y) === titleKey(a))) acs.push(clean(a, 400));
        keep.acceptanceCriteria = acs.slice(0, 8);
        if (STANDARD_TYPES.includes(keep.type)) keep.storyPoints = snapFib(op.item?.storyPoints ?? all.reduce((s, x) => s + (x.storyPoints ?? 0), 0));
        const ownH = all.filter((x) => !x.children.length && x.estimate);
        const h = hours(op.item?.hoursLow ?? ownH.reduce((s, x) => s + x.estimate!.hoursLow, 0), op.item?.hoursHigh ?? ownH.reduce((s, x) => s + x.estimate!.hoursHigh, 0));
        if (h) keep.estimate = { hoursLow: h.low, hoursHigh: h.high, confidence: keep.estimate?.confidence ?? 'medium', rationale: op.item?.estimateRationale ? clean(op.item.estimateRationale, 400) : `Combined estimate of ${all.map((x) => x.ref).join(' and ')}.` };
        for (const k of ['requirements', 'decisions', 'components', 'constraints'] as const) keep.trace[k] = [...new Set(all.flatMap((x) => x.trace[k]))];
        if (keep.trace.basis === 'engineering-practice') keep.trace.basis = others.find((o) => o.trace.basis !== 'engineering-practice')?.trace.basis ?? keep.trace.basis;
        keep.labels = [...new Set(all.flatMap((x) => x.labels))].slice(0, 8);
        keep.priority = all.map((x) => x.priority).sort((a, b) => ['highest', 'high', 'medium', 'low'].indexOf(a) - ['highest', 'high', 'medium', 'low'].indexOf(b))[0];
        for (const o of others) {
          for (const c of o.children) { c.parentRef = keep.ref; keep.children.push(c); }
          o.children = [];
          detach(doc, o.ref);
          for (const d of doc.dependencies) {
            if (d.from === o.ref) d.from = keep.ref;
            if (d.to === o.ref) d.to = keep.ref;
          }
          retire(doc, o, 'merged', ctx.version, [keep.ref], clean(op.reason, 300) || `Merged into ${keep.ref}.`);
          r.removed.push(o.ref);
        }
        // Resolve dependencies after re-pointing: drop self-links, duplicates and links to the item's own children.
        const after = indexPlan(doc);
        const seen = new Set<string>();
        doc.dependencies = doc.dependencies.filter((d) => {
          const k = `${d.type}|${d.from}|${d.to}`;
          if (d.from === d.to || seen.has(k)) return false;
          if (d.type === 'blocks' && (ancestors(after, d.to).includes(d.from) || ancestors(after, d.from).includes(d.to))) return false;
          seen.add(k);
          return true;
        });
        keep.updatedInVersion = ctx.version;
        r.modified.push(keep.ref);
        r.applied.push(`Merged ${others.map((o) => o.ref).join(', ')} into ${keep.ref}`);
        break;
      }
      case 'move_item': {
        const it = get(op.ref);
        const parent = op.parentRef ? get(op.parentRef) : it ? idx.parent.get(it.ref) ?? undefined : undefined;
        if (!it || !parent) { r.problems.push(`move_item: ${!it ? op.ref : op.parentRef} does not exist.`); break; }
        if (!allowedParent(it.type, parent.type)) { r.problems.push(`${it.ref} (${it.type}) cannot be moved under ${parent.ref} (${parent.type}).`); break; }
        if (parent === it || ancestors(idx, parent.ref).includes(it.ref)) { r.problems.push(`${it.ref} cannot be moved inside itself.`); break; }
        detach(doc, it.ref);
        const at = op.beforeRef ? parent.children.findIndex((c) => c.ref === op.beforeRef?.toUpperCase().replace(/^@/, '')) : -1;
        if (at >= 0) parent.children.splice(at, 0, it);
        else parent.children.push(it);
        it.parentRef = parent.ref;
        // A blocking link between an item and its new ancestor is redundant with the hierarchy; drop it.
        const nidx = indexPlan(doc);
        const before = doc.dependencies.length;
        doc.dependencies = doc.dependencies.filter((d) => !(d.type === 'blocks' && (ancestors(nidx, d.to).includes(d.from) || ancestors(nidx, d.from).includes(d.to))));
        if (doc.dependencies.length < before) r.notes.push(`Dependencies made redundant by the new hierarchy were removed.`);
        it.updatedInVersion = ctx.version;
        r.modified.push(it.ref);
        r.applied.push(`Moved ${it.ref} to ${parent.ref}`);
        break;
      }
      case 'add_dependency': {
        let from = op.from?.toUpperCase().replace(/^@/, '') ?? '';
        let to = op.to?.toUpperCase().replace(/^@/, '') ?? '';
        const t = op.dependencyType ?? 'blocks';
        if (t === 'is-blocked-by' || t === 'depends-on') [from, to] = [to, from];
        const err = addDependency(doc, from, to, t === 'relates-to' ? 'relates-to' : 'blocks', op.reason, ctx.origin);
        if (err) r.problems.push(err);
        else { r.modified.push(t === 'relates-to' ? from : to); r.applied.push(`${from} ${t === 'relates-to' ? 'relates to' : 'blocks'} ${to}`); }
        break;
      }
      case 'remove_dependency': {
        const a = op.from?.toUpperCase().replace(/^@/, '');
        const b = op.to?.toUpperCase().replace(/^@/, '');
        const n = doc.dependencies.length;
        doc.dependencies = doc.dependencies.filter((d) => !((d.from === a && d.to === b) || (d.from === b && d.to === a)));
        if (doc.dependencies.length === n) r.problems.push(`There is no dependency between ${a} and ${b}.`);
        else { r.modified.push(...[a, b].filter((x): x is string => !!x && !!idx.byRef.get(x))); r.applied.push(`Removed the dependency between ${a} and ${b}`); }
        break;
      }
      case 'set_assumptions': {
        if (!op.assumptions) { r.problems.push('set_assumptions needs assumptions.'); break; }
        applyAssumptions(doc, op.assumptions, r.notes, r.problems);
        r.applied.push('Updated planning assumptions');
        break;
      }
      default:
        r.problems.push(`Unsupported operation ${(op as { op: string }).op}.`);
    }
    if (r.problems.length > before) r.problems[r.problems.length - 1] = `[${op.op}] ${r.problems[r.problems.length - 1]}`;
  }
  const live = new Set(allItems(doc).map((i) => i.ref));
  r.added = [...new Set(r.added)].filter((x) => live.has(x));
  r.modified = [...new Set(r.modified)].filter((x) => live.has(x) && !r.added.includes(x));
  r.removed = [...new Set(r.removed)].filter((x) => !live.has(x));
  return r;
}

// ───────────────────────── Technology conflicts with the approved design ─────────────────────────

const TOOLS: { cat: string; name: string; re: RegExp }[] = [
  { cat: 'CI/CD', name: 'Jenkins', re: /\bjenkins\b/i },
  { cat: 'CI/CD', name: 'GitHub Actions', re: /\bgithub actions\b/i },
  { cat: 'CI/CD', name: 'GitLab CI', re: /\bgitlab[ -]?ci\b/i },
  { cat: 'CI/CD', name: 'Azure DevOps', re: /\bazure devops\b|\bazure pipelines\b/i },
  { cat: 'CI/CD', name: 'CircleCI', re: /\bcircle ?ci\b/i },
  { cat: 'CI/CD', name: 'Bitbucket Pipelines', re: /\bbitbucket pipelines\b/i },
  { cat: 'CI/CD', name: 'AWS CodePipeline', re: /\bcodepipeline\b/i },
  { cat: 'CI/CD', name: 'TeamCity', re: /\bteamcity\b/i },
  { cat: 'Source control', name: 'Bitbucket', re: /\bbitbucket\b(?! pipelines)/i },
  { cat: 'Source control', name: 'GitHub', re: /\bgithub\b(?! actions)/i },
  { cat: 'Source control', name: 'GitLab', re: /\bgitlab\b(?![ -]?ci)/i },
  { cat: 'Source control', name: 'Azure Repos', re: /\bazure repos\b/i },
  { cat: 'Infrastructure as code', name: 'Terraform', re: /\bterraform\b/i },
  { cat: 'Infrastructure as code', name: 'Pulumi', re: /\bpulumi\b/i },
  { cat: 'Infrastructure as code', name: 'Bicep', re: /\bbicep\b/i },
  { cat: 'Infrastructure as code', name: 'CloudFormation', re: /\bcloudformation\b/i },
  { cat: 'Infrastructure as code', name: 'AWS CDK', re: /\baws cdk\b/i },
  { cat: 'Observability', name: 'Datadog', re: /\bdatadog\b/i },
  { cat: 'Observability', name: 'New Relic', re: /\bnew relic\b/i },
  { cat: 'Observability', name: 'Dynatrace', re: /\bdynatrace\b/i },
  { cat: 'Observability', name: 'Splunk', re: /\bsplunk\b/i },
  { cat: 'Incident management', name: 'PagerDuty', re: /\bpagerduty\b/i },
  { cat: 'Incident management', name: 'Opsgenie', re: /\bopsgenie\b/i },
  { cat: 'ITSM', name: 'ServiceNow', re: /\bservicenow\b/i },
  { cat: 'ITSM', name: 'Jira Service Management', re: /\bjira service management\b|\bjsm\b/i },
  { cat: 'Cloud', name: 'AWS', re: /\baws\b|\bamazon web services\b/i },
  { cat: 'Cloud', name: 'Azure', re: /\bazure\b(?!\s+(?:devops|pipelines|repos))/i },
  { cat: 'Cloud', name: 'Google Cloud', re: /\bgcp\b|\bgoogle cloud\b/i },
];

export interface TechConflict {
  category: string;
  requested: string;
  approved: string[];
  sources: string[];
}

/** Approved technologies per category, from organizational constraints, ADRs and component technologies of the approved design. */
export function approvedTools(design: DesignState): Map<string, { names: Set<string>; sources: Set<string> }> {
  const out = new Map<string, { names: Set<string>; sources: Set<string> }>();
  const scan = (text: string, source: string) => {
    for (const t of TOOLS) if (t.re.test(text)) {
      const e = out.get(t.cat) ?? { names: new Set(), sources: new Set() };
      e.names.add(t.name);
      e.sources.add(source);
      out.set(t.cat, e);
    }
  };
  for (const c of design.constraints) scan(c.value, c.id);
  for (const d of design.decisions) scan(`${d.title} ${d.chosen}`, d.id);
  for (const c of design.architecture.components) scan(`${c.technology} ${c.hosting}`, c.id);
  scan(design.architecture.platform.provider, 'platform');
  return out;
}

/**
 * Technologies a modification request would introduce that differ from what the approved design selected in the same
 * category. Only the user's request and newly written text are checked. Categories the design does not decide are
 * not conflicts (they become planning assumptions).
 */
export function techConflicts(texts: string[], design: DesignState): TechConflict[] {
  const approved = approvedTools(design);
  const out: TechConflict[] = [];
  const text = texts.join('\n');
  for (const t of TOOLS) {
    if (!t.re.test(text)) continue;
    const a = approved.get(t.cat);
    if (!a || a.names.has(t.name)) continue;
    if (out.some((c) => c.requested === t.name)) continue;
    out.push({ category: t.cat, requested: t.name, approved: [...a.names], sources: [...a.sources].slice(0, 4) });
  }
  return out;
}

export function mentionedTools(text: string): string[] {
  return TOOLS.filter((t) => t.re.test(text)).map((t) => t.name);
}
