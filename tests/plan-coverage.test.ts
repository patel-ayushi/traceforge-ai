import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { describe, expect, it, vi } from 'vitest';
import { z } from 'zod';
import { LlmError, type ChatRequest } from '../src/agent/llm';
import { newStats, structuredCall } from '../src/agent/llmjson';
import { allItems, computeSchedule, finalizePlan, indexPlan, validatePlan } from '../src/agent/plan/compute';
import { duplicatePairs, evaluateCoverage, linkIsSupported, needsOf, requirementScope, standardItems, titleSimilarity, workMode } from '../src/agent/plan/coverage';
import { MAX_REPAIR_ROUNDS } from '../src/agent/plan/generate';
import { normalizeItems } from '../src/agent/plan/normalize';
import { collectList, newDiagnostics, salvageJson } from '../src/agent/plan/planCall';
import { PlanService } from '../src/agent/plan/service';
import { statedTeam } from '../src/agent/plan/team';
import { PlanDocSchema, type PlanDiagnostics, type PlanDoc } from '../src/agent/plan/types';
import { MemoryRepo, type ProjectRepo } from '../src/agent/repo';
import type { DesignState, Project } from '../src/agent/schemas';
import { SqliteRepo } from '../server/db';
import { buildJsonLines, lineText } from '../static/ui/src/local/plan/jsonLines';
import { messagingDesign, mockItemFor, mockItems, mockOutline, mockRepair, PlanMockLlm } from './agent/planMock';

/**
 * MOCKED acceptance tests for the critical engineering-planning fixes. The planning model is an offline script, so
 * these verify what the application does with complete, cut-off, incomplete and invalid replies. They say nothing
 * about how well the live model plans. No network, no GroqCloud tokens, isolated repositories only.
 */

const hash = (s: string) => crypto.createHash('sha256').update(s).digest('hex');
const now = () => new Date().toISOString();
const textOf = (r: ChatRequest) => r.messages.map((m) => m.content).join('\n');

type Row = [id: string, kind: string, statement: string];
function build(product: string, rows: Row[], comps: [string, string, string, string, string[]][], extra: Partial<DesignState['analysis']> = {}): DesignState {
  const d = messagingDesign();
  d.analysis = { ...d.analysis, productName: product, productType: product, summary: `${product}.`, ...extra };
  d.requirements = rows.map(([id, kind, statement]) => ({ id, kind: kind as 'functional', statement, priority: 'must', paragraphIds: [], provenance: 'prd', tags: [], addedInVersion: 1 }));
  d.architecture.systemName = product;
  const base = d.architecture.components[0];
  d.architecture.components = comps.map(([id, name, kind, technology, requirementIds]) => ({ ...base, id, name, kind: kind as 'service', technology, requirementIds }));
  return d;
}

/** Orderly regression fixture: the requirement wording and the omission pattern found in the investigated plan. */
const OMITTED = ['FR-006', 'FR-007', 'FR-008', 'FR-009', 'FR-010'];
const orderlyDesign = () => build('Orderly', [
  ['FR-001', 'functional', 'Customers can place orders via web, mobile app, and in-store POS.'],
  ['FR-002', 'functional', 'Reserve inventory at checkout and release reservations not paid within 15 minutes.'],
  ['FR-003', 'functional', 'Authorize and capture card payments through Stripe; never store raw card data.'],
  ['FR-006', 'functional', 'Send fulfilment requests to 3PL and process shipment status webhooks.'],
  ['FR-007', 'functional', 'Allow customers to request returns within 30 days; trigger Stripe refunds upon approval.'],
  ['FR-008', 'functional', 'Customer service agents can search orders by order number, email, or phone.'],
  ['FR-009', 'functional', 'Emit order events to analytics warehouse and loyalty platform.'],
  ['FR-010', 'functional', 'Generate daily reconciliation report matching captured payments to orders for finance.'],
  ['BR-004', 'business-rule', 'Refunds must not exceed the captured amount for an order.'],
  ['NFR-001', 'nfr', 'Checkout API p95 response time ≤ 400 ms.'],
  ['NFR-004', 'nfr', 'RPO ≤ 1 minute and RTO ≤ 30 minutes.'],
], [
  ['CMP-order', 'Order service', 'service', 'Kotlin on ECS', ['FR-001']],
  ['CMP-inventory', 'Inventory service', 'service', 'Kotlin on ECS', ['FR-002']],
  ['CMP-payment', 'Payment service', 'service', 'Kotlin on ECS', ['FR-003', 'FR-007', 'BR-004']],
  ['CMP-db', 'Order store', 'datastore', 'PostgreSQL', ['NFR-004']],
]);

