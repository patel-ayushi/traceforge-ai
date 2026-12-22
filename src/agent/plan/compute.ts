import type { DesignState } from '../schemas';
import { findDiscrepancies } from '../studio';
import { coverageWarnings, evaluateCoverage } from './coverage';
import {
  FIBONACCI,
  PlanDocSchema,
  REF_PREFIX,
  STANDARD_TYPES,
  allowedParent,
  type Dependency,
  type Milestone,
  type PlanDoc,
  type PlanSummary,
  type PlanningAssumptions,
  type Schedule,
  type TeamRole,
  type Traceability,
  type WiType,
  type WorkItem,
} from './types';

/**
 * Deterministic planning engine: identifiers, tree indexing, estimate rollups, dependency validation, scheduling,
 * summaries, traceability and validation. No model calls: the LLM decomposes and writes; arithmetic, identities,
 * relationships and scheduling are computed here so they are reproducible and cannot be hallucinated.
 */

// ───────────────────────── Tree utilities ─────────────────────────

export function walk(root: WorkItem, fn: (item: WorkItem, parent: WorkItem | null, depth: number) => void, parent: WorkItem | null = null, depth = 0) {
  fn(root, parent, depth);
  for (const c of root.children) walk(c, fn, root, depth + 1);
}

export function allItems(doc: Pick<PlanDoc, 'initiative'>): WorkItem[] {
  const out: WorkItem[] = [];
  walk(doc.initiative, (i) => out.push(i));
  return out;
}

export interface PlanIndex {
  byRef: Map<string, WorkItem>;
  parent: Map<string, WorkItem | null>;
  depth: Map<string, number>;
  epicOf: Map<string, string | null>;
}

export function indexPlan(doc: Pick<PlanDoc, 'initiative'>): PlanIndex {
  const byRef = new Map<string, WorkItem>();
  const parent = new Map<string, WorkItem | null>();
  const depth = new Map<string, number>();
  const epicOf = new Map<string, string | null>();
  walk(doc.initiative, (i, p, d) => {
    byRef.set(i.ref, i);
    parent.set(i.ref, p);
    depth.set(i.ref, d);
    epicOf.set(i.ref, i.type === 'epic' ? i.ref : p ? epicOf.get(p.ref) ?? null : null);
  });
  return { byRef, parent, depth, epicOf };
}

export function ancestors(idx: PlanIndex, ref: string): string[] {
  const out: string[] = [];
  let p = idx.parent.get(ref);
  while (p) {
    out.push(p.ref);
    p = idx.parent.get(p.ref);
  }
  return out;
}

const pad = (n: number) => String(n).padStart(3, '0');

/** Allocates human-readable references from per-type counters that only grow; retired references are never reused. */
export class RefAllocator {
  private taken: Set<string>;
  constructor(readonly counters: Record<string, number>, taken: Iterable<string>) {
    this.taken = new Set(taken);
  }
  static forDoc(doc: PlanDoc): RefAllocator {
    return new RefAllocator(doc.history.idCounters, [...allItems(doc).map((i) => i.ref), ...doc.history.retired.map((r) => r.ref)]);
  }
  next(type: WiType): string {
    const p = REF_PREFIX[type];
    let n = (this.counters[p] ?? 0) + 1;
    while (this.taken.has(`${p}-${pad(n)}`)) n++;
    this.counters[p] = n;
    const ref = `${p}-${pad(n)}`;
    this.taken.add(ref);
    return ref;
  }
}

export const newUuid = (): string => globalThis.crypto.randomUUID();

// ───────────────────────── Rollups ─────────────────────────

const round1 = (n: number) => Math.round(n * 10) / 10;

/** Story points aggregate at the standard level (story/task/bug); hours aggregate from estimated leaves only, so subtasks are never counted twice. */
export function rollupAll(root: WorkItem): void {
  const go = (i: WorkItem) => {
    i.children.forEach(go);
    const standard = STANDARD_TYPES.includes(i.type);
    if (i.children.length) {
      const hl = i.children.reduce((s, c) => s + c.rollup.hoursLow, 0);
      const hh = i.children.reduce((s, c) => s + c.rollup.hoursHigh, 0);
      const sp = standard ? i.storyPoints ?? 0 : i.children.reduce((s, c) => s + c.rollup.storyPoints, 0);
      i.rollup = { storyPoints: sp, hoursLow: round1(hl), hoursHigh: round1(hh), countedFrom: 'children' };
    } else {
      i.rollup = { storyPoints: standard ? i.storyPoints ?? 0 : 0, hoursLow: i.estimate?.hoursLow ?? 0, hoursHigh: i.estimate?.hoursHigh ?? 0, countedFrom: 'own-estimate' };
    }
  };
  go(root);
}

// ───────────────────────── Dependencies ─────────────────────────

/** True if adding from→to keeps the blocking graph acyclic. */
export function wouldCycle(deps: Pick<Dependency, 'from' | 'to' | 'type'>[], from: string, to: string): boolean {
  if (from === to) return true;
  const adj = new Map<string, string[]>();
  for (const d of deps) if (d.type === 'blocks') adj.set(d.from, [...(adj.get(d.from) ?? []), d.to]);
  // Is there a path to → from?
  const seen = new Set<string>();
  const stack = [to];
  while (stack.length) {
    const x = stack.pop()!;
    if (x === from) return true;
    if (seen.has(x)) continue;
    seen.add(x);
    stack.push(...(adj.get(x) ?? []));
  }
  return false;
}

