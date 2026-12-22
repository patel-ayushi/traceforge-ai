import type { ArchitectureModel, CoverageReport, CoverageResult, Discipline, EngineeringPlan, Obligation, Requirement, ReviewFinding, WorkItem } from './types';
import { DISCIPLINE_LABEL, DISCIPLINE_ROLE, buildObligations } from './obligations';
import { estimate, generateWorkItems, planTotals } from './decompose';
import { hash, jaccard, nowIso, pad, round, stems, uniq } from './util';

/**
 * Engineering Coverage Intelligence (deterministic auditor).
 *
 * Coverage % = fully covered applicable obligations / all applicable obligations × 100.
 * "Full" requires ONE work item (with its sub-tasks) whose acceptance criteria / definition of
 * done evidence every group of the obligation. Scope-only mentions are "partial". Jira links and
 * generator intent tags are never used as evidence.
 */

export const DISCIPLINES: Discipline[] = ['infrastructure', 'source-control', 'cicd', 'application', 'data', 'observability', 'incident', 'security', 'reliability', 'quality', 'documentation', 'readiness'];
const WEIGHT = { critical: 4, high: 3, medium: 2, low: 1 };

function norm(s: string): string {
  return s.toLowerCase().replace(/[‐-―]/g, '-').replace(/\s+/g, ' ');
}

const TERM_RE = new Map<string, RegExp>();
/** Evidence terms are word prefixes: "retr" matches "retries" but "shed" must not match "published". */
function termRe(term: string): RegExp {
  let re = TERM_RE.get(term);
  if (!re) TERM_RE.set(term, (re = new RegExp(`(^|[^a-z0-9])${term.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}`)));
  return re;
}
function groupMatched(text: string, group: string[]): boolean {
  return group.some((term) => termRe(term).test(text));
}

export function itemTexts(item: WorkItem, children: WorkItem[]): { ac: string; scope: string } {
  // Definition of done is generic boilerplate ("reviewed and merged"), so it never counts as evidence.
  const ac = norm([...item.acceptanceCriteria, ...children.flatMap((c) => c.acceptanceCriteria)].join(' \n '));
  const scope = norm([item.title, item.objective, item.businessContext, ...item.scope, ...item.testing, ...item.operations, ...children.map((c) => c.title)].join(' \n '));
  return { ac, scope };
}

export function auditObligation(o: Obligation, items: WorkItem[], childrenOf: Map<string, WorkItem[]>): CoverageResult {
  if (o.applicability === 'not-applicable') return { obligationId: o.id, status: 'not-applicable', itemIds: [], matchedGroups: 0, totalGroups: o.evidence.length, evidence: [], reason: o.naReason || 'Not applicable to the approved design.' };
  if (o.applicability === 'unknown') return { obligationId: o.id, status: 'unverifiable', itemIds: [], matchedGroups: 0, totalGroups: o.evidence.length, evidence: [], reason: o.naReason || 'Applicability unknown — needs confirmation.' };
  let best: { item: WorkItem; acHits: number; allHits: number } | null = null;
  // Component-scoped obligations (e.g. "Checkout module: unit tests") can only be evidenced by work for that component.
  const scoped = o.id.includes('-cmp-') && o.componentIds.length > 0;
  const candidates = items.filter((i) => i.type !== 'Initiative' && i.type !== 'Epic' && i.type !== 'Sub-task' && (!scoped || i.componentIds.some((c) => o.componentIds.includes(c))));
  for (const item of candidates) {
    const { ac, scope } = itemTexts(item, childrenOf.get(item.id) ?? []);
    let acHits = 0;
    let allHits = 0;
    for (const g of o.evidence) {
      const inAc = groupMatched(ac, g);
      if (inAc) acHits++;
      if (inAc || groupMatched(scope, g)) allHits++;
    }
    // component-scoped obligations prefer items for that component
    const bonus = (it: WorkItem) => (o.componentIds.length && it.componentIds.some((c) => o.componentIds.includes(c)) ? 0.5 : 0) + (it.discipline === o.discipline ? 0.3 : 0);
    const score = acHits * 2 + allHits + bonus(item);
    const bestScore = best ? best.acHits * 2 + best.allHits + bonus(best.item) : -1;
    if (score > bestScore) best = { item, acHits, allHits };
  }
  const total = o.evidence.length;
  if (!best || total === 0) return { obligationId: o.id, status: total === 0 ? 'unverifiable' : 'missing', itemIds: [], matchedGroups: 0, totalGroups: total, evidence: [], reason: total === 0 ? 'No verifiable evidence criteria defined.' : 'No work item addresses this obligation.' };
  const { item, acHits, allHits } = best;
  const ac = item.acceptanceCriteria.concat((childrenOf.get(item.id) ?? []).flatMap((c) => c.acceptanceCriteria));
  const evidenceLines = ac.filter((line) => o.evidence.some((g) => groupMatched(norm(line), g))).slice(0, 3);
  if (acHits === total) return { obligationId: o.id, status: 'full', itemIds: [item.id], matchedGroups: acHits, totalGroups: total, evidence: evidenceLines, reason: 'Acceptance criteria of the linked item evidence every required element.' };
  if (allHits === total || acHits >= Math.ceil(total / 2)) {
    const missingTerms = o.evidence.filter((g) => !groupMatched(itemTexts(item, childrenOf.get(item.id) ?? []).ac, g)).map((g) => g[0]);
    return { obligationId: o.id, status: 'partial', itemIds: [item.id], matchedGroups: acHits, totalGroups: total, evidence: evidenceLines, reason: `Acceptance criteria do not verify: ${missingTerms.join(', ')}.` };
  }
  return { obligationId: o.id, status: 'missing', itemIds: [], matchedGroups: acHits, totalGroups: total, evidence: [], reason: 'No work item’s acceptance criteria address this obligation.' };
}