/** A different domain: nothing here is e-commerce, and the platform differs. */
const clinicDesign = () => build('Ward Rounds', [
  ['FR-001', 'functional', 'Nurses record patient vital signs at the bedside while offline.'],
  ['FR-002', 'functional', 'Synchronise recorded observations when the tablet reconnects.'],
  ['FR-003', 'functional', 'Escalate a deteriorating patient to the on-call physician.'],
  ['BR-001', 'business-rule', 'An escalation closes only after a physician acknowledges it.'],
  ['NFR-001', 'nfr', 'Escalations are delivered with p99 latency under 5 seconds.'],
  ['SEC-001', 'security', 'Every access to a patient record is written to an audit trail.'],
], [
  ['CMP-obs', 'Observation service', 'service', 'Elixir on Kubernetes', ['FR-001', 'FR-002']],
  ['CMP-esc', 'Escalation service', 'service', 'Elixir on Kubernetes', ['FR-003', 'BR-001', 'NFR-001']],
  ['CMP-db', 'Clinical store', 'datastore', 'CockroachDB', ['SEC-001']],
], { nonGoals: [{ text: 'Prescribing and dispensing medication.', paragraphIds: [] }] as never });

function seed(repo: ProjectRepo, design: DesignState, prdText: string[] = []): string {
  const id = `prj_${crypto.randomUUID().slice(0, 8)}`;
  const sections = prdText.length ? [{ id: 'S1', title: 'Context', level: 1, paragraphs: prdText.map((text, i) => ({ id: `S1.P${i + 1}`, text })) }] : [];
  repo.createProject({ id, title: design.analysis.productName, createdAt: now(), updatedAt: now(), status: 'ready', currentVersion: 0, approvedVersion: null, prd: { title: design.analysis.productName, fileName: 'prd.md', format: 'md', charCount: 1, sections }, meta: { fileName: 'prd.md', format: 'md', recommendations: [], usage: { requests: 0, promptTokens: 0, completionTokens: 0, cachedRequests: 0 } } } as unknown as Project);
  repo.commitVersion({ projectId: id, version: 1, parentVersion: null, createdAt: now(), kind: 'initial', request: '', summary: '', changes: null, state: design, mode: 'ai' }, 0);
  repo.approve({ projectId: id, version: 1, approvedAt: now(), fingerprint: hash(JSON.stringify(design)) });
  return id;
}

/** Mock planner whose behaviour can be changed for matching requests, for the whole run. */
class Planner extends PlanMockLlm {
  rules: ((r: ChatRequest) => ReturnType<Parameters<PlanMockLlm['once']>[0]>)[] = [];
  async chat(r: ChatRequest) {
    const hit = this.rules.map((f) => f(r)).find((x) => x !== null);
    if (hit !== undefined && hit !== null) this.once(() => hit);
    return super.chat(r);
  }
  purposes = () => this.calls.map((c) => c.purpose);
  of = (p: string) => this.calls.filter((c) => c.purpose.startsWith(p));
}

function setup(design = orderlyDesign(), repo: ProjectRepo = new MemoryRepo(), prdText: string[] = []) {
  const llm = new Planner();
  const diag: PlanDiagnostics[] = [];
  const ps = new PlanService(repo, () => llm, { hash, onDiagnostics: (e) => diag.push(e.diagnostics) });
  const id = seed(repo, design, prdText);
  const run = async () => ps.wait(ps.generate(id).id);
  const plan = async () => { const j = await run(); expect(j.status, j.error?.message).toBe('succeeded'); return ps.getPlan(id).doc; };
  return { llm, ps, id, repo, diag, run, plan, design };
}
const omit = (ids: string[]) => <T extends { requirementIds: string[] }>(x: T): T => ({ ...x, requirementIds: x.requirementIds.filter((i) => !ids.includes(i)) });
/** Work item replies that never cite (or deliver) the omitted requirements, as in the investigated plan. */
const itemsWithout = (ids: string[]) => (r: ChatRequest) => {
  if (!r.purpose.startsWith('plan-items:')) return null;
  const m = mockItems(textOf(r));
  const clean = (s: string) => !ids.some((i) => s.includes(orderlyDesign().requirements.find((q) => q.id === i)!.statement.split(' ').slice(0, 5).join(' ')));
  return JSON.stringify({ ...m, items: m.items.map((i) => omit(ids)(i)).map((i) => ({ ...i, acceptanceCriteria: i.acceptanceCriteria.filter(clean) })) });
};
const row = (d: PlanDoc, id: string) => d.traceability.coverage!.rows.find((r) => r.id === id)!;