export function findCycle(deps: Pick<Dependency, 'from' | 'to' | 'type'>[]): string[] | null {
  const adj = new Map<string, string[]>();
  for (const d of deps) if (d.type === 'blocks') adj.set(d.from, [...(adj.get(d.from) ?? []), d.to]);
  const state = new Map<string, 1 | 2>();
  const path: string[] = [];
  const dfs = (n: string): string[] | null => {
    state.set(n, 1);
    path.push(n);
    for (const m of adj.get(n) ?? []) {
      if (state.get(m) === 1) return [...path.slice(path.indexOf(m)), m];
      if (!state.has(m)) {
        const c = dfs(m);
        if (c) return c;
      }
    }
    path.pop();
    state.set(n, 2);
    return null;
  };
  for (const n of adj.keys()) if (!state.has(n)) {
    const c = dfs(n);
    if (c) return c;
  }
  return null;
}

// ───────────────────────── Team and roles ─────────────────────────

const ROLE_KEYWORDS: [RegExp, string[]][] = [
  [/front|ui|ux|web|mobile|ios|android|react/i, ['Frontend Engineer', 'Full-stack Engineer', 'Backend Engineer']],
  [/devops|platform|cloud|infra|release|build|ci|network|terraform/i, ['DevOps Engineer', 'Platform Engineer', 'SRE']],
  [/sre|reliab|observab|monitor|incident|operat|on-call|production/i, ['SRE', 'DevOps Engineer', 'Platform Engineer']],
  [/qa|test|quality/i, ['QA Engineer', 'Backend Engineer']],
  [/secur/i, ['Security Engineer', 'DevOps Engineer', 'Backend Engineer']],
  [/data|database|dba|analytics/i, ['Data Engineer', 'Backend Engineer']],
  [/lead|architect|manager|writer|doc/i, ['Tech Lead', 'Backend Engineer']],
  [/back|server|api|software|full|engineer|developer/i, ['Backend Engineer', 'Full-stack Engineer']],
];

/** Maps a work item role onto a role that has team capacity. */
export function mapRole(role: string, team: TeamRole[]): string {
  const have = team.filter((t) => t.count > 0);
  if (!have.length) return role;
  const exact = have.find((t) => t.role.toLowerCase() === role.toLowerCase());
  if (exact) return exact.role;
  for (const [re, cands] of ROLE_KEYWORDS) {
    if (!re.test(role)) continue;
    const hit = cands.map((c) => have.find((t) => t.role.toLowerCase() === c.toLowerCase())).find(Boolean);
    if (hit) return hit.role;
  }
  return [...have].sort((a, b) => b.count - a.count)[0].role;
}

export function defaultAssumptions(design: DesignState): PlanningAssumptions {
  const comps = design.architecture.components;
  const hasUi = comps.some((c) => c.kind === 'client');
  const services = comps.filter((c) => c.kind === 'service' || c.kind === 'worker' || c.kind === 'gateway').length;
  const team: TeamRole[] = [
    { role: 'Backend Engineer', count: services >= 6 ? 3 : 2 },
    ...(hasUi ? [{ role: 'Frontend Engineer', count: 1 }] : []),
    { role: 'DevOps Engineer', count: 1 },
    { role: 'SRE', count: 1 },
    { role: 'QA Engineer', count: 1 },
    { role: 'Tech Lead', count: 1 },
  ];
  return {
    team,
    sprintWeeks: 2,
    hoursPerDay: 6,
    utilization: 0.8,
    startDate: null,
    velocity: null,
    experience: 'Experienced engineers using AI-assisted development tools.',
    tooling: [],
    notes: ['Default team composition derived from the approved architecture; ask the AI Architect to change it.', 'Capacity = engineers × working days × focused hours per day × utilization.'],
    source: 'default',
  };
}

/** Redistributes a new team size across roles in proportion to their planned hours (largest remainder), keeping one of each role that has work when possible. */
export function resizeTeam(team: TeamRole[], size: number, hoursByRole: Map<string, number>): TeamRole[] {
  const n = Math.max(1, Math.round(size));
  const roles = team.map((t) => t.role);
  const demand = roles.map((r) => Math.max(1, hoursByRole.get(r) ?? 0));
  const base = n >= roles.length ? roles.map(() => 1) : roles.map(() => 0);
  let left = n - base.reduce((a, b) => a + b, 0);
  const total = demand.reduce((a, b) => a + b, 0);
  const exact = demand.map((d) => (d / total) * left);
  const add = exact.map(Math.floor);
  left -= add.reduce((a, b) => a + b, 0);
  const order = exact.map((e, i) => [e - Math.floor(e), i] as const).sort((a, b) => b[0] - a[0]);
  for (let k = 0; k < left; k++) add[order[k % order.length][1]]++;
  return roles.map((role, i) => ({ role, count: base[i] + add[i] })).filter((t) => t.count > 0);
}

// ───────────────────────── Scheduling ─────────────────────────