export function childrenIndex(items: WorkItem[]): Map<string, WorkItem[]> {
  const map = new Map<string, WorkItem[]>();
  for (const i of items) if (i.parentId) map.set(i.parentId, [...(map.get(i.parentId) ?? []), i]);
  return map;
}

export function computeCoverage(obligations: Obligation[], items: WorkItem[], reqs: Requirement[], model: ArchitectureModel, iterations: CoverageReport['iterations'] = []): CoverageReport {
  const childrenOf = childrenIndex(items);
  const results = obligations.map((o) => auditObligation(o, items, childrenOf));
  const byId = new Map(obligations.map((o) => [o.id, o]));
  const applicable = results.filter((r) => r.status !== 'not-applicable' && byId.get(r.obligationId)!.applicability === 'applicable');
  const full = applicable.filter((r) => r.status === 'full');
  const wTotal = applicable.reduce((a, r) => a + WEIGHT[byId.get(r.obligationId)!.criticality], 0);
  const wFull = full.reduce((a, r) => a + WEIGHT[byId.get(r.obligationId)!.criticality], 0);
  const byDiscipline = Object.fromEntries(DISCIPLINES.map((d) => {
    const rs = results.filter((r) => byId.get(r.obligationId)!.discipline === d);
    const app = rs.filter((r) => r.status !== 'not-applicable' && byId.get(r.obligationId)!.applicability === 'applicable');
    const f = app.filter((r) => r.status === 'full').length;
    return [d, { full: f, partial: rs.filter((r) => r.status === 'partial').length, missing: rs.filter((r) => r.status === 'missing').length, unverifiable: rs.filter((r) => r.status === 'unverifiable').length, na: rs.filter((r) => r.status === 'not-applicable').length, applicable: app.length, percent: app.length ? round((f / app.length) * 100, 1) : 100 }];
  })) as CoverageReport['byDiscipline'];
  const reqKind = (o: Obligation) => o.requirementIds.map((id) => reqs.find((r) => r.id === id)?.kind);
  const fnObl = applicable.filter((r) => { const o = byId.get(r.obligationId)!; return o.discipline === 'application' && reqKind(o).some((k) => k === 'functional' || k === 'business-rule'); });
  const nfrObl = applicable.filter((r) => reqKind(byId.get(r.obligationId)!).some((k) => k === 'nfr' || k === 'security' || k === 'operational' || k === 'capacity'));
  const pct = (xs: CoverageResult[]) => ({ full: xs.filter((r) => r.status === 'full').length, applicable: xs.length, percent: xs.length ? round((xs.filter((r) => r.status === 'full').length / xs.length) * 100, 1) : 100 });
  const criticalGaps = applicable.filter((r) => r.status !== 'full' && byId.get(r.obligationId)!.criticality === 'critical').map((r) => r.obligationId);
  return {
    computedAt: nowIso(),
    overall: { full: full.length, applicable: applicable.length, percent: applicable.length ? round((full.length / applicable.length) * 100, 1) : 0, riskWeightedPercent: wTotal ? round((wFull / wTotal) * 100, 1) : 0 },
    byDiscipline,
    functional: pct(fnObl),
    nonFunctional: pct(nfrObl),
    results,
    criticalGaps,
    review: reviewPlan(items, obligations, results, reqs, model),
    iterations,
  };
}