describe('truncated and invalid replies', () => {
  it('1. a reply the provider reports as cut off is never treated as complete, even when it parses', async () => {
    const { llm, plan, diag } = setup();
    let cut = 0;
    llm.once((r) => {
      if (r.purpose !== 'plan-items:E3') return null;
      cut++;
      const m = mockItems(textOf(r));
      return { content: JSON.stringify({ ...m, items: m.items.slice(0, 2) }), finishReason: 'length' };
    });
    const doc = await plan();
    expect(cut).toBe(1);
    const calls = llm.of('plan-items:E3');
    expect(calls).toHaveLength(2);
    expect(textOf(calls[1])).toMatch(/cut off at the length limit/);
    expect(textOf(calls[1])).toMatch(/ALREADY ACCEPTED/);
    expect(diag[0]).toMatchObject({ truncations: 1 });
    expect(diag[0].calls.find((c) => c.truncated)).toMatchObject({ purpose: 'plan-items:E3', finishReason: 'length', outcome: 'truncated' });
    expect(doc.initiative.children[2].children.length).toBeGreaterThanOrEqual(4);
  });

  it('1b. a list that keeps being cut off ends after a bounded number of requests and reports itself unfinished', async () => {
    const llm = new Planner();
    llm.rules.push(() => ({ content: '{"xs":[{"a":"one"},{"a":"two"},{"a":"thr', finishReason: 'length' }));
    const diagnostics = newDiagnostics();
    const r = await collectList<{ a: string }>({ llm, projectId: 'p', stats: newStats(), diagnostics }, { stage: 's', purpose: 'p', name: 'n', schema: z.object({ xs: z.array(z.object({ a: z.string() })) }), system: '', user: () => 'list', maxCompletionTokens: 2000, minCompletionTokens: 500, requirementIds: [], parse: (d) => ({ items: d.xs as { a: string }[], fix: null }), have: (x) => x.map((i) => i.a).join(), remaining: () => 'more' });
    expect(r.complete).toBe(false);
    expect(llm.calls).toHaveLength(4);
    expect(diagnostics.truncations).toBe(4);
    expect(salvageJson('{"xs":[{"a":"one"},{"a":"tw')).toEqual({ xs: [{ a: 'one' }] });
  });

  it('1c. output the provider rejected for length is salvaged and continued', async () => {
    const { llm, plan, diag } = setup();
    llm.once((r) => {
      if (r.purpose !== 'plan-epics') return null;
      const full = JSON.stringify(mockOutline(textOf(r)));
      throw Object.assign(new LlmError('invalid-output', 'max completion tokens reached'), { failedGeneration: full.slice(0, Math.floor(full.length * 0.6)), truncated: true });
    });
    const doc = await plan();
    expect(diag[0].calls[0]).toMatchObject({ purpose: 'plan-epics', truncated: true, usage: 'estimated' });
    expect(diag[0].calls[1].purpose).toBe('plan-epics');
    expect(doc.traceability.coverage!.openRequirements).toEqual([]);
  });

  it('2 and 5. a valid but incomplete epic list is extended until every mandatory requirement has an owner, before any work item is requested', async () => {
    const { llm, plan, repo, id } = setup();
    llm.rules.push((r) => (r.purpose === 'plan-epics' ? JSON.stringify({ epics: mockOutline(textOf(r)).epics.map(omit(OMITTED)) }) : null));
    let owned: Set<string> | null = null;
    llm.rules.push((r) => {
      if (r.purpose.startsWith('plan-items:') && !owned) owned = new Set((repo.latestJob(id, 'plan')!.checkpoint!['v2:outline'] as { epics: { requirementIds: string[] }[] }).epics.flatMap((e) => e.requirementIds));
      return null;
    });
    const doc = await plan();
    const ext = llm.of('plan-epics:extend');
    expect(ext).toHaveLength(1);
    for (const x of OMITTED) expect(textOf(ext[0])).toContain(x);
    expect(textOf(ext[0])).not.toMatch(/^FR-001 \(must\)/m);
    for (const r of orderlyDesign().requirements) expect(owned!.has(r.id), r.id).toBe(true);
    for (const x of OMITTED) expect(row(doc, x).status, x).toBe('covered');
  });

  it('5b. when the model never assigns an owner, the application does and says so', async () => {
    const { llm, plan, diag } = setup();
    llm.rules.push((r) => (r.purpose === 'plan-epics' ? JSON.stringify({ epics: mockOutline(textOf(r)).epics.map(omit(OMITTED)) }) : r.purpose === 'plan-epics:extend' ? '{"assignments":[],"newEpics":[]}' : null));
    const doc = await plan();
    expect(llm.of('plan-epics:extend')).toHaveLength(2);
    expect(diag[0].ownershipAssignedByApplication.sort()).toEqual(OMITTED);
    expect(doc.history.planningNotes.join(' ')).toMatch(/application assigned .*FR-006/);
  });

  it('3. a retry keeps the output allowance and asks for missing work, not for a shorter answer', async () => {
    const { llm, plan } = setup();
    llm.once((r) => (r.purpose === 'plan-items:E3' ? { content: JSON.stringify({ items: mockItems(textOf(r)).items.slice(0, 2) }), finishReason: 'length' } : null));
    await plan();
    const [a, b] = llm.of('plan-items:E3');
    expect(b.maxCompletionTokens!).toBeGreaterThanOrEqual(a.maxCompletionTokens! * 0.85);
    expect(textOf(b)).not.toMatch(/30% shorter|more concisely/);
  });

  it('4. an invalid field is corrected or reported; it never removes the item silently', async () => {
    const good = mockItemFor('FR-001', 'Customers can place orders');
    const n = normalizeItems([
      { ...good, key: 'T1', basis: 'decision', priority: 'Critical', confidence: 'sure', type: 'Technical Task', storyPoints: 4, blockedBy: ['T9'] },
      { ...good, key: 'T2', hoursLow: 20, hoursHigh: 8 },
      { ...good, key: 'T3', title: '' },
      { ...good, key: 'T4', hoursLow: null, hoursHigh: 'unknown' },
    ]);
    expect(n.items.map((i) => i.key)).toEqual(['T1', 'T2']);
    expect(n.items[0]).toMatchObject({ basis: 'requirement', priority: 'highest', confidence: 'low', type: 'task', blockedBy: [] });
    expect(n.items[1]).toMatchObject({ hoursLow: 8, hoursHigh: 20 });
    expect(n.fixes.join(' ')).toMatch(/basis: "decision"/);
    expect(n.rejected).toHaveLength(2);
    expect(n.rejected.every((x) => x.reason && x.requirementIds.includes('FR-001'))).toBe(true);
    // Through the service: a permanently unusable item is recorded, and its scope is planned again by repair.
    const { llm, plan, diag } = setup();
    llm.rules.push((r) => {
      if (!r.purpose.startsWith('plan-items:')) return null;
      const m = mockItems(textOf(r));
      return JSON.stringify({ ...m, items: m.items.map((i) => (i.requirementIds.includes('FR-008') ? { ...i, hoursLow: null, hoursHigh: null, subtasks: [] } : i)) });
    });
    const doc = await plan();
    expect(diag[0].rejectedItems.some((x) => x.requirementIds.includes('FR-008'))).toBe(true);
    expect(llm.of('plan-repair:1').map(textOf).join('\n')).toMatch(/FR-008/);
    expect(row(doc, 'FR-008').status).toBe('covered');
  });
});

