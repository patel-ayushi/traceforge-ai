import { CONFIDENCE, DOMAINS, FIBONACCI, PRIORITIES, TRACE_BASIS, type Domain, type EpicOutline, type ItemOut } from './types';

/**
 * Field-level normalisation of model-written work items. One bad field never removes a work item: values are
 * corrected where the intent is unambiguous (and the correction is recorded); an entry that cannot be repaired is
 * returned as rejected with its reason and requirement IDs, so its obligation stays visible.
 */

export interface Rejected {
  key: string;
  title: string;
  reason: string;
  requirementIds: string[];
  raw: unknown;
}
export interface Normalized<T> {
  items: T[];
  rejected: Rejected[];
  /** Human-readable field corrections, e.g. `T3.basis: "decision" → "architecture"`. */
  fixes: string[];
}

type Obj = Record<string, unknown>;
const obj = (v: unknown): Obj | null => (v && typeof v === 'object' && !Array.isArray(v) ? (v as Obj) : null);
const text = (v: unknown): string => (typeof v === 'string' ? v.trim() : typeof v === 'number' || typeof v === 'boolean' ? String(v) : Array.isArray(v) && v.every((x) => typeof x === 'string') ? v.join('; ') : '');
const list = (v: unknown): string[] => (Array.isArray(v) ? v.map(text).filter(Boolean) : typeof v === 'string' && v.trim() ? v.split(/\s*[;\n]\s*/).filter(Boolean) : []);
const idList = (v: unknown): string[] => [...new Set((Array.isArray(v) ? v.map(text) : typeof v === 'string' ? v.split(/[\s,;]+/) : []).filter(Boolean))];
const num = (v: unknown): number | null => {
  const n = typeof v === 'number' ? v : typeof v === 'string' ? Number(/-?\d+(?:\.\d+)?/.exec(v)?.[0] ?? NaN) : NaN;
  return Number.isFinite(n) ? n : null;
};
const slug = (v: unknown) => text(v).toLowerCase().replace(/[\s_]+/g, '-');
const short = (v: unknown) => JSON.stringify(v ?? null).slice(0, 40);

const PRIORITY_ALIAS: Record<string, (typeof PRIORITIES)[number]> = { critical: 'highest', blocker: 'highest', urgent: 'highest', p0: 'highest', must: 'highest', major: 'high', p1: 'high', should: 'high', normal: 'medium', moderate: 'medium', p2: 'medium', minor: 'low', trivial: 'low', lowest: 'low', could: 'low', p3: 'low' };
const TYPE_ALIAS: Record<string, 'story' | 'task'> = { 'user-story': 'story', feature: 'story', 'technical-task': 'task', technical: 'task', chore: 'task', spike: 'task', 'sub-task': 'task', subtask: 'task', test: 'task' };
const CONF_ALIAS: Record<string, (typeof CONFIDENCE)[number]> = { med: 'medium', moderate: 'medium', certain: 'high', uncertain: 'low' };
const DOMAIN_HINT: [RegExp, Domain][] = [
  [/ci-?cd|pipeline|build/, 'ci-cd'], [/iac|infrastructure-as|terraform/, 'infrastructure-as-code'], [/cloud|infra|network|platform/, 'cloud-infrastructure'],
  [/secur|identity|privacy|complian/, 'security'], [/observab|monitor|logging|telemetry/, 'observability'], [/event|messag|async|queue/, 'events'],
  [/data|database|storage/, 'data'], [/reliab|resilien|disaster|availab/, 'reliability'], [/quality|test|perform/, 'quality'], [/operat|incident|support/, 'operations'],
  [/docum/, 'documentation'], [/release|deploy|launch|mainten/, 'release'], [/software|product|backend|frontend|api|business|integration|service/, 'software-engineering'],
];

/** Work on an item is justified by whatever it cites; used when the model's own label is not usable. */
export function deriveBasis(t: { requirementIds: string[]; decisionIds: string[]; componentIds: string[] }): (typeof TRACE_BASIS)[number] {
  return t.requirementIds.length ? 'requirement' : t.decisionIds.length || t.componentIds.length ? 'architecture' : 'engineering-practice';
}

