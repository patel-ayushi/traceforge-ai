import type { DesignState, Requirement } from '../schemas';
import { allItems } from './compute';
import { STANDARD_TYPES, type CoverageReview, type CoverageRow, type PlanCoverage, type PlanDoc, type WorkItem } from './types';

/**
 * Engineering coverage checks. An ID that appears somewhere in the plan is not coverage: a requirement needs an
 * actionable story, task or bug of the right kind (implementation, and verification for measurable targets) with
 * verifiable acceptance criteria. These rules are deterministic and find what is certainly absent. They cannot prove
 * that the cited work is sufficient; that judgement comes from a separate content review and is recorded as such.
 * Nothing here depends on a particular product, provider or technology.
 */

// ───────────────────────── Text helpers ─────────────────────────

const STOP = new Set('a an and are as at be by for from in into is it its must of on or our per shall should so that the their them then this to via was were when which while will with within all any each every new using use used support supports allow allows enable provide ensure system application app service services user users'.split(' '));
const VERBS = new Set('add automate build configure create define deliver deploy design develop establish implement integrate introduce make prepare produce set setup up write'.split(' '));
const stem = (w: string) => (w.length > 5 ? w.replace(/(?:ments?|ings?|ions?|ed|es|s)$/, '') : w.length > 3 ? w.replace(/s$/, '') : w);
export function terms(s: string): Set<string> {
  return new Set(s.toLowerCase().replace(/[‐-―]/g, '-').split(/[^a-z0-9]+/).filter((w) => w.length > 1 && !STOP.has(w)).map(stem));
}
const titleTerms = (s: string) => {
  const words = s.toLowerCase().split(/[^a-z0-9]+/).filter(Boolean);
  while (words.length > 2 && VERBS.has(words[0])) words.shift();
  return terms(words.join(' '));
};
export const shared = (a: Set<string>, b: Set<string>) => [...a].filter((x) => b.has(x)).length;

/** 0–1 similarity of two titles, ignoring the leading verb ("Develop X" and "Implement X" are the same work). */
export function titleSimilarity(a: string, b: string): number {
  return similarity({ k: titleTerms(a), t: a.trim().toLowerCase() }, { k: titleTerms(b), t: b.trim().toLowerCase() });
}
function similarity(a: { k: Set<string>; t: string }, b: { k: Set<string>; t: string }): number {
  if (a.k.size < 2 || b.k.size < 2) return a.t === b.t ? 1 : 0;
  const n = shared(a.k, b.k);
  return n / (a.k.size + b.k.size - n);
}
export const DUPLICATE_AT = 0.85;
const SIMILAR_AT = 0.7;

const itemText = (i: WorkItem) => [i.title, i.description, i.expectedOutcome, ...i.acceptanceCriteria, ...i.children.flatMap((c) => [c.title, c.description])].join('\n');
const actionText = (i: WorkItem) => [i.title, ...i.children.map((c) => c.title), ...i.acceptanceCriteria].join('\n');

// ───────────────────────── Scope ─────────────────────────