describe('coverage and targeted repair', () => {
  it('6. the known FR-006 to FR-010 omission is detected and only that work is requested', async () => {
    const { llm, plan, diag } = setup();
    llm.rules.push(itemsWithout(OMITTED));
    const doc = await plan();
    const asked = llm.of('plan-repair:1').map((c) => textOf(c).split('MISSING ENGINEERING WORK:')[1]).join('\n');
    for (const x of OMITTED) expect(asked, x).toMatch(new RegExp(`^${x}: `, 'm'));
    expect(asked).not.toMatch(/^FR-00[123]: /m);
    for (const x of OMITTED) expect(row(doc, x).implementedBy.length, x).toBeGreaterThan(0);
    expect(diag[0]).toMatchObject({ repairRounds: 1, finalStatus: 'complete' });
  });

  it('6b. a cut-off repair reply keeps its complete entries and continues with the unanswered gaps only', async () => {
    const { llm, plan } = setup();
    llm.rules.push(itemsWithout(OMITTED));
    llm.once((r) => (r.purpose === 'plan-repair:1' ? { content: JSON.stringify(mockRepair(textOf(r))), finishReason: 'length' } : null));
    const doc = await plan();
    const [a, b] = llm.of('plan-repair:1').map((c) => textOf(c).split('MISSING ENGINEERING WORK:')[1]);
    const ids = (s: string) => [...s.matchAll(/^([A-Z]+-\d{3}): /gm)].map((m) => m[1]);
    expect(ids(a)).toHaveLength(4);
    expect(ids(b)).toEqual([ids(a)[3]]); // the last entry of a cut-off list is not trusted
    for (const x of OMITTED) expect(row(doc, x).status, x).toBe('covered');
  });

  it('7 and 8. repair keeps every existing item, reference, UUID and criterion, and saves a new version', async () => {
    const { llm, ps, id, plan, design, repo } = setup();
    const stop = itemsWithout(OMITTED);
    llm.rules.push(stop, (r) => (r.purpose.startsWith('plan-repair:') ? '{"extensions":[],"additions":[]}' : null));
    const v1 = await plan();
    expect(v1.traceability.coverage!.openRequirements).toEqual(expect.arrayContaining(OMITTED));
    const stored = JSON.stringify(ps.getPlan(id, 1).doc);
    const designBefore = JSON.stringify(repo.getVersion(id, 1));
    llm.rules = [(r) => (r.purpose === 'plan-repair:1' && textOf(r).includes('\nFR-008: ') ? JSON.stringify({ additions: [mockItemFor('FR-007', design.requirements.find((q) => q.id === 'FR-007')!.statement)].map((item) => ({ epicRef: 'EPIC-003', item })), extensions: [{ ref: 'STORY-001', requirementIds: ['FR-008'], acceptanceCriteria: ['Agents search orders by order number, email or phone'], subtasks: [{ title: 'Implement the order search query', description: 'Search orders by number, email or phone.', role: null, hoursLow: 4, hoursHigh: 8 }] }] }) : null)];
    const j = await ps.wait(ps.repair(id).id);
    expect(j.status, j.error?.message).toBe('succeeded');
    const v2 = ps.getPlan(id).doc;
    expect(v2.planVersion).toBe(2);
    expect(JSON.stringify(ps.getPlan(id, 1).doc)).toBe(stored);
    expect(JSON.stringify(repo.getVersion(id, 1))).toBe(designBefore); // 17: the approved design is untouched
    const after = indexPlan(v2).byRef;
    for (const i of allItems(v1)) {
      const k = after.get(i.ref)!;
      expect(k, i.ref).toBeTruthy();
      expect([k.uuid, k.title, k.parentRef]).toEqual([i.uuid, i.title, i.parentRef]);
      expect(k.acceptanceCriteria).toEqual(expect.arrayContaining(i.acceptanceCriteria));
      expect(k.children.map((c) => c.ref)).toEqual(expect.arrayContaining(i.children.map((c) => c.ref)));
    }
    expect(after.get('STORY-001')!.trace.requirements).toContain('FR-008');
    const old = new Set(allItems(v1).map((i) => i.ref));
    for (const r of ps.view(id).info!.changes!.added) expect(old.has(r)).toBe(false);
    expect(v2.validation.errors).toEqual([]);
  });

  it('9 and 10. an ID in the initiative, an epic, a test or a document is not coverage', async () => {
    const { plan, design } = setup();
    const doc = await plan();
    const strip = (keep: (title: string) => boolean) => {
      const d = structuredClone(doc);
      for (const i of allItems(d)) i.trace.requirements = i.trace.requirements.filter((x) => x !== 'FR-007' || (standardItems(d).includes(i) && keep(i.title)));
      return d;
    };
    const none = strip(() => false);
    none.initiative.trace.requirements.push('FR-007');
    none.initiative.children[0].trace.requirements.push('FR-007');
    expect(evaluateCoverage(none, design).rows.find((r) => r.id === 'FR-007')).toMatchObject({ status: 'missing' });
    for (const [title, word] of [['Test the refund flow end to end', /testing/], ['Document the refund process', /documentation/]] as const) {
      const d = strip(() => false);
      const i = standardItems(d)[0];
      Object.assign(i, { title });
      i.trace.requirements.push('FR-007');
      const r = evaluateCoverage(d, design).rows.find((x) => x.id === 'FR-007')!;
      expect(r.status).toBe('partial');
      expect(r.gap).toMatch(word);
    }
    // A performance target needs a test; a recovery target needs implementation and a recovery exercise.
    const p = structuredClone(doc);
    for (const i of allItems(p)) i.trace.requirements = i.trace.requirements.filter((x) => !x.startsWith('NFR'));
    const it0 = standardItems(p).find((i) => workMode(i) === 'implementation')!;
    Object.assign(it0, { title: 'Implement checkout caching', acceptanceCriteria: ['Cached responses are invalidated after each write'], children: [] });
    it0.trace.requirements.push('NFR-001', 'NFR-004');
    const cov = evaluateCoverage(p, design);
    expect(cov.rows.find((r) => r.id === 'NFR-001')!.gap).toMatch(/load or performance test/);
    expect(cov.rows.find((r) => r.id === 'NFR-004')!.gap).toMatch(/recovery or restore/);
    expect(cov.status).toBe('needs-review');
  });

  it('an epic whose items have nothing to do with its objective is reported; related wording is not', async () => {
    const { plan, design } = setup();
    const doc = structuredClone(await plan());
    expect(doc.traceability.coverage!.openEpics).toEqual([]);
    const e = doc.initiative.children[1];
    Object.assign(e, { title: 'Automate delivery pipelines', description: 'Continuous integration and delivery.', expectedOutcome: 'Pipelines run.' });
    for (const i of e.children) Object.assign(i, { title: 'Design the brand palette', acceptanceCriteria: ['Colours are signed off by marketing'], children: [] });
    expect(evaluateCoverage(doc, design)).toMatchObject({ openEpics: [e.ref], status: 'needs-review' });
    Object.assign(e, { title: 'Build the data layer', description: '', expectedOutcome: '' });
    e.children[0].title = 'Tune database indexes';
    expect(evaluateCoverage(doc, design).openEpics).toEqual([]);
  });

  it('10b. a content review can lower a result but never raise one, and an unsupported link is refused', async () => {
    const { llm, plan, design } = setup();
    llm.rules.push((r) => (r.purpose === 'plan-coverage:0' && /^FR-003 /m.test(textOf(r).split('REQUIREMENTS TO CHECK:')[1]) ? JSON.stringify({ reviews: [{ requirementId: 'FR-003', verdict: 'partial', gap: 'Capture after authorization has no work.', unlinkedRef: null, evidence: null }] }) : null));
    const doc = await plan();
    expect(llm.of('plan-repair:1').map(textOf).join('\n')).toMatch(/Capture after authorization has no work/);
    expect(row(doc, 'FR-003').status).toBe('covered');
    const item = standardItems(doc).find((i) => workMode(i) === 'implementation')!;
    const fr8 = design.requirements.find((q) => q.id === 'FR-008')!;
    expect(linkIsSupported(fr8, item, 'agents can search orders by phone')).toBe(false); // not in the item
    expect(linkIsSupported(fr8, item, item.title)).toBe(false); // quoted, but about something else
  });

  it('11. duplicate work is detected, merged at generation and never added by repair', async () => {
    expect(titleSimilarity('Implement refund approval workflow', 'Build the refund approval workflow')).toBe(1);
    const { llm, plan, ps, id } = setup();
    llm.rules.push((r) => {
      if (!/^plan-items:E[34]$/.test(r.purpose)) return null;
      const m = mockItems(textOf(r));
      return JSON.stringify({ ...m, items: [...m.items, { ...mockItemFor('X', 'refund approval workflow', 'T8'), title: r.purpose.endsWith('3') ? 'Implement refund approval workflow' : 'Build the refund approval workflow' }] });
    });
    const doc = await plan();
    expect(allItems(doc).filter((i) => /refund approval workflow/.test(i.title))).toHaveLength(1);
    expect(doc.history.retired.some((r) => r.action === 'merged' && /Duplicate/.test(r.reason))).toBe(true);
    expect(duplicatePairs(doc)).toEqual([]);
    const d = structuredClone(ps.getPlan(id).doc);
    const [a, b] = d.initiative.children[0].children;
    b.title = a.title;
    expect(duplicatePairs(d)).toHaveLength(1);
  });

  it('12 and 13. invalid parents and circular dependencies are detected', async () => {
    const { llm, plan } = setup();
    llm.once((r) => (r.purpose === 'plan-dependencies' ? JSON.stringify({ dependencies: [{ from: 'TASK-002', to: 'TASK-005', type: 'blocks', reason: 'a' }, { from: 'TASK-005', to: 'TASK-002', type: 'blocks', reason: 'b' }] }) : null));
    const doc = await plan();
    expect(doc.history.planningNotes.join(' ')).toMatch(/1 suggested dependency link/);
    expect(validatePlan(doc).errors).toEqual([]);
    const d = structuredClone(doc);
    const story = allItems(d).find((i) => i.children.length && i.type !== 'epic' && i.type !== 'initiative')!;
    d.initiative.children[0].children.push(story.children.shift()!);
    expect(validatePlan(d).errors.length).toBeGreaterThan(0);
  });

  it('14. a rate limit during repair keeps finished work, and resuming repeats none of it', async () => {
    const { llm, ps, id, run } = setup();
    llm.rules.push(itemsWithout(OMITTED));
    let n = 0;
    llm.once((r) => { if (r.purpose === 'plan-repair:1' && ++n) throw new LlmError('rate-limited', 'slow down'); return null; });
    const j1 = await run();
    expect(j1).toMatchObject({ status: 'failed', error: { code: 'rate-limited' } });
    expect(ps.view(id).plan).toBeNull();
    const at = llm.calls.length;
    const j2 = await ps.wait(ps.resume(id).id);
    expect(j2.status, j2.error?.message).toBe('succeeded');
    const again = llm.calls.slice(at).map((c) => c.purpose);
    expect(again.some((p) => /^plan-(epics|charter|items|coverage:0)/.test(p))).toBe(false);
    expect(again).toContain('plan-repair:1');
    expect(ps.getPlan(id).doc.traceability.coverage!.openRequirements).toEqual([]);
  });

  it('15 and 16. repair stops after two rounds; an incomplete plan is saved, says so and cannot pass as ready', async () => {
    const { llm, ps, id, run, diag } = setup();
    llm.rules.push(itemsWithout(OMITTED), (r) => (r.purpose.startsWith('plan-repair:') ? '{"extensions":[],"additions":[]}' : null));
    const j = await run();
    expect(j.status).toBe('succeeded');
    expect(j.detail).toMatch(/needs review/);
    expect(new Set(llm.of('plan-repair:').map((c) => c.purpose)).size).toBe(MAX_REPAIR_ROUNDS);
    expect(diag[0]).toMatchObject({ repairRounds: 2, finalStatus: 'needs-review' });
    expect(diag[0].unresolved).toEqual(expect.arrayContaining(OMITTED));
    const v = ps.view(id);
    expect(v.coverage).toMatchObject({ checked: true, needsReview: true });
    expect(v.coverage!.open.map((g) => g.id)).toEqual(expect.arrayContaining(OMITTED));
    expect(v.messages[v.messages.length - 1].text).toMatch(/needs review/);
    expect(v.plan!.validation.warnings[0]).toMatch(/must-have requirement/);
    expect(() => ps.approve(id, 1)).toThrow(/still lack engineering work/);
    ps.approve(id, 1, { acknowledgeGaps: true });
    expect(ps.view(id).status).toBe('approved');
  });

  it('a complete plan is ready after approval, and a chat edit that removes the only work reopens the gap', async () => {
    const { ps, id, plan } = setup();
    const doc = await plan();
    ps.approve(id, 1);
    expect(ps.view(id).status).toBe('ready-for-jira-publishing');
    expect(() => ps.repair(id)).toThrow(/no open mandatory/);
    const only = row(doc, 'FR-001').implementedBy;
    for (const ref of only) await ps.wait(ps.chat(id, `Remove ${ref}.`, {}).job.id);
    expect(row(ps.getPlan(id).doc, 'FR-001').status).toBe('missing');
    expect(ps.getPlan(id).doc.traceability.coverage!.status).toBe('needs-review');
  });
});