/** Independent review pass over the backlog. */
const VAGUE = /\b(appropriate(ly)?|as needed|properly|robust|user[- ]friendly|seamless(ly)?|efficient(ly)?|optimal(ly)?|etc\.?|and so on|works as expected|best practices?|if possible|where possible|tbd|to be decided)\b/i;

export function reviewPlan(items: WorkItem[], obligations: Obligation[], results: CoverageResult[], reqs: Requirement[], model: ArchitectureModel): ReviewFinding[] {
  const f: ReviewFinding[] = [];
  const add = (x: Omit<ReviewFinding, 'id'>) => f.push({ id: `RVW-${pad(f.length + 1)}`, ...x });
  const byId = new Map(obligations.map((o) => [o.id, o]));
  for (const r of results.filter((x) => x.status === 'missing')) {
    const o = byId.get(r.obligationId)!;
    add({ type: 'missing-work', severity: o.criticality === 'critical' ? 'critical' : 'warning', message: `Missing: ${o.statement}`, refs: [o.id, ...o.requirementIds] });
  }
  for (const r of results.filter((x) => x.status === 'partial')) {
    const o = byId.get(r.obligationId)!;
    add({ type: 'incomplete-acceptance', severity: o.criticality === 'critical' ? 'critical' : 'warning', message: `${o.statement} — ${r.reason}`, refs: [o.id, ...r.itemIds] });
  }
  const leaf = items.filter((i) => i.type === 'Story' || i.type === 'Task' || i.type === 'Bug');
  for (const i of leaf) {
    // Testability: at least one criterion, none vague, each states an observable outcome (more than a few words).
    const vague = i.acceptanceCriteria.filter((a) => VAGUE.test(a) || a.trim().split(/\s+/).length < 4);
    if (!i.acceptanceCriteria.length) add({ type: 'incomplete-acceptance', severity: 'warning', message: `“${i.title}” has no acceptance criteria.`, refs: [i.id] });
    else if (vague.length) add({ type: 'incomplete-acceptance', severity: 'warning', message: `“${i.title}” has untestable acceptance criteria: “${vague[0]}”.`, refs: [i.id] });
  }
  // duplicates
  for (let a = 0; a < leaf.length; a++) for (let b = a + 1; b < leaf.length; b++) {
    if (leaf[a].parentId === leaf[b].parentId) continue;
    if (jaccard(stems(leaf[a].title), stems(leaf[b].title)) >= 0.8) add({ type: 'duplicate', severity: 'info', message: `Possible duplicate: “${leaf[a].title}” and “${leaf[b].title}”.`, refs: [leaf[a].id, leaf[b].id] });
  }
  // unjustified: an item is justified if it fully evidences at least one applicable obligation
  const childrenOf = childrenIndex(items);
  const evidenced = new Set(results.flatMap((r) => r.itemIds));
  for (const i of leaf) {
    if (evidenced.has(i.id)) continue;
    const { ac } = itemTexts(i, childrenOf.get(i.id) ?? []);
    if (obligations.some((o) => o.applicability === 'applicable' && o.evidence.length && o.evidence.every((g) => groupMatched(ac, g)))) evidenced.add(i.id);
  }
  for (const i of leaf) if (!evidenced.has(i.id) && !i.requirementIds.length && !i.decisionIds.length && !i.componentIds.length) add({ type: 'unjustified', severity: 'info', message: `“${i.title}” is not traceable to a requirement, decision, component or obligation.`, refs: [i.id] });
  // missing dependency: application items touching the database must depend (transitively) on database provisioning
  const provisionDb = items.find((i) => i.componentIds.includes('CMP-primaryDb') && i.discipline === 'infrastructure');
  if (provisionDb) {
    const depsOf = (id: string, seen = new Set<string>()): Set<string> => {
      const it = items.find((x) => x.id === id);
      for (const d of it?.dependsOn ?? []) if (!seen.has(d)) { seen.add(d); depsOf(d, seen); }
      return seen;
    };
    for (const i of leaf.filter((x) => x.discipline === 'application' && x.type === 'Task' && x.componentIds.some((c) => model.components.find((m) => m.id === c)?.dependsOn.includes('CMP-primaryDb')))) {
      if (!depsOf(i.id).has(provisionDb.id)) add({ type: 'missing-dependency', severity: 'warning', message: `“${i.title}” uses the primary database but is not blocked by “${provisionDb.title}”.`, refs: [i.id, provisionDb.id] });
    }
  }
  // requirements with no implementation coverage
  for (const r of reqs.filter((x) => !x.tags.includes('exclusion') && ['functional', 'business-rule', 'nfr', 'security', 'operational'].includes(x.kind))) {
    const viaItems = items.some((i) => i.requirementIds.includes(r.id));
    const viaObl = results.some((res) => res.status === 'full' && byId.get(res.obligationId)!.requirementIds.includes(r.id));
    if (!viaItems && !viaObl) add({ type: 'uncovered-requirement', severity: r.priority === 'must' ? 'critical' : 'warning', message: `${r.id} has no work item implementing it.`, refs: [r.id] });
  }
  // orphan components
  for (const c of model.components.filter((x) => x.kind !== 'client')) {
    if (!items.some((i) => i.componentIds.includes(c.id))) add({ type: 'orphan-component', severity: c.kind === 'external' ? 'info' : 'warning', message: `Component “${c.name}” has no engineering work item.`, refs: [c.id] });
  }
  return f;
}