interface Unit {
  ref: string;
  idx: number;
  epic: string | null;
  prio: number;
  /** Hours per role; `parts` is how many separate pieces of work that is (subtasks), so how many people can share it. */
  hours: Map<string, { low: number; high: number; parts: number }>;
  waitDays: number;
}

const PRIO_RANK: Record<string, number> = { highest: 0, high: 1, medium: 2, low: 3 };
const MAX_SPRINTS = 400;

function addDays(iso: string, days: number): string {
  const d = new Date(`${iso}T00:00:00Z`);
  d.setUTCDate(d.getUTCDate() + days);
  return d.toISOString().slice(0, 10);
}

/** Expands a dependency endpoint to schedulable units (standard-level items). */
function unitsOf(idx: PlanIndex, ref: string): string[] {
  const it = idx.byRef.get(ref);
  if (!it) return [];
  if (STANDARD_TYPES.includes(it.type)) return [it.ref];
  if (it.type === 'subtask') {
    const p = idx.parent.get(it.ref);
    return p ? [p.ref] : [];
  }
  if (it.type === 'epic') return it.children.filter((c) => STANDARD_TYPES.includes(c.type)).map((c) => c.ref);
  return [];
}

interface RunResult {
  start: Map<string, number>;
  end: Map<string, number>;
  used: Map<string, number[]>;
  sprints: number;
  truncated: boolean;
}

/** Work already placed on one engineer, as [from, to] in sprints since the start (0 = start of sprint 1). */
type Timeline = [number, number][];

/** Places `length` sprints of one engineer's work into their free time after `from`. */
function placeWork(busy: Timeline, from: number, length: number): Timeline {
  const out: Timeline = [];
  let at = from;
  let left = length;
  for (const [a, b] of busy) {
    if (left <= 1e-9) break;
    if (b <= at) continue;
    if (a > at) {
      const take = Math.min(a - at, left);
      out.push([at, at + take]);
      left -= take;
    }
    at = Math.max(at, b);
  }
  if (left > 1e-9) out.push([at, at + left]);
  return out;
}

/**
 * Finish-to-start scheduling within sprints: dependent work begins once its last blocker is finished, in the same
 * sprint if time is left. One engineer per role works on an item, or one per subtask of that role when more are free,
 * so an item is never finished faster than its people could do it and no one works on two things at once.
 */
function run(units: Unit[], order: Unit[], blockers: Map<string, string[]>, cap: Map<string, number>, basis: 'low' | 'mid' | 'high', sprintDays: number, headcount: Map<string, number>): RunResult {
  const start = new Map<string, number>();
  const end = new Map<string, number>();
  const finish = new Map<string, number>();
  const used = new Map<string, number[]>();
  const people = new Map<string, Timeline[]>();
  const E = 1e-6;
  let truncated = false;
  for (const u of order) {
    const from = Math.max(0, ...(blockers.get(u.ref) ?? []).map((b) => finish.get(b) ?? 0));
    let first = Number.POSITIVE_INFINITY;
    let done = from;
    for (const [role, h] of u.hours) {
      const total = basis === 'low' ? h.low : basis === 'high' ? h.high : (h.low + h.high) / 2;
      if (total <= 1e-9) continue;
      const c = cap.get(role) ?? 0;
      if (c <= 0) { truncated = true; continue; }
      if (!people.has(role)) people.set(role, Array.from({ length: Math.max(1, Math.ceil(headcount.get(role) ?? 1)) }, () => []));
      const team = people.get(role)!;
      const rate = c / team.length;
      const arr = used.get(role) ?? [];
      used.set(role, arr);
      const shares = Math.min(team.length, Math.max(1, h.parts));
      for (let k = 0; k < shares; k++) {
        const options = team.map((busy) => placeWork(busy, from, total / shares / rate));
        const best = options.reduce((b, o, i) => (o[o.length - 1][1] < options[b][options[b].length - 1][1] - 1e-9 ? i : b), 0);
        const placed = options[best];
        team[best] = [...team[best], ...placed].sort((x, y) => x[0] - y[0]).reduce<Timeline>((m, iv) => {
          const prev = m[m.length - 1];
          if (prev && iv[0] <= prev[1] + 1e-9) prev[1] = Math.max(prev[1], iv[1]);
          else m.push([iv[0], iv[1]]);
          return m;
        }, []);
        for (const [a, b] of placed) for (let n = Math.floor(a + E) + 1; n - 1 < b - E && n <= MAX_SPRINTS; n++) arr[n] = (arr[n] ?? 0) + Math.max(0, Math.min(b, n) - Math.max(a, n - 1)) * rate;
        first = Math.min(first, placed[0][0]);
        done = Math.max(done, placed[placed.length - 1][1]);
      }
    }
    if (u.waitDays > 0) done = Math.max(done, from + u.waitDays / sprintDays);
    if (done > MAX_SPRINTS) { truncated = true; done = MAX_SPRINTS; }
    const st = Math.min(MAX_SPRINTS, Math.floor((Number.isFinite(first) ? first : from) + E) + 1);
    finish.set(u.ref, done);
    start.set(u.ref, st);
    end.set(u.ref, Math.max(st, Math.ceil(done - E)));
  }
  return { start, end, used, sprints: Math.max(0, ...units.map((u) => end.get(u.ref) ?? 0)), truncated };
}