describe('compatibility', () => {
  it('18, 22 and 28. plans saved before coverage checking stay readable, unchanged and approvable after a restart', async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'tf-cov-'));
    try {
      const repo = new SqliteRepo(dir);
      const s = setup(orderlyDesign(), repo);
      const doc = structuredClone(await s.plan());
      delete doc.traceability.coverage;
      for (const i of allItems(doc)) i.trace.requirements = i.trace.requirements.filter((x) => !OMITTED.includes(x));
      const legacy = seed(repo, orderlyDesign());
      repo.commitPlan({ ...s.repo.getPlan(s.id)!, projectId: legacy, doc }, 0);
      repo.close();
      const repo2 = new SqliteRepo(dir);
      const ps = new PlanService(repo2, () => new Planner(), { hash });
      expect(ps.view(s.id).plan!.traceability.coverage!.status).toBe('complete');
      const v = ps.view(legacy);
      expect(v.coverage).toMatchObject({ checked: false, needsReview: true });
      expect(v.coverage!.open.map((g) => g.id)).toEqual(expect.arrayContaining(OMITTED));
      expect(v.plan!.traceability.coverage).toBeUndefined();
      expect(JSON.stringify(repo2.getPlan(legacy)!.doc)).toBe(JSON.stringify(doc));
      const j = await ps.wait(ps.repair(legacy).id);
      expect(j.status, j.error?.message).toBe('succeeded');
      expect(ps.getPlan(legacy).version).toBe(2);
      for (const x of OMITTED) expect(row(ps.getPlan(legacy).doc, x).status, x).toBe('covered');
      ps.approve(legacy, 1);
      expect(ps.getPlan(legacy, 1).doc.status).toBe('ready-for-jira-publishing');
      repo2.close();
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it('19 and 25. the document keeps its keys and schema, and the Raw view renders exactly the exported JSON', async () => {
    const { ps, id, plan } = setup();
    const doc = await plan();
    expect(Object.keys(doc)).toEqual(['schemaVersion', 'kind', 'projectId', 'planId', 'planVersion', 'status', 'createdAt', 'generatedBy', 'source', 'hierarchy', 'assumptions', 'initiative', 'dependencies', 'schedule', 'summary', 'traceability', 'validation', 'history']);
    expect(Object.keys(doc.traceability)).toEqual(expect.arrayContaining(['requirements', 'uncovered', 'engineeringPracticeItems', 'discrepancies', 'removedInvalidReferences', 'note']));
    expect(PlanDocSchema.safeParse(doc).success).toBe(true);
    expect(buildJsonLines(doc).lines.map(lineText).join('\n')).toBe(ps.exportJson(id).text.trimEnd());
  });

  it('23. a different domain is planned without e-commerce or provider assumptions', async () => {
    const { llm, plan } = setup(clinicDesign());
    const doc = await plan();
    expect(doc.traceability.coverage!.openRequirements).toEqual([]);
    expect(llm.calls.map(textOf).join('\n')).not.toMatch(/stripe|shipfast|orderly|checkout|inventory|refund|\baws\b|\bazure\b/i);
    const dir = path.resolve(__dirname, '../src/agent/plan');
    for (const f of ['coverage.ts', 'generate.ts', 'normalize.ts', 'planCall.ts', 'prompts.ts', 'team.ts']) expect(fs.readFileSync(path.join(dir, f), 'utf8'), f).not.toMatch(/stripe|shipfast|orderly|\baws\b|\bazure\b/i);
  });

  it('24. superseded and out-of-scope requirements create no work and are not reported as gaps', async () => {
    const d = clinicDesign();
    d.requirements.push({ ...d.requirements[0], id: 'FR-090', statement: 'Out of scope: billing insurers for ward stays.' }, { ...d.requirements[0], id: 'FR-091', statement: 'Print vital signs on paper charts.', supersededBy: 'FR-001' } as never);
    expect(d.requirements.slice(-2).map(requirementScope)).toEqual(['excluded', 'superseded']);
    const { llm, plan } = setup(d);
    const doc = await plan();
    for (const x of ['FR-090', 'FR-091']) {
      expect(['excluded', 'superseded']).toContain(row(doc, x).status);
      expect(allItems(doc).some((i) => i.trace.requirements.includes(x))).toBe(false);
      expect(llm.of('plan-items:').some((c) => new RegExp(`^${x} \\(must\\)`, 'm').test(textOf(c)))).toBe(false);
    }
    expect(doc.traceability.coverage!.openRequirements).toEqual([]);
    expect(textOf(llm.of('plan-epics')[0])).toMatch(/OUT OF SCOPE.*Prescribing/);
  });

  it('27. other callers of the shared JSON helper behave as before', async () => {
    const llm = new Planner();
    llm.once(() => ({ content: '{"a": "cut', finishReason: 'length' }));
    llm.once(() => '{"a":"ok"}');
    const r = await structuredCall(llm, { role: 'studio-agent', purpose: 'x', name: 'x', schema: z.object({ a: z.string() }), system: 's', user: 'u', maxCompletionTokens: 2000 });
    expect(r.value).toEqual({ a: 'ok' });
    expect(textOf(llm.calls[1])).toMatch(/about 30% shorter/);
  });

  it('diagnostics hold metadata only, and planning makes no network request', async () => {
    const spy = vi.spyOn(globalThis, 'fetch');
    const { plan, diag, ps, id, repo } = setup();
    await plan();
    expect(spy).not.toHaveBeenCalled();
    spy.mockRestore();
    const d = diag[0];
    expect(d.requests).toBe(d.calls.length);
    expect(d.actualTokens).toBe(150 * d.requests);
    const text = JSON.stringify(d.calls);
    expect(text).not.toMatch(/Customers can place|APPROVED SYSTEM DESIGN|gsk_/);
    expect(repo.latestJob(id, 'plan')!.diagnostics!.finalStatus).toBe('complete');
    expect(ps.view(id).plan).toBeTruthy();
  });
});