const OUT_OF_SCOPE = /^\s*(?:\[?out[- ]of[- ]scope|not in scope|excluded?\b|non-goals?\b|will not\b|won'?t\b)/i;
export type Scope = 'active' | 'superseded' | 'excluded';
export function requirementScope(r: Requirement): Scope {
  if (r.supersededBy) return 'superseded';
  return OUT_OF_SCOPE.test(r.statement) || r.tags?.some((t) => /^(?:out-of-scope|excluded|non-goal)$/i.test(t)) ? 'excluded' : 'active';
}
export const activeRequirements = (d: DesignState) => d.requirements.filter((r) => requirementScope(r) === 'active');
export const mandatory = (r: Pick<Requirement, 'priority'>) => r.priority === 'must';

// ───────────────────────── What a requirement needs ─────────────────────────

const PERF = /\b(?:p\d{2}|latency|response time|throughput|(?:orders|requests|messages|transactions|events|users) per (?:second|minute|hour)|peak|concurren\w+|load|within (?:\d+|a few|seconds|milliseconds)|\d+ ?ms)\b/i;
const RECOVERY = /\b(?:rpo|rto|disaster|recovery (?:point|time)|backups?|failover|restor\w+)\b/i;
const PERF_EVIDENCE = /\b(?:load|performance|stress|soak|capacity|scale|scalability|throughput|latency)[ -]?(?:tests?|testing|validation|benchmarks?)\b|\bbenchmark|\bunder (?:peak|load|expected load)|\bpeak (?:load|volume|design volume|traffic)/i;
const RECOVERY_EVIDENCE = /\b(?:restor\w*|recovery|failover|disaster[- ]recovery|dr)\b[^.\n]{0,40}\b(?:tests?|tested|testing|drills?|exercise|rehears\w*|validat\w*|verif\w*)|\b(?:tests?|drills?|exercise|rehears\w*|validat\w*|verif\w*)\b[^.\n]{0,60}\b(?:restor\w*|recovery|failover)/i;

export interface Needs {
  implementation: boolean;
  /** Measurable targets need a check that would fail if the target were missed. */
  verification: 'performance' | 'recovery' | null;
  docsCount: boolean;
}
export function needsOf(r: Requirement): Needs {
  const measurable = r.kind === 'nfr' || r.kind === 'capacity';
  const verification = RECOVERY.test(r.statement) && r.kind !== 'functional' ? 'recovery' : measurable && PERF.test(r.statement) ? 'performance' : null;
  return { implementation: verification !== 'performance', verification, docsCount: r.kind === 'operational' || r.kind === 'constraint' };
}

export type WorkMode = 'implementation' | 'test' | 'docs';
/** What an item produces, judged from its title: running product or infrastructure, a check, or a document. */
export function workMode(i: Pick<WorkItem, 'title'>): WorkMode {
  const t = i.title.toLowerCase();
  if (/^(?:document|describe|draft)\b/.test(t) || /^(?:write|prepare|create|publish|update)\b.*\b(?:runbooks?|documentation|docs|guide|playbook|handbook)\b/.test(t)) return 'docs';
  if (/^(?:test|validate|verify|benchmark|rehearse|load[- ]test|smoke[- ]test)\b/.test(t)) return 'test';
  const head = t.replace(/\b(?:with|and|including|plus)\b.*$/, '');
  return /\b(?:tests|testing|test suite|test plan|e2e|drills?|benchmarks?)\b/.test(head) || /\b(?:unit|integration|contract|end-to-end|regression|load|performance|security|penetration) test\b/.test(head) ? 'test' : 'implementation';
}

const GENERIC_AC = /^(?:all |the |unit |automated )*(?:tests? (?:are )?pass(?:es|ed)?|code (?:is )?reviewed|works?(?: as expected| correctly)?|done|completed?|implemented|deployed)\.?$/i;
export const meaningfulCriteria = (i: WorkItem) => i.acceptanceCriteria.filter((a) => !GENERIC_AC.test(a.trim()) && a.trim().split(/\s+/).length >= 4);

export function fingerprint(s: string): string {
  let h = 0x811c9dc5;
  for (let i = 0; i < s.length; i++) h = Math.imul(h ^ s.charCodeAt(i), 0x01000193) >>> 0;
  return h.toString(36);
}
/** Identity of the work behind one requirement; a review is only valid for exactly this work. */
export const workSignature = (items: WorkItem[]) => fingerprint(items.map((i) => `${i.ref}|${actionText(i)}`).sort().join('\n'));

// ───────────────────────── Rules ─────────────────────────

export const standardItems = (doc: Pick<PlanDoc, 'initiative'>) => allItems(doc).filter((i) => STANDARD_TYPES.includes(i.type));

function rulesFor(r: Requirement, cited: WorkItem[]): Omit<CoverageRow, 'checkedBy'> {
  const n = needsOf(r);
  const base = { id: r.id, statement: r.statement.length > 160 ? `${r.statement.slice(0, 159)}…` : r.statement, priority: r.priority };
  const impl = cited.filter((i) => workMode(i) === 'implementation' || (n.docsCount && workMode(i) === 'docs'));
  const evidence = n.verification === 'performance' ? PERF_EVIDENCE : n.verification === 'recovery' ? RECOVERY_EVIDENCE : null;
  const verify = cited.filter((i) => (evidence ? evidence.test(actionText(i)) : workMode(i) === 'test'));
  const row = (status: CoverageRow['status'], gap: string | null) => ({ ...base, status, implementedBy: impl.map((i) => i.ref), verifiedBy: verify.map((i) => i.ref), gap });
  if (!cited.length) return row('missing', 'No story or task delivers this requirement.');
  const gaps: string[] = [];
  if (n.implementation && !impl.length) gaps.push(`Only ${cited.some((i) => workMode(i) === 'test') ? 'testing' : 'documentation'} work exists; nothing implements it.`);
  if (evidence && !verify.length) gaps.push(n.verification === 'performance' ? 'No load or performance test verifies the target.' : 'No recovery or restore exercise verifies the target.');
  if (!cited.some((i) => meaningfulCriteria(i).length)) gaps.push('The linked work has no verifiable acceptance criteria.');
  return row(gaps.length ? 'partial' : 'covered', gaps.join(' ') || null);
}

/** Epics whose own stories and tasks share nothing with what the epic says it delivers. */
export function epicsWithoutMatchingWork(doc: PlanDoc): WorkItem[] {
  return doc.initiative.children.filter((e) => {
    if (e.type !== 'epic') return false;
    const goal = terms(`${e.title} ${e.description} ${e.expectedOutcome}`);
    // "data" also matches "database": related word forms count, because this finding asks for more work.
    const related = (w: string) => [...goal].some((g) => g === w || (Math.min(g.length, w.length) >= 4 && (g.startsWith(w) || w.startsWith(g))));
    return !e.children.some((i) => [...terms(actionText(i))].some(related));
  });
}

/** Pairs of items that describe the same work (first `limit` pairs, in document order). */
export function duplicatePairs(doc: PlanDoc, at = SIMILAR_AT, limit = 10): { a: WorkItem; b: WorkItem; similarity: number }[] {
  const items = standardItems(doc).map((i) => ({ i, m: workMode(i), k: titleTerms(i.title), t: i.title.trim().toLowerCase() }));
  const out: { a: WorkItem; b: WorkItem; similarity: number }[] = [];
  for (let x = 0; x < items.length; x++) for (let y = x + 1; y < items.length; y++) {
    if (items[x].m !== items[y].m) continue;
    const s = similarity(items[x], items[y]);
    if (s >= at && out.push({ a: items[x].i, b: items[y].i, similarity: s }) >= limit) return out;
  }
  return out;
}

/** Delivery work every production system of this shape needs. Applicability comes from the approved components. */
export function lifecycleGaps(doc: PlanDoc, design: DesignState): { id: string; need: string }[] {
  const kinds = new Set(design.architecture.components.map((c) => c.kind));
  const own = design.architecture.components.some((c) => c.kind !== 'external');
  const data = kinds.has('datastore');
  const text = standardItems(doc).map(actionText).join('\n');
  const checks: [string, boolean, RegExp, string][] = [
    ['environments', own, /provision|environments?\b|infrastructure/i, 'Provision the runtime environments and infrastructure for the approved components.'],
    ['pipeline', own, /\bci\b|\bcd\b|pipelines?|continuous (?:integration|delivery)/i, 'Build and deploy through an automated pipeline.'],
    ['secrets', data || kinds.has('external'), /secrets?|credentials?|vault|key management/i, 'Manage application secrets and credentials.'],
    ['schema', data, /schema|migrations?|data model|tables?/i, 'Create the database schema with repeatable migrations.'],
    ['messaging', kinds.has('queue') || kinds.has('stream'), /queues?|topics?|events?|streams?|dead[- ]letter|messag/i, 'Provision messaging with failure handling.'],
    ['monitoring', own, /monitor|metrics?|dashboards?|telemetry|tracing|observab/i, 'Instrument services with logs, metrics and dashboards.'],
    ['alerting', own, /alerts?|alerting|paging|on-?call|incident/i, 'Configure alerting and the incident path.'],
    ['runbooks', own, /runbooks?|playbooks?|readiness|troubleshoot/i, 'Write runbooks and complete an operational readiness check.'],
    ['backup', data, /backups?|restor|recovery/i, 'Configure backups and verify a restore.'],
    ['tests', own, /(?:unit|integration|contract|end-to-end|e2e|regression)[ -](?:tests?|testing|suite|regression)|test suite/i, 'Automate integration or end-to-end tests.'],
    ['release', own, /roll ?back|smoke|canary|blue.?green|production release|deployment (?:validation|verification)/i, 'Verify production deployments, with a rollback path.'],
  ];
  return checks.filter(([, on, re]) => on && !re.test(text)).map(([id, , , need]) => ({ id, need }));
}

/** Work that appears to deliver something the approved scope explicitly excludes. */
function excludedScopeWork(doc: PlanDoc, design: DesignState): string[] {
  const goals = [...design.analysis.nonGoals.map((g) => g.text), ...design.requirements.filter((r) => requirementScope(r) === 'excluded').map((r) => r.statement)].map((t) => ({ t, k: terms(t.replace(OUT_OF_SCOPE, '')) })).filter((g) => g.k.size >= 2);
  return standardItems(doc).flatMap((i) => {
    const k = terms(i.title);
    const g = goals.find((x) => shared(x.k, k) / x.k.size >= 0.75);
    return g ? [`${i.ref} "${i.title}" may deliver excluded scope ("${g.t.replace(/\.$/, '')}").`] : [];
  });
}

// ───────────────────────── Report ─────────────────────────

const NOTE = 'Rows are checked by deterministic rules (implementing work, verification of measurable targets, verifiable acceptance criteria). Rows marked "review" were also read by an AI reviewer. Neither is a guarantee of complete engineering coverage.';

export function evaluateCoverage(doc: PlanDoc, design: DesignState, prior?: Partial<PlanCoverage>): PlanCoverage {
  const items = standardItems(doc);
  const reviews: Record<string, CoverageReview> = {};
  const rows: CoverageRow[] = design.requirements.map((r) => {
    const scope = requirementScope(r);
    if (scope !== 'active') return { id: r.id, statement: r.statement.slice(0, 160), priority: r.priority, status: scope, implementedBy: [], verifiedBy: [], gap: null, checkedBy: 'rules' };
    const cited = items.filter((i) => i.trace.requirements.includes(r.id));
    const row: CoverageRow = { ...rulesFor(r, cited), checkedBy: 'rules' };
    const rev = prior?.reviews?.[r.id];
    // A review speaks only about the exact work it read. It can lower a result the rules passed, never raise one.
    if (rev && rev.signature === workSignature(cited)) {
      reviews[r.id] = rev;
      if (row.status === 'covered') {
        row.checkedBy = 'review';
        if (rev.verdict !== 'covered') { row.status = rev.verdict; row.gap = rev.gap || 'The review found that the linked work does not fully deliver this requirement.'; }
      }
    }
    return row;
  });
  const open = rows.filter((r) => r.priority === 'must' && (r.status === 'partial' || r.status === 'missing')).map((r) => r.id);
  const hollow = epicsWithoutMatchingWork(doc);
  const cited = new Set(items.flatMap((i) => i.trace.components));
  const idle = design.architecture.components.filter((c) => c.kind !== 'external' && !cited.has(c.id));
  const findings = [
    ...hollow.map((e) => `${e.ref} "${e.title}" has no work item that matches its objective.`),
    ...lifecycleGaps(doc, design).map((g) => `Delivery work may be missing: ${g.need}`),
    ...(idle.length ? [`No work item cites ${idle.length} approved component(s): ${idle.map((c) => c.name).join(', ')}.`] : []),
    ...duplicatePairs(doc).map((d) => `${d.a.ref} and ${d.b.ref} look like the same work ("${d.a.title}" / "${d.b.title}").`),
    ...excludedScopeWork(doc, design),
  ];
  return { status: open.length || hollow.length ? 'needs-review' : 'complete', rows, openRequirements: open, openEpics: hollow.map((e) => e.ref), findings, repairRounds: prior?.repairRounds ?? 0, reviewCompleted: prior?.reviewCompleted ?? false, reviews, rejectedItems: prior?.rejectedItems ?? [], note: NOTE };
}

export function coverageWarnings(c: PlanCoverage): string[] {
  const out: string[] = [];
  const open = c.rows.filter((r) => c.openRequirements.includes(r.id));
  if (open.length) out.push(`${open.length} must-have requirement(s) still need engineering work: ${open.slice(0, 8).map((r) => r.id).join(', ')}${open.length > 8 ? '…' : ''}.`);
  out.push(...c.findings.slice(0, 12));
  if (!c.reviewCompleted) out.push('The content review of requirement coverage did not finish; only rule-based checks were applied.');
  return out;
}

/** Items most likely to deliver a requirement they do not cite. Only a shortlist for review, never evidence. */
export function candidatesFor(r: Requirement, items: WorkItem[], design: DesignState, n = 5): WorkItem[] {
  const comps = new Set(design.architecture.components.filter((c) => c.requirementIds.includes(r.id)).map((c) => c.id));
  const want = terms(r.statement);
  return items
    .map((i) => ({ i, s: shared(want, terms(itemText(i))) + (i.trace.components.some((c) => comps.has(c)) ? 1 : 0) }))
    .filter((x) => x.s >= 2)
    .sort((a, b) => b.s - a.s)
    .slice(0, n)
    .map((x) => x.i);
}

const flat = (s: string) => s.toLowerCase().replace(/[^a-z0-9]+/g, ' ').trim();
/** A missing link is added only when the reviewer quotes the item's own text and that work is of the right kind. */
export function linkIsSupported(r: Requirement, item: WorkItem | undefined, evidence: string | null): boolean {
  if (!item || !STANDARD_TYPES.includes(item.type) || !evidence) return false;
  const q = flat(evidence);
  if (q.length < 12 || !flat(itemText(item)).includes(q)) return false;
  if (needsOf(r).implementation && workMode(item) !== 'implementation' && !(needsOf(r).docsCount && workMode(item) === 'docs')) return false;
  return shared(terms(r.statement), terms(itemText(item))) >= 2;
}