export function computeSchedule(doc: PlanDoc, idx: PlanIndex = indexPlan(doc)): Schedule {
  const a = doc.assumptions;
  const warnings: string[] = [];
  const roleMapping = new Map<string, string>();
  const role = (r: string) => {
    const m = mapRole(r, a.team);
    if (m.toLowerCase() !== r.toLowerCase()) roleMapping.set(r, m);
    return m;
  };
  const items = allItems(doc);
  const units: Unit[] = [];
  items.forEach((it, i) => {
    if (!STANDARD_TYPES.includes(it.type)) return;
    const hours = new Map<string, { low: number; high: number; parts: number }>();
    const add = (r: string, low: number, high: number) => {
      const k = role(r);
      const cur = hours.get(k) ?? { low: 0, high: 0, parts: 0 };
      hours.set(k, { low: cur.low + low, high: cur.high + high, parts: cur.parts + 1 });
    };
    if (it.children.length) for (const s of it.children) add(s.role || it.role, s.estimate?.hoursLow ?? 0, s.estimate?.hoursHigh ?? 0);
    else add(it.role, it.estimate?.hoursLow ?? 0, it.estimate?.hoursHigh ?? 0);
    units.push({ ref: it.ref, idx: i, epic: idx.epicOf.get(it.ref) ?? null, prio: PRIO_RANK[it.priority] ?? 2, hours, waitDays: it.externalWait?.days ?? 0 });
  });
  const unitSet = new Set(units.map((u) => u.ref));
  const blockers = new Map<string, string[]>();
  const succ = new Map<string, string[]>();
  for (const d of doc.dependencies) {
    if (d.type !== 'blocks') continue;
    for (const f of unitsOf(idx, d.from)) for (const t of unitsOf(idx, d.to)) {
      if (f === t || !unitSet.has(f) || !unitSet.has(t)) continue;
      if (!(blockers.get(t) ?? []).includes(f)) {
        blockers.set(t, [...(blockers.get(t) ?? []), f]);
        succ.set(f, [...(succ.get(f) ?? []), t]);
      }
    }
  }
  const mid = (u: Unit) => [...u.hours.values()].reduce((s, h) => s + (h.low + h.high) / 2, 0);
  // Longest remaining path (hours), used both as a scheduling priority and for the critical path.
  const byRef = new Map(units.map((u) => [u.ref, u]));
  const tail = new Map<string, number>();
  const tailNext = new Map<string, string | null>();
  const visiting = new Set<string>();
  const longest = (r: string): number => {
    if (tail.has(r)) return tail.get(r)!;
    if (visiting.has(r)) return 0; // cycles are rejected by validation; guard anyway
    visiting.add(r);
    let best = 0;
    let next: string | null = null;
    for (const s of succ.get(r) ?? []) {
      const v = longest(s);
      if (v > best) { best = v; next = s; }
    }
    visiting.delete(r);
    const total = mid(byRef.get(r)!) + best;
    tail.set(r, total);
    tailNext.set(r, next);
    return total;
  };
  units.forEach((u) => longest(u.ref));
  // Kahn topological order with priority: priority rank, then longest remaining path, then document order.
  const indeg = new Map(units.map((u) => [u.ref, (blockers.get(u.ref) ?? []).length]));
  const ready = units.filter((u) => indeg.get(u.ref) === 0);
  const order: Unit[] = [];
  const cmp = (x: Unit, y: Unit) => x.prio - y.prio || (tail.get(y.ref)! - tail.get(x.ref)!) || x.idx - y.idx;
  while (ready.length) {
    ready.sort(cmp);
    const u = ready.shift()!;
    order.push(u);
    for (const s of succ.get(u.ref) ?? []) {
      indeg.set(s, indeg.get(s)! - 1);
      if (indeg.get(s) === 0) ready.push(byRef.get(s)!);
    }
  }
  if (order.length < units.length) {
    warnings.push('A circular blocking dependency prevented complete scheduling.');
    for (const u of units) if (!order.includes(u)) order.push(u);
  }
  const sprintDays = a.sprintWeeks * 7;
  const perEngineer = a.sprintWeeks * 5 * a.hoursPerDay * a.utilization;
  const cap = new Map(a.team.filter((t) => t.count > 0).map((t) => [t.role, t.count * perEngineer]));
  const headcount = new Map(a.team.filter((t) => t.count > 0).map((t) => [t.role, t.count]));
  const lowRun = run(units, order, blockers, cap, 'low', sprintDays, headcount);
  const midRun = run(units, order, blockers, cap, 'mid', sprintDays, headcount);
  const highRun = run(units, order, blockers, cap, 'high', sprintDays, headcount);
  if (highRun.truncated) warnings.push(`The schedule exceeds ${MAX_SPRINTS} sprints for at least one role; the team assumptions cannot deliver this backlog.`);
  const S = midRun.sprints;
  const dateOf = (sprint: number, endOf = false) => (a.startDate ? addDays(a.startDate, (sprint - (endOf ? 0 : 1)) * sprintDays - (endOf ? 1 : 0)) : null);

  // Assign sprint windows to items (subtasks inherit; parents span their children).
  for (const it of items) {
    it.sprint = null;
    it.sprintEnd = null;
  }
  for (const u of units) {
    const it = idx.byRef.get(u.ref)!;
    it.sprint = midRun.start.get(u.ref) ?? null;
    it.sprintEnd = midRun.end.get(u.ref) ?? null;
    for (const s of it.children) { s.sprint = it.sprint; s.sprintEnd = it.sprintEnd; }
  }
  const spanOf = (it: WorkItem): [number, number] | null => {
    const us = it.type === 'initiative' ? units : units.filter((u) => u.epic === it.ref);
    const st = us.map((u) => midRun.start.get(u.ref)!).filter(Number.isFinite);
    const en = us.map((u) => midRun.end.get(u.ref)!).filter(Number.isFinite);
    return st.length ? [Math.min(...st), Math.max(...en)] : null;
  };
  for (const it of items) if (it.type === 'epic' || it.type === 'initiative') {
    const w = spanOf(it);
    it.sprint = w?.[0] ?? null;
    it.sprintEnd = w?.[1] ?? null;
  }

  const sprints = Array.from({ length: S }, (_, k) => {
    const n = k + 1;
    const started = units.filter((u) => midRun.start.get(u.ref) === n);
    const planned = [...midRun.used.values()].reduce((s, arr) => s + (arr[n] ?? 0), 0);
    return {
      number: n,
      start: dateOf(n),
      end: dateOf(n, true),
      capacityHours: round1([...cap.values()].reduce((x, y) => x + y, 0)),
      plannedHours: round1(planned),
      storyPoints: started.reduce((s, u) => s + (idx.byRef.get(u.ref)!.storyPoints ?? 0), 0),
      items: started.map((u) => u.ref),
    };
  });

  // Critical path (ignores capacity): the longest blocking chain by expected effort.
  let head: string | null = null;
  for (const u of units) if (!(blockers.get(u.ref) ?? []).length && (head === null || tail.get(u.ref)! > tail.get(head)!)) head = u.ref;
  const cp: string[] = [];
  for (let r = head; r; r = tailNext.get(r) ?? null) cp.push(r);
  const cpLow = cp.reduce((s, r) => s + [...byRef.get(r)!.hours.values()].reduce((x, h) => x + h.low, 0), 0);
  const cpHigh = cp.reduce((s, r) => s + [...byRef.get(r)!.hours.values()].reduce((x, h) => x + h.high, 0), 0);

  // Epic windows and parallelism (no blocking path between the two epics, and overlapping windows).
  const epics = doc.initiative.children.filter((e) => e.type === 'epic');
  const epicSucc = new Map<string, Set<string>>();
  for (const [t, bs] of blockers) for (const f of bs) {
    const ef = byRef.get(f)?.epic;
    const et = byRef.get(t)?.epic;
    if (ef && et && ef !== et) epicSucc.set(ef, new Set([...(epicSucc.get(ef) ?? []), et]));
  }
  const reach = (x: string, y: string) => {
    const seen = new Set<string>();
    const st = [x];
    while (st.length) {
      const n = st.pop()!;
      if (n === y) return true;
      if (seen.has(n)) continue;
      seen.add(n);
      st.push(...(epicSucc.get(n) ?? []));
    }
    return false;
  };
  const epicWindows = epics.map((e) => ({ ref: e.ref, startSprint: e.sprint, endSprint: e.sprintEnd }));
  const parallelEpics: [string, string][] = [];
  for (let i = 0; i < epics.length; i++) for (let j = i + 1; j < epics.length; j++) {
    const x = epicWindows[i];
    const y = epicWindows[j];
    if (x.startSprint === null || y.startSprint === null) continue;
    const overlap = x.startSprint <= (y.endSprint ?? 0) && y.startSprint <= (x.endSprint ?? 0);
    if (overlap && !reach(x.ref, y.ref) && !reach(y.ref, x.ref)) parallelEpics.push([x.ref, y.ref]);
  }

  // Milestones: each completes when every item in its epics is done; the release milestone closes the plan.
  const milestones: Milestone[] = (doc.schedule?.milestones ?? []).filter((m) => m.id !== 'MS-RELEASE').map((m) => {
    const refs = m.epicRefs.filter((r) => idx.byRef.get(r)?.type === 'epic');
    const ends = refs.flatMap((r) => units.filter((u) => u.epic === r).map((u) => midRun.end.get(u.ref) ?? 0));
    const sprint = ends.length ? Math.max(...ends) : null;
    return { ...m, epicRefs: refs, sprint, date: sprint ? dateOf(sprint, true) : null };
  });
  milestones.push({ id: 'MS-RELEASE', name: 'Production release readiness', description: 'Every planned work item is complete; production release can proceed through change management.', epicRefs: epics.map((e) => e.ref), sprint: S || null, date: S ? dateOf(S, true) : null });
  milestones.sort((x, y) => (x.sprint ?? 1e9) - (y.sprint ?? 1e9));

  const roleHours = new Map<string, number>();
  for (const u of units) for (const [r, h] of u.hours) roleHours.set(r, (roleHours.get(r) ?? 0) + (h.low + h.high) / 2);
  const roleLoad = [...roleHours].map(([r, h]) => {
    const c = cap.get(r) ?? 0;
    return { role: r, hours: round1(h), capacityPerSprint: round1(c), utilization: c && S ? Math.round((100 * h) / (c * S)) / 100 : 0 };
  }).sort((x, y) => y.hours - x.hours);
  const hot = roleLoad.filter((r) => r.utilization >= 0.85);
  const cold = roleLoad.filter((r) => r.utilization < 0.4);
  if (S > 2 && hot.length && cold.length) warnings.push(`${hot.map((r) => `${r.role} (${Math.round(r.utilization * 100)}% utilized)`).join(', ')} ${hot.length > 1 ? 'are' : 'is'} the delivery bottleneck while ${cold.map((r) => r.role).join(', ')} ${cold.length > 1 ? 'are' : 'is'} under 40% utilized. Rebalance work or adjust the team composition.`);
  for (const r of roleHours.keys()) if (!cap.has(r)) warnings.push(`No team capacity is planned for role "${r}".`);
  if (roleMapping.size) warnings.push(`Roles without team capacity were scheduled on the nearest team role: ${[...roleMapping].map(([f, t]) => `${f} → ${t}`).join('; ')}.`);

  const totalSp = units.reduce((s, u) => s + (idx.byRef.get(u.ref)!.storyPoints ?? 0), 0);
  const velocityCheck = a.velocity ? `At ${a.velocity} SP/sprint, ${totalSp} SP need about ${Math.ceil(totalSp / a.velocity)} sprints (capacity-based estimate: ${S}).` : null;
  const externalWaits = units.filter((u) => u.waitDays > 0).map((u) => ({ ref: u.ref, days: u.waitDays, reason: idx.byRef.get(u.ref)!.externalWait?.reason ?? '' }));

  return {
    basis: `List scheduling over blocking dependencies with per-role capacity (${a.team.map((t) => `${t.count} ${t.role}`).join(', ')}; ${a.sprintWeeks}-week sprints; ${a.hoursPerDay} focused h/day; ${Math.round(a.utilization * 100)}% utilization). Dependent work starts when its blockers finish, within the same sprint where time allows. Expected sprint allocation uses midpoint hours; the delivery range uses low and high estimates.`,
    sprints,
    milestones,
    criticalPath: { refs: cp, hoursLow: round1(cpLow), hoursHigh: round1(cpHigh) },
    delivery: {
      sprintsExpected: S,
      sprintsLow: lowRun.sprints,
      sprintsHigh: highRun.sprints,
      weeksLow: lowRun.sprints * a.sprintWeeks,
      weeksHigh: highRun.sprints * a.sprintWeeks,
      startDate: a.startDate,
      endDateLow: a.startDate && lowRun.sprints ? addDays(a.startDate, lowRun.sprints * sprintDays - 1) : null,
      endDateHigh: a.startDate && highRun.sprints ? addDays(a.startDate, highRun.sprints * sprintDays - 1) : null,
      velocityCheck,
    },
    epicWindows,
    parallelEpics: parallelEpics.slice(0, 40),
    roleLoad,
    externalWaits,
    roleMapping: [...roleMapping].map(([from, to]) => ({ from, to })),
    warnings,
  };
}