const snap = (n: number) => [...FIBONACCI].reduce((b, f) => (Math.abs(f - n) < Math.abs(b - n) ? f : b), 1 as number);

/** Corrects enum-like fields in place on anything shaped like a work item (also used for conversational edits). */
export function normalizeEnums(o: Obj, label: string, fixes: string[]): void {
  const enumFix = (field: string, allowed: readonly string[], alias: Record<string, string>, fallback: string | null) => {
    const v = o[field];
    if (v === null && fallback === null) return;
    if (allowed.includes(v as string)) return;
    const s = slug(v);
    const next = allowed.includes(s) ? s : alias[s] ?? fallback;
    if (next === null) return;
    o[field] = next;
    fixes.push(`${label}.${field}: ${short(v)} → "${next}"`);
  };
  enumFix('basis', TRACE_BASIS, {}, deriveBasis({ requirementIds: idList(o.requirementIds), decisionIds: idList(o.decisionIds), componentIds: idList(o.componentIds) }));
  enumFix('priority', PRIORITIES, PRIORITY_ALIAS, 'medium');
  enumFix('confidence', CONFIDENCE, CONF_ALIAS, 'low');
}

function range(lo: unknown, hi: unknown): { low: number; high: number } | null {
  let a = num(lo);
  let b = num(hi);
  if (a === null && b === null) return null;
  a = a ?? b!;
  b = b ?? a;
  if (a > b) [a, b] = [b, a];
  return b > 0 ? { low: Math.max(0.5, a), high: Math.max(0.5, b) } : null;
}

/** Validates and repairs one epic's work items. `taken` holds keys already in use in this epic. */
export function normalizeItems(input: unknown, taken: Set<string> = new Set()): Normalized<ItemOut> {
  const out: Normalized<ItemOut> = { items: [], rejected: [], fixes: [] };
  const arr = Array.isArray(input) ? input : [];
  const renamed = new Map<string, string>();
  let next = 1;
  const freshKey = () => { while (taken.has(`T${next}`)) next++; return `T${next}`; };
  for (const [n, el] of arr.entries()) {
    const o = obj(el);
    const title = text(o?.title);
    const reqs = idList(o?.requirementIds);
    if (!o || title.length < 3) {
      out.rejected.push({ key: text(o?.key) || `#${n + 1}`, title: title || '(no title)', reason: 'The entry has no usable title.', requirementIds: reqs, raw: el });
      continue;
    }
    const rawKey = text(o.key);
    const key = rawKey && !taken.has(rawKey) ? rawKey : freshKey();
    if (rawKey && key !== rawKey) renamed.set(rawKey, key);
    const c: Obj = { ...o };
    normalizeEnums(c, key, out.fixes);
    const t = slug(o.type);
    const type = t === 'story' || t === 'task' ? t : TYPE_ALIAS[t] ?? 'task';
    if (type !== o.type) out.fixes.push(`${key}.type: ${short(o.type)} → "${type}"`);

    // Subtasks keep their content even when an estimate is unusable; the parent's own range fills the gap.
    const subs = (Array.isArray(o.subtasks) ? o.subtasks : []).map(obj).filter((s): s is Obj => !!s && text(s.title).length > 1).map((s) => ({ s, h: range(s.hoursLow, s.hoursHigh) }));
    let h = range(o.hoursLow, o.hoursHigh);
    const known = subs.filter((x) => x.h);
    if (!h && known.length && known.length === subs.length) {
      h = { low: known.reduce((a, x) => a + x.h!.low, 0), high: known.reduce((a, x) => a + x.h!.high, 0) };
      out.fixes.push(`${key}.hours: taken from its subtasks`);
    }
    if (!h) {
      out.rejected.push({ key, title, reason: 'hoursLow and hoursHigh must be positive numbers.', requirementIds: reqs, raw: el });
      continue;
    }
    const missing = subs.length - known.length;
    if (missing) {
      const restLow = Math.max(0.5 * missing, h.low - known.reduce((a, x) => a + x.h!.low, 0)) / missing;
      const restHigh = Math.max(restLow * missing, h.high - known.reduce((a, x) => a + x.h!.high, 0)) / missing;
      for (const x of subs) if (!x.h) x.h = { low: Math.round(restLow * 10) / 10, high: Math.round(restHigh * 10) / 10 };
      out.fixes.push(`${key}.subtasks: ${missing} missing estimate(s) derived from the parent's range`);
    }
    const sp = num(o.storyPoints);
    const points = sp && sp > 0 ? snap(sp) : snap(h.high / 6);
    if (points !== o.storyPoints) out.fixes.push(`${key}.storyPoints: ${short(o.storyPoints)} → ${points}`);
    const wait = num(o.externalWaitDays);
    taken.add(key);
    out.items.push({
      key,
      type,
      title,
      description: text(o.description),
      expectedOutcome: text(o.expectedOutcome),
      acceptanceCriteria: list(o.acceptanceCriteria),
      implementationNotes: text(o.implementationNotes) || null,
      priority: c.priority as ItemOut['priority'],
      role: text(o.role) || 'Backend Engineer',
      storyPoints: points,
      hoursLow: h.low,
      hoursHigh: h.high,
      confidence: c.confidence as ItemOut['confidence'],
      estimateRationale: text(o.estimateRationale),
      labels: list(o.labels),
      requirementIds: reqs,
      decisionIds: idList(o.decisionIds),
      componentIds: idList(o.componentIds),
      basis: c.basis as ItemOut['basis'],
      externalWaitDays: wait && wait > 0 ? wait : null,
      externalWaitReason: text(o.externalWaitReason) || null,
      blockedBy: idList(o.blockedBy),
      subtasks: subs.map(({ s, h: sh }) => ({ title: text(s.title), description: text(s.description), role: text(s.role) || null, hoursLow: sh!.low, hoursHigh: sh!.high })),
    });
  }
  // Prerequisites that point nowhere are links, not work: drop the link and keep the item.
  for (const i of out.items) {
    i.blockedBy = i.blockedBy.map((b) => renamed.get(b) ?? b);
    const ok = i.blockedBy.filter((b) => b !== i.key && taken.has(b));
    if (ok.length !== i.blockedBy.length) out.fixes.push(`${i.key}.blockedBy: removed unknown prerequisite(s)`);
    i.blockedBy = ok;
  }
  return out;
}