describe('team size and scheduling', () => {
  it('uses an unambiguous team size from the PRD and keeps defaults otherwise', async () => {
    const prd = (...t: string[]) => ({ sections: [{ paragraphs: t.map((text, i) => ({ id: `P${i}`, text })) }] }) as never;
    expect(statedTeam(prd('Delivery by a team of 12 engineers.'))).toMatchObject({ size: 12, source: 'P0' });
    expect(statedTeam(prd('Our engineering team has seven people.'))?.size).toBe(7);
    expect(statedTeam(prd('A team of 5 developers.', 'A team of 9 engineers.'))).toBeNull();
    expect(statedTeam(prd('The engineering team has 3 years of experience. Teams of 4 patients.'))).toBeNull();
    const a = await setup(orderlyDesign(), new MemoryRepo(), ['Built by a team of 12 engineers.']).plan();
    expect(a.assumptions.team.reduce((n, t) => n + t.count, 0)).toBe(12);
    expect(a.assumptions.notes[0]).toMatch(/stated in the PRD/);
    const b = await setup().plan();
    expect(b.assumptions.notes[0]).toMatch(/Default team composition/);
  });

  it('starts dependent work when its blocker finishes, within capacity and never faster than the people can work', async () => {
    const { plan, design } = setup();
    const doc = structuredClone(await plan());
    doc.assumptions.team = [{ role: 'Backend Engineer', count: 2 }];
    const tasks = standardItems(doc).slice(0, 3);
    const epic = doc.initiative.children[0];
    doc.initiative.children = [epic];
    epic.children = tasks;
    tasks.forEach((t, i) => Object.assign(t, { children: [], role: 'Backend Engineer', externalWait: null, parentRef: epic.ref, estimate: { ...t.estimate!, hoursLow: i === 2 ? 72 : 8, hoursHigh: i === 2 ? 72 : 8 } }));
    doc.dependencies = [{ id: 'DEP-1', from: tasks[0].ref, to: tasks[1].ref, fromUuid: tasks[0].uuid, toUuid: tasks[1].uuid, type: 'blocks', reason: '', origin: 'ai' } as never];
    finalizePlan(doc, design);
    const s = computeSchedule(doc);
    expect(tasks[1].sprint).toBe(1); // 8 h then 8 h fits one 48-hour sprint
    expect(tasks[2].sprintEnd).toBe(2); // one 72-hour task is one person's work, even with a second engineer free
    for (const x of s.sprints) expect(x.plannedHours).toBeLessThanOrEqual(x.capacityHours + 0.01);
    expect(s.sprints.reduce((n, x) => n + x.plannedHours, 0)).toBeCloseTo(88, 1);
  });

  it('needs are derived from the requirement, not from its domain', () => {
    const q = (kind: string, statement: string) => needsOf({ kind, statement } as never);
    expect(q('nfr', 'p95 response time under 200 ms')).toMatchObject({ implementation: false, verification: 'performance' });
    expect(q('nfr', 'RPO of 5 minutes')).toMatchObject({ implementation: true, verification: 'recovery' });
    expect(q('functional', 'Release a reservation within 15 minutes')).toMatchObject({ implementation: true, verification: null });
  });
});