// ───────────────────────── Summary and traceability ─────────────────────────

export function computeSummary(doc: PlanDoc): PlanSummary {
  const items = allItems(doc);
  const counts = { initiative: 0, epic: 0, story: 0, task: 0, bug: 0, subtask: 0 } as Record<WiType, number>;
  for (const i of items) counts[i.type]++;
  const byRole = new Map<string, { hoursLow: number; hoursHigh: number; items: number }>();
  const idx = indexPlan(doc);
  for (const i of items) {
    if (i.children.length || !i.estimate || (!STANDARD_TYPES.includes(i.type) && i.type !== 'subtask')) continue;
    const r = i.role || idx.parent.get(i.ref)?.role || 'Unassigned';
    const cur = byRole.get(r) ?? { hoursLow: 0, hoursHigh: 0, items: 0 };
    byRole.set(r, { hoursLow: cur.hoursLow + i.estimate.hoursLow, hoursHigh: cur.hoursHigh + i.estimate.hoursHigh, items: cur.items + 1 });
  }
  const byDomain = new Map<string, { items: number; storyPoints: number }>();
  for (const i of items) {
    if (!STANDARD_TYPES.includes(i.type)) continue;
    const d = i.domain ?? idx.byRef.get(idx.epicOf.get(i.ref) ?? '')?.domain ?? 'other';
    const cur = byDomain.get(d) ?? { items: 0, storyPoints: 0 };
    byDomain.set(d, { items: cur.items + 1, storyPoints: cur.storyPoints + (i.storyPoints ?? 0) });
  }
  return {
    counts,
    storyPoints: doc.initiative.rollup.storyPoints,
    hours: { low: doc.initiative.rollup.hoursLow, high: doc.initiative.rollup.hoursHigh },
    byRole: [...byRole].map(([role, v]) => ({ role, hoursLow: round1(v.hoursLow), hoursHigh: round1(v.hoursHigh), items: v.items })).sort((a, b) => b.hoursHigh - a.hoursHigh),
    byDomain: [...byDomain].map(([domain, v]) => ({ domain, ...v })).sort((a, b) => b.storyPoints - a.storyPoints),
    estimatedSprints: doc.schedule.delivery.sprintsExpected,
    note: 'Engineering effort (hours) is summed once from estimated leaf items; story points are relative complexity at the story/task/bug level. Estimates are planning ranges, not commitments; elapsed delivery time depends on team capacity, dependencies and external waits.',
  };
}