/** Create a corrective work item for an uncovered obligation. */
export function correctiveItem(o: Obligation, items: WorkItem[], version: number): WorkItem {
  const parent = items.find((i) => i.type === 'Epic' && i.discipline === o.discipline && (!o.componentIds.length || i.componentIds.some((c) => o.componentIds.includes(c)))) ?? items.find((i) => i.type === 'Epic' && i.discipline === o.discipline) ?? items.find((i) => i.type === 'Initiative')!;
  const e = estimate(o.criticality === 'critical' ? 3 : 2, {});
  return {
    id: `WI-${hash('corrective|' + o.id)}`, type: o.corrective.type, title: o.corrective.title, parentId: parent.id, discipline: o.discipline,
    businessContext: `Raised by the TraceForge coverage auditor: obligation ${o.id} (${o.criticality}) was not covered by the generated plan. ${o.rationale}`,
    objective: o.statement, scope: o.corrective.scope, acceptanceCriteria: o.corrective.acceptance,
    definitionOfDone: ['Evidence linked in the work item', 'Reviewed by the discipline owner'], dependsOn: [], requirementIds: o.requirementIds, decisionIds: o.decisionIds, componentIds: o.componentIds, obligationHints: [o.id],
    priority: o.criticality === 'critical' ? 'Highest' : o.criticality === 'high' ? 'High' : 'Medium', role: DISCIPLINE_ROLE[o.discipline], points: e.points, hours: e.hours, estimateRationale: e.rationale,
    testing: [], operations: [], sourceVersion: version, origin: 'corrective',
  };
}

/** Generate → audit → propose missing work → re-audit, bounded to `maxIterations`. */
export function buildPlan(runId: string, version: number, model: ArchitectureModel, reqs: Requirement[], opts: { maxIterations?: number; autoCorrect?: boolean } = {}): EngineeringPlan {
  const obligations = buildObligations(model, reqs);
  let items = generateWorkItems({ runId, version, model, requirements: reqs });
  const iterations: CoverageReport['iterations'] = [];
  let report = computeCoverage(obligations, items, reqs, model);
  iterations.push({ iteration: 0, percent: report.overall.percent, added: 0 });
  const max = opts.autoCorrect === false ? 0 : opts.maxIterations ?? 3;
  for (let it = 1; it <= max; it++) {
    const gaps = report.results.filter((r) => r.status === 'missing' || r.status === 'partial');
    if (!gaps.length) break;
    const byId = new Map(obligations.map((o) => [o.id, o]));
    const additions = gaps.map((g) => correctiveItem(byId.get(g.obligationId)!, items, version)).filter((c) => !items.some((i) => i.id === c.id));
    if (!additions.length) break;
    items = [...items, ...additions];
    report = computeCoverage(obligations, items, reqs, model);
    iterations.push({ iteration: it, percent: report.overall.percent, added: additions.length });
  }
  // Auto-fix missing dependency links found by the reviewer (deterministic, recorded on the item).
  const depFindings = report.review.filter((f) => f.type === 'missing-dependency');
  if (depFindings.length && max > 0) {
    for (const fnd of depFindings) {
      const [itemId, depId] = fnd.refs;
      items = items.map((i) => (i.id === itemId ? { ...i, dependsOn: uniq([...i.dependsOn, depId]), operations: [...i.operations, 'Dependency link added by coverage review'] } : i));
    }
    report = computeCoverage(obligations, items, reqs, model, iterations);
  }
  report.iterations = iterations;
  return { runId, designVersion: version, createdAt: nowIso(), items, obligations, coverage: report, totals: planTotals(items), mode: 'deterministic' };
}