/** Validates and repairs outline epics. Keys are re-issued by the caller. */
export function normalizeEpics(input: unknown): Normalized<EpicOutline> {
  const out: Normalized<EpicOutline> = { items: [], rejected: [], fixes: [] };
  for (const [n, el] of (Array.isArray(input) ? input : []).entries()) {
    const o = obj(el);
    const title = text(o?.title);
    const reqs = idList(o?.requirementIds);
    if (!o || title.length < 3) {
      out.rejected.push({ key: text(o?.key) || `#${n + 1}`, title: title || '(no title)', reason: 'The epic has no usable title.', requirementIds: reqs, raw: el });
      continue;
    }
    const key = text(o.key) || `#${n + 1}`;
    const d = slug(o.domain);
    const domain = (DOMAINS as readonly string[]).includes(d) ? (d as Domain) : DOMAIN_HINT.find(([re]) => re.test(d))?.[1] ?? DOMAIN_HINT.find(([re]) => re.test(title.toLowerCase()))?.[1] ?? 'software-engineering';
    if (domain !== o.domain) out.fixes.push(`${key}.domain: ${short(o.domain)} → "${domain}"`);
    out.items.push({ key, title, objective: text(o.objective), domain, requirementIds: reqs, componentIds: idList(o.componentIds), decisionIds: idList(o.decisionIds), dependsOn: idList(o.dependsOn) });
  }
  return out;
}

/** Normalises the item specifications inside conversational plan operations, so a bad label never drops an operation. */
export function normalizeOps(input: unknown): unknown {
  const root = obj(input);
  if (!root || !Array.isArray(root.operations)) return input;
  const fixes: string[] = [];
  const spec = (s: unknown) => {
    const o = obj(s);
    if (!o) return;
    const c = o.confidence;
    normalizeEnums(o, 'item', fixes);
    if (c === null) o.confidence = null;
  };
  for (const op of root.operations) {
    const o = obj(op);
    if (!o) continue;
    spec(o.item);
    if (Array.isArray(o.parts)) o.parts.forEach(spec);
  }
  return root;
}