/** Removes references that do not exist in the approved design (never invents replacements). Returns the number removed. */
export function sanitiseTraces(doc: PlanDoc, design: DesignState): number {
  const req = new Set(design.requirements.map((r) => r.id));
  const dec = new Set(design.decisions.map((d) => d.id));
  const cmp = new Set(design.architecture.components.map((c) => c.id));
  const con = new Set(design.constraints.map((c) => c.id));
  let removed = 0;
  walk(doc.initiative, (i) => {
    const keep = (xs: string[], ok: Set<string>) => {
      const out = [...new Set(xs.map((x) => x.trim()).filter((x) => ok.has(x)))];
      removed += new Set(xs).size - out.length;
      return out;
    };
    i.trace.requirements = keep(i.trace.requirements, req);
    i.trace.decisions = keep(i.trace.decisions, dec);
    i.trace.components = keep(i.trace.components, cmp);
    i.trace.constraints = keep(i.trace.constraints, con);
    if (i.trace.basis === 'requirement' && !i.trace.requirements.length) i.trace.basis = i.trace.decisions.length || i.trace.components.length ? 'architecture' : 'engineering-practice';
    if (i.trace.basis === 'architecture' && !i.trace.decisions.length && !i.trace.components.length) i.trace.basis = i.trace.requirements.length ? 'requirement' : 'engineering-practice';
  });
  return removed;
}