/** Controlled test scenario: remove the items that evidence the given obligations (for demos/benchmarks). */
export function withoutCoveringItems(plan: EngineeringPlan, obligationIds: string[]): { items: WorkItem[]; removed: WorkItem[] } {
  const ids = new Set(plan.coverage.results.filter((r) => obligationIds.includes(r.obligationId)).flatMap((r) => r.itemIds));
  const removed = plan.items.filter((i) => ids.has(i.id) || (i.parentId && ids.has(i.parentId)));
  return { items: plan.items.filter((i) => !removed.includes(i)), removed };
}

export function recompute(plan: EngineeringPlan, items: WorkItem[], reqs: Requirement[], model: ArchitectureModel): EngineeringPlan {
  const coverage = computeCoverage(plan.obligations, items, reqs, model, plan.coverage.iterations);
  return { ...plan, items, coverage, totals: planTotals(items) };
}

// ───────────────────────── Traceability graph ─────────────────────────

export interface GraphNode { id: string; kind: 'requirement' | 'decision' | 'component' | 'obligation' | 'item'; label: string; sub?: string; status?: string; discipline?: Discipline; jiraKey?: string }
export interface GraphEdge { from: string; to: string; kind: 'realised-by' | 'decided-by' | 'obliges' | 'covered-by' | 'partial' }

export function traceGraph(model: ArchitectureModel, reqs: Requirement[], plan: EngineeringPlan | null, mapping: Record<string, string> = {}): { nodes: GraphNode[]; edges: GraphEdge[] } {
  const nodes: GraphNode[] = [];
  const edges: GraphEdge[] = [];
  const active = reqs.filter((r) => !r.tags.includes('exclusion') && r.kind !== 'objective' && r.kind !== 'preference');
  for (const r of active) nodes.push({ id: r.id, kind: 'requirement', label: r.id, sub: r.title });
  for (const d of model.decisions) {
    nodes.push({ id: d.id, kind: 'decision', label: d.id, sub: d.title, status: d.status });
    for (const rid of d.requirementIds) if (active.some((r) => r.id === rid)) edges.push({ from: rid, to: d.id, kind: 'decided-by' });
  }
  for (const c of model.components.filter((x) => x.kind !== 'client')) {
    nodes.push({ id: c.id, kind: 'component', label: c.name, sub: c.kind });
    for (const rid of c.requirementIds) if (active.some((r) => r.id === rid)) edges.push({ from: rid, to: c.id, kind: 'realised-by' });
  }
  if (plan) {
    const status = new Map(plan.coverage.results.map((r) => [r.obligationId, r]));
    for (const o of plan.obligations) {
      const res = status.get(o.id)!;
      nodes.push({ id: o.id, kind: 'obligation', label: o.id.replace(/^OBL-/, ''), sub: o.statement, status: res.status, discipline: o.discipline });
      const anchors = o.componentIds.filter((c) => nodes.some((n) => n.id === c));
      if (anchors.length) for (const c of anchors) edges.push({ from: c, to: o.id, kind: 'obliges' });
      else for (const rid of o.requirementIds) if (nodes.some((n) => n.id === rid)) edges.push({ from: rid, to: o.id, kind: 'obliges' });
      if (!anchors.length && !o.requirementIds.length) for (const d of o.decisionIds) if (nodes.some((n) => n.id === d)) edges.push({ from: d, to: o.id, kind: 'obliges' });
      for (const iid of res.itemIds) edges.push({ from: o.id, to: iid, kind: res.status === 'full' ? 'covered-by' : 'partial' });
    }
    for (const i of plan.items.filter((x) => x.type !== 'Sub-task' && x.type !== 'Initiative')) nodes.push({ id: i.id, kind: 'item', label: mapping[i.id] ?? i.type, sub: i.title, discipline: i.discipline, jiraKey: mapping[i.id] });
  }
  return { nodes, edges: edges.filter((e) => nodes.some((n) => n.id === e.from) && nodes.some((n) => n.id === e.to)) };
}

export { DISCIPLINE_LABEL, uniq };