export function computeTraceability(doc: PlanDoc, design: DesignState, removedInvalid: number): Traceability {
  const items = allItems(doc);
  const reqs = design.requirements.filter((r) => !r.supersededBy);
  const rows = reqs.map((r) => ({ id: r.id, statement: r.statement.length > 160 ? `${r.statement.slice(0, 159)}…` : r.statement, priority: r.priority, items: items.filter((i) => i.type !== 'initiative' && i.trace.requirements.includes(r.id)).map((i) => i.ref) }));
  return {
    requirements: rows.filter((r) => r.items.length),
    uncovered: rows.filter((r) => !r.items.length).map(({ id, statement, priority }) => ({ id, statement, priority })),
    engineeringPracticeItems: items.filter((i) => i.type !== 'initiative' && i.trace.basis === 'engineering-practice').length,
    discrepancies: findDiscrepancies(design),
    removedInvalidReferences: (doc.traceability?.removedInvalidReferences ?? 0) + removedInvalid,
    note: 'Traceability links each item to approved requirements, architecture decisions, components or organizational constraints, or labels it as established engineering practice. Uncovered requirements are listed for review; this is not a guarantee of complete coverage.',
    // Kept up to date for plans that have coverage checking; older plans are not given one retroactively.
    ...(doc.traceability?.coverage ? { coverage: evaluateCoverage(doc, design, doc.traceability.coverage) } : {}),
  };
}

// ───────────────────────── Validation ─────────────────────────

const VAGUE_TITLE = /^(?:work on|handle|improve|do|misc|miscellaneous|various|general|stuff|things|tbd|todo)\b/i;

export function validatePlan(doc: PlanDoc): { errors: string[]; warnings: string[] } {
  const errors: string[] = [];
  const warnings: string[] = [];
  const shape = PlanDocSchema.safeParse(doc);
  if (!shape.success) errors.push(...shape.error.issues.slice(0, 6).map((i) => `Schema: ${i.path.join('.')}: ${i.message}`));
  if (doc.initiative?.type !== 'initiative') errors.push('The plan root must be an initiative.');
  const refs = new Set<string>();
  const uuids = new Set<string>();
  const retired = new Set(doc.history.retired.map((r) => r.ref));
  walk(doc.initiative, (i, p) => {
    if (refs.has(i.ref)) errors.push(`Duplicate reference ${i.ref}.`);
    refs.add(i.ref);
    if (uuids.has(i.uuid)) errors.push(`Duplicate internal id on ${i.ref}.`);
    uuids.add(i.uuid);
    if (retired.has(i.ref)) errors.push(`${i.ref} reuses a retired reference.`);
    if (!i.ref.startsWith(`${REF_PREFIX[i.type]}-`)) errors.push(`${i.ref} does not match its type (${i.type}).`);
    if (!allowedParent(i.type, p?.type ?? null)) errors.push(`${i.ref} (${i.type}) cannot be placed under ${p ? `${p.ref} (${p.type})` : 'the root'}.`);
    if ((p?.ref ?? null) !== i.parentRef) errors.push(`${i.ref} has an inconsistent parent reference.`);
    if (!i.title.trim()) errors.push(`${i.ref} has an empty title.`);
    else if (VAGUE_TITLE.test(i.title.trim())) warnings.push(`${i.ref} has a vague title ("${i.title}"); use a concise, action-oriented title.`);
    if (STANDARD_TYPES.includes(i.type)) {
      if (i.storyPoints === null || !(FIBONACCI as readonly number[]).includes(i.storyPoints)) errors.push(`${i.ref} needs Fibonacci story points (1, 2, 3, 5, 8, 13).`);
      if (!i.children.length && !i.estimate) errors.push(`${i.ref} has no effort estimate.`);
      if (!i.acceptanceCriteria.length) warnings.push(`${i.ref} has no acceptance criteria.`);
    }
    if (i.type === 'subtask') {
      if (i.storyPoints !== null) errors.push(`${i.ref} is a subtask and must not carry story points.`);
      if (!i.estimate) errors.push(`${i.ref} has no effort estimate.`);
    }
    if (i.estimate && (i.estimate.hoursLow < 0 || i.estimate.hoursHigh < i.estimate.hoursLow)) errors.push(`${i.ref} has an invalid hour range.`);
    if (i.type === 'bug' && !i.bugEvidence) errors.push(`${i.ref} is a bug without evidence of an existing defect.`);
    if (i.type === 'epic' && !i.children.length) warnings.push(`${i.ref} has no work items.`);
  });
  const idx = indexPlan(doc);
  const seen = new Set<string>();
  for (const d of doc.dependencies) {
    const key = d.type === 'relates-to' ? [d.type, ...[d.from, d.to].sort()].join('|') : `${d.type}|${d.from}|${d.to}`;
    if (!idx.byRef.has(d.from) || !idx.byRef.has(d.to)) errors.push(`Dependency ${d.from} → ${d.to} references a work item that does not exist.`);
    else {
      if (d.from === d.to) errors.push(`${d.from} cannot depend on itself.`);
      if (idx.byRef.get(d.from)!.type === 'initiative' || idx.byRef.get(d.to)!.type === 'initiative') errors.push(`Dependency ${d.from} → ${d.to} involves the initiative.`);
      if (d.type === 'blocks' && (ancestors(idx, d.to).includes(d.from) || ancestors(idx, d.from).includes(d.to))) errors.push(`${d.from} → ${d.to} links an item to its own parent or child; hierarchy already expresses that.`);
      if (idx.byRef.get(d.from)!.uuid !== d.fromUuid || idx.byRef.get(d.to)!.uuid !== d.toUuid) errors.push(`Dependency ${d.from} → ${d.to} has stale internal ids.`);
    }
    if (seen.has(key)) errors.push(`Duplicate dependency ${d.from} → ${d.to}.`);
    seen.add(key);
  }
  const cycle = findCycle(doc.dependencies);
  if (cycle) errors.push(`Circular blocking dependency: ${cycle.join(' → ')}.`);
  if (doc.schedule?.warnings) warnings.push(...doc.schedule.warnings);
  if (doc.traceability?.coverage) warnings.unshift(...coverageWarnings(doc.traceability.coverage));
  const mustUncovered = doc.traceability?.coverage ? [] : doc.traceability?.uncovered?.filter((u) => u.priority === 'must') ?? [];
  if (mustUncovered.length) warnings.push(`${mustUncovered.length} must-have requirement(s) are not referenced by any work item: ${mustUncovered.slice(0, 8).map((u) => u.id).join(', ')}${mustUncovered.length > 8 ? '…' : ''}.`);
  return { errors: [...new Set(errors)], warnings: [...new Set(warnings)] };
}

/** Recomputes every derived part of the plan (rollups, schedule, summary, traceability, validation) in place. */
export function finalizePlan(doc: PlanDoc, design: DesignState): PlanDoc {
  const removed = sanitiseTraces(doc, design);
  walk(doc.initiative, (i, p) => { i.parentRef = p?.ref ?? null; });
  const idx = indexPlan(doc);
  for (const d of doc.dependencies) {
    const f = idx.byRef.get(d.from);
    const t = idx.byRef.get(d.to);
    if (f) d.fromUuid = f.uuid;
    if (t) d.toUuid = t.uuid;
  }
  rollupAll(doc.initiative);
  doc.schedule = computeSchedule(doc, idx);
  doc.summary = computeSummary(doc);
  doc.traceability = computeTraceability(doc, design, removed);
  doc.validation = validatePlan(doc);
  doc.initiative = canonicalItem(doc.initiative);
  return doc;
}

const ITEM_KEYS: (keyof WorkItem)[] = ['ref', 'uuid', 'type', 'parentRef', 'title', 'description', 'expectedOutcome', 'acceptanceCriteria', 'implementationNotes', 'priority', 'role', 'domain', 'storyPoints', 'estimate', 'rollup', 'externalWait', 'sprint', 'sprintEnd', 'labels', 'trace', 'bugEvidence', 'origin', 'createdInVersion', 'updatedInVersion', 'children'];
/** Stable key order for every work item, so the JSON reads the same way in every version (identity first, children last). */
function canonicalItem(i: WorkItem): WorkItem {
  const out = {} as Record<string, unknown>;
  for (const k of ITEM_KEYS) out[k] = k === 'children' ? i.children.map(canonicalItem) : i[k];
  for (const k of Object.keys(i)) if (!(k in out)) out[k] = (i as unknown as Record<string, unknown>)[k];
  return out as unknown as WorkItem;
}
