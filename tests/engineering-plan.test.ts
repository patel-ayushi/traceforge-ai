import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { Harness } from '../src/agent/harness';
import { LlmError } from '../src/agent/llm';
import { classifyPlanIntent, extractRefs } from '../src/agent/plan/agent';
import { allItems, finalizePlan, indexPlan, RefAllocator, validatePlan } from '../src/agent/plan/compute';
import { applyOps, techConflicts } from '../src/agent/plan/ops';
import { PlanService } from '../src/agent/plan/service';
import { PlanDocSchema, type PlanDoc, type PlanOp, type WorkItem } from '../src/agent/plan/types';
import { MemoryRepo, type ProjectRepo } from '../src/agent/repo';
import type { DesignState, Project, VersionRecord } from '../src/agent/schemas';
import { SqliteRepo } from '../server/db';
import { internalDesign, messagingDesign, PlanMockLlm } from './agent/planMock';
import { sampleText } from './helpers';

/**
 * MOCKED tests for Phase 2 engineering planning. The planning model is an offline scripted mock (PlanMockLlm): no
 * network, no GroqCloud tokens, no Jira. Repositories are isolated (in-memory or a temporary SQLite file). They verify
 * the application's planning harness — approved-design gate, identifiers, hierarchy, estimates, scheduling,
 * authorization, versioning, approval and export — not live model quality.
 */

const hash = (s: string) => crypto.createHash('sha256').update(s).digest('hex');
const now = () => new Date().toISOString();

function seed(repo: ProjectRepo, design: DesignState, opts: { approve?: boolean; draft?: DesignState } = {}): string {
  const id = `prj_${crypto.randomUUID().slice(0, 8)}`;
  const p: Project = { id, title: design.analysis.productName, createdAt: now(), updatedAt: now(), status: 'ready', currentVersion: 0, approvedVersion: null, prd: { title: design.analysis.productName, fileName: 'prd.md', format: 'md', charCount: 1000, sections: [] } as unknown as Project['prd'], meta: { fileName: 'prd.md', format: 'md', recommendations: [], usage: { requests: 0, promptTokens: 0, completionTokens: 0, cachedRequests: 0 } } };
  repo.createProject(p);
  const rec = (version: number, state: DesignState): VersionRecord => ({ projectId: id, version, parentVersion: version - 1 || null, createdAt: now(), kind: version === 1 ? 'initial' : 'modification', request: '', summary: `v${version}`, changes: null, state, mode: 'ai' });
  expect(repo.commitVersion(rec(1, design), 0)).toBe(true);
  if (opts.approve !== false) repo.approve({ projectId: id, version: 1, approvedAt: now(), fingerprint: hash(JSON.stringify(design)) });
  if (opts.draft) expect(repo.commitVersion(rec(2, opts.draft), 1)).toBe(true);
  return id;
}

async function orderly(repo: ProjectRepo = new MemoryRepo()) {
  const llm = new PlanMockLlm();
  const h = new Harness(repo, () => llm, { hash });
  const { project, job } = h.createProject({ text: sampleText('orderly'), fileName: 'orderly-oms-prd.md', format: 'md' });
  expect((await h.wait(job.id)).status).toBe('succeeded');
  h.approve(project.id, 1);
  return { h, repo, llm, id: project.id, ps: new PlanService(repo, () => llm, { hash }) };
}

async function generate(ps: PlanService, id: string): Promise<PlanDoc> {
  const job = ps.generate(id);
  const j = await ps.wait(job.id);
  expect(j.status, j.error?.message).toBe('succeeded');
  return ps.getPlan(id).doc;
}

async function say(ps: PlanService, id: string, text: string, clientId?: string) {
  const { job } = ps.chat(id, text, { clientId });
  await ps.wait(job.id);
  const v = ps.view(id);
  return { v, reply: v.messages[v.messages.length - 1] };
}

const byTitle = (doc: PlanDoc, re: RegExp) => allItems(doc).find((i) => re.test(i.title))!;
const refsAndUuids = (doc: PlanDoc) => new Map(allItems(doc).map((i) => [i.ref, i.uuid]));

let fetchSpy: { mockRestore(): void } | null = null;
afterEach(() => {
  fetchSpy?.mockRestore();
  fetchSpy = null;
});

describe('approved-design gate and planning source (1–2)', () => {
  it('1. refuses to plan without an explicitly approved design', async () => {
    const repo = new MemoryRepo();
    const id = seed(repo, internalDesign(), { approve: false });
    const ps = new PlanService(repo, () => new PlanMockLlm(), { hash });
    expect(() => ps.generate(id)).toThrow(/approved system design/);
    expect(ps.view(id).status).toBe('not-started');
  });

  it('2. uses the approved snapshot, never a newer unapproved draft', async () => {
    const repo = new MemoryRepo();
    const draft = internalDesign();
    draft.architecture.components.push({ ...draft.architecture.components[1], id: 'CMP-payroll', name: 'Payroll sync service' });
    const id = seed(repo, internalDesign(), { draft });
    const ps = new PlanService(repo, () => new PlanMockLlm(), { hash });
    const view = ps.view(id);
    expect(view.design).toMatchObject({ currentVersion: 2, approvedVersion: 1, draftNewer: true });
    const doc = await generate(ps, id);
    expect(doc.source.designVersion).toBe(1);
    expect(JSON.stringify(doc)).not.toMatch(/Payroll|CMP-payroll/);
  });
});

describe('hierarchy, identifiers and content (3–15)', () => {
  it('3–5. canonical hierarchy, unique stable references and immutable UUIDs', async () => {
    const { ps, id } = await orderly();
    const doc = await generate(ps, id);
    expect(doc.initiative.type).toBe('initiative');
    expect(doc.initiative.ref).toBe('INIT-001');
    for (const e of doc.initiative.children) expect(e.type).toBe('epic');
    const idx = indexPlan(doc);
    for (const i of allItems(doc)) {
      const p = idx.parent.get(i.ref);
      if (i.type === 'subtask') expect(['story', 'task', 'bug']).toContain(p!.type);
      if (['story', 'task', 'bug'].includes(i.type)) expect(p!.type).toBe('epic');
      expect(i.ref).toMatch(/^(INIT|EPIC|STORY|TASK|BUG|SUB)-\d{3,}$/);
      expect(i.uuid).toMatch(/^[0-9a-f-]{36}$/);
    }
    const refs = allItems(doc).map((i) => i.ref);
    expect(new Set(refs).size).toBe(refs.length);
    expect(new Set(allItems(doc).map((i) => i.uuid)).size).toBe(refs.length);
    // Independent sequential counters per type.
    expect(doc.initiative.children.map((e) => e.ref).slice(0, 3)).toEqual(['EPIC-001', 'EPIC-002', 'EPIC-003']);
    expect(refs.filter((r) => r.startsWith('TASK-'))[0]).toBe('TASK-001');
    expect(refs.filter((r) => r.startsWith('SUB-'))[0]).toBe('SUB-001');
    expect(doc.validation.errors).toEqual([]);
    // Edit keeps every existing reference and UUID.
    const before = refsAndUuids(doc);
    await say(ps, id, 'Rename TASK-003 to "Configure DNS zones and managed TLS certificates".');
    const after = refsAndUuids(ps.getPlan(id).doc);
    for (const [ref, uuid] of before) expect(after.get(ref)).toBe(uuid);
  });

  it('6. deleting TASK-002 keeps TASK-003, retires TASK-002 and never reuses it', async () => {
    const { ps, id } = await orderly();
    const doc = await generate(ps, id);
    const t3 = indexPlan(doc).byRef.get('TASK-003')!;
    const { reply } = await say(ps, id, 'Remove TASK-002.');
    expect(reply.kind).toBe('change');
    const d2 = ps.getPlan(id).doc;
    expect(indexPlan(d2).byRef.has('TASK-002')).toBe(false);
    expect(indexPlan(d2).byRef.get('TASK-003')!.uuid).toBe(t3.uuid);
    expect(d2.history.retired.find((r) => r.ref === 'TASK-002')).toMatchObject({ action: 'removed', version: 2 });
    const maxTask = Math.max(...allItems(d2).filter((i) => i.type === 'task').map((i) => Number(i.ref.slice(5))));
    await say(ps, id, 'Add a task for database restoration testing.');
    const d3 = ps.getPlan(id).doc;
    const added = allItems(d3).filter((i) => i.type === 'task' && i.createdInVersion === 3);
    expect(added).toHaveLength(1);
    expect(added[0].ref).not.toBe('TASK-002');
    expect(Number(added[0].ref.slice(5))).toBe(maxTask + 1);
  });

  it('7. reordering does not renumber', async () => {
    const { ps, id } = await orderly();
    const doc = await generate(ps, id);
    const epic = doc.initiative.children.find((e) => e.children.length >= 3)!;
    const [a, , c] = epic.children;
    const copy = structuredClone(doc);
    const r = applyOps(copy, [{ op: 'move_item', ref: c.ref, refs: null, parentRef: epic.ref, beforeRef: a.ref, item: null, fields: null, parts: null, from: null, to: null, dependencyType: null, assumptions: null, reason: 'reorder' }], { version: 2, userText: 'reorder', alloc: RefAllocator.forDoc(copy), origin: 'user' });
    expect(r.problems).toEqual([]);
    const moved = indexPlan(copy).byRef.get(epic.ref)!;
    expect(moved.children[0].ref).toBe(c.ref);
    expect(new Set(allItems(copy).map((i) => i.ref))).toEqual(new Set(allItems(doc).map((i) => i.ref)));
  });

  it('8. never fabricates bugs; a bug needs a reported defect', async () => {
    const { ps, id } = await orderly();
    const doc = await generate(ps, id);
    expect(doc.summary.counts.bug).toBe(0);
    const copy = structuredClone(doc);
    const epic = copy.initiative.children[0];
    const r = applyOps(copy, [{ op: 'add_item', ref: null, refs: null, parentRef: epic.ref, beforeRef: null, item: { type: 'bug', title: 'Speculative defect', description: 'x', expectedOutcome: 'x', acceptanceCriteria: ['x'], implementationNotes: null, priority: 'low', role: 'QA Engineer', domain: null, storyPoints: 1, hoursLow: 1, hoursHigh: 2, confidence: 'low', estimateRationale: 'x', labels: [], requirementIds: [], decisionIds: [], componentIds: [], basis: 'engineering-practice', subtasks: [] }, fields: null, parts: null, from: null, to: null, dependencyType: null, assumptions: null, reason: '' }], { version: 2, userText: 'Add more tickets', alloc: RefAllocator.forDoc(copy), origin: 'user' });
    expect(r.problems.join(' ')).toMatch(/Bugs are created only/);
  });

  it('9. traceability cites only IDs that exist in the approved design', async () => {
    const llm = new PlanMockLlm();
    llm.once((req) => (req.purpose.startsWith('plan-items:') ? null : null));
    const { ps, id, repo } = await orderly();
    const design = repo.getVersion(id, 1)!.state;
    // Inject fabricated IDs into the first epic's items; they must be removed, not kept.
    const orig = (ps as any).llm;
    void orig;
    const doc = await generate(ps, id);
    const copy = structuredClone(doc);
    copy.initiative.children[0].children[0].trace.requirements.push('FR-999');
    copy.initiative.children[0].children[0].trace.decisions.push('ADR-777');
    finalizePlan(copy, design);
    const ids = new Set([...design.requirements.map((r) => r.id), ...design.decisions.map((d) => d.id), ...design.architecture.components.map((c) => c.id), ...design.constraints.map((c) => c.id)]);
    for (const i of allItems(copy)) for (const x of [...i.trace.requirements, ...i.trace.decisions, ...i.trace.components, ...i.trace.constraints]) expect(ids.has(x)).toBe(true);
    expect(copy.traceability.removedInvalidReferences).toBeGreaterThanOrEqual(2);
    expect(doc.traceability.requirements.length).toBeGreaterThan(0);
  });

  it('10–15. covers software, infrastructure, CI/CD, observability, operations and documentation work', async () => {
    const { ps, id } = await orderly();
    const doc = await generate(ps, id);
    const domains = new Set(doc.initiative.children.map((e) => e.domain));
    for (const d of ['software-engineering', 'cloud-infrastructure', 'ci-cd', 'observability', 'release']) expect(domains.has(d as never)).toBe(true);
    expect(allItems(doc).some((i) => i.type === 'story')).toBe(true);
    expect(byTitle(doc, /Terraform module library/)).toBeTruthy();
    expect(byTitle(doc, /CI pipeline/)).toBeTruthy();
    expect(byTitle(doc, /alerts/)).toBeTruthy();
    expect(byTitle(doc, /runbooks|readiness review/)).toBeTruthy();
    expect(byTitle(doc, /^Document /)).toBeTruthy();
  });

  it('materially different designs produce different backlogs (three isolated fixtures)', async () => {
    const repo = new MemoryRepo();
    const ps = new PlanService(repo, () => new PlanMockLlm(), { hash });
    const a = await generate(ps, seed(repo, messagingDesign()));
    const b = await generate(ps, seed(repo, internalDesign()));
    const { ps: ps3, id } = await orderly();
    const c = await generate(ps3, id);
    const titles = (d: PlanDoc) => allItems(d).map((i) => i.title).join('\n');
    expect(titles(a)).toMatch(/Google Cloud|Cloud Spanner/);
    expect(titles(b)).toMatch(/Microsoft Azure|Azure SQL/);
    expect(titles(a)).not.toEqual(titles(b));
    expect(a.summary.counts.epic).not.toBe(b.summary.counts.epic);
    expect(c.summary.counts.epic).toBeGreaterThan(b.summary.counts.epic);
  });
});

describe('estimates, dependencies and scheduling (16–20)', () => {
  it('16–17. deterministic rollups without double counting', async () => {
    const { ps, id } = await orderly();
    const doc = await generate(ps, id);
    const leaves = allItems(doc).filter((i) => !i.children.length && i.estimate);
    const low = leaves.reduce((s, i) => s + i.estimate!.hoursLow, 0);
    expect(doc.summary.hours.low).toBeCloseTo(low, 1);
    const withSubs = allItems(doc).find((i) => i.type !== 'epic' && i.type !== 'initiative' && i.children.length)!;
    expect(withSubs.rollup.countedFrom).toBe('children');
    expect(withSubs.rollup.hoursHigh).toBeCloseTo(withSubs.children.reduce((s, c) => s + c.estimate!.hoursHigh, 0), 1);
    expect(withSubs.rollup.storyPoints).toBe(withSubs.storyPoints);
    for (const e of doc.initiative.children) expect(e.rollup.storyPoints).toBe(e.children.reduce((s, c) => s + (c.storyPoints ?? 0), 0));
    const naive = allItems(doc).filter((i) => i.estimate).reduce((s, i) => s + i.estimate!.hoursLow, 0);
    expect(naive).toBeGreaterThan(doc.summary.hours.low); // parents' own estimates are not added on top of subtasks
    expect(doc.summary.storyPoints).toBe(allItems(doc).reduce((s, i) => s + (i.storyPoints ?? 0), 0));
  });

  it('18–19. dependency integrity and circular dependency rejection', async () => {
    const { ps, id } = await orderly();
    const doc = await generate(ps, id);
    const idx = indexPlan(doc);
    expect(doc.dependencies.length).toBeGreaterThan(3);
    for (const d of doc.dependencies) {
      expect(idx.byRef.get(d.from)!.uuid).toBe(d.fromUuid);
      expect(idx.byRef.get(d.to)!.uuid).toBe(d.toUuid);
    }
    const d0 = doc.dependencies.find((d) => d.type === 'blocks')!;
    const copy = structuredClone(doc);
    const r = applyOps(copy, [{ op: 'add_dependency', ref: null, refs: null, parentRef: null, beforeRef: null, item: null, fields: null, parts: null, from: d0.to, to: d0.from, dependencyType: 'blocks', assumptions: null, reason: '' } as PlanOp], { version: 2, userText: '', alloc: RefAllocator.forDoc(copy), origin: 'user' });
    expect(r.problems.join(' ')).toMatch(/circular/);
    const forced = structuredClone(doc);
    forced.dependencies.push({ ...d0, id: 'DEP-X', from: d0.to, to: d0.from, fromUuid: d0.toUuid, toUuid: d0.fromUuid });
    expect(validatePlan(forced).errors.join(' ')).toMatch(/Circular blocking dependency/);
    // Through the conversation: the plan stays at v1.
    const { reply } = await say(ps, id, `Make ${d0.from} depend on ${d0.to}.`);
    expect(reply.kind).toBe('error');
    expect(ps.view(id).versions).toHaveLength(1);
    // Self-dependency and missing references are rejected too.
    const self = applyOps(structuredClone(doc), [{ op: 'add_dependency', from: d0.from, to: d0.from, dependencyType: 'blocks' } as PlanOp], { version: 2, userText: '', alloc: RefAllocator.forDoc(doc), origin: 'user' });
    expect(self.problems.join(' ')).toMatch(/itself/);
    const missing = applyOps(structuredClone(doc), [{ op: 'add_dependency', from: 'TASK-9999', to: d0.from, dependencyType: 'blocks' } as PlanOp], { version: 2, userText: '', alloc: RefAllocator.forDoc(doc), origin: 'user' });
    expect(missing.problems.join(' ')).toMatch(/does not exist/);
  });

  it('20. sprint allocation respects capacity, dependencies and team assumptions', async () => {
    const { ps, id } = await orderly();
    const doc = await generate(ps, id);
    for (const s of doc.schedule.sprints) expect(s.plannedHours).toBeLessThanOrEqual(s.capacityHours + 0.01);
    const idx = indexPlan(doc);
    for (const d of doc.dependencies.filter((x) => x.type === 'blocks')) {
      const f = idx.byRef.get(d.from)!;
      const t = idx.byRef.get(d.to)!;
      if (['story', 'task'].includes(f.type) && ['story', 'task'].includes(t.type)) expect(t.sprint!).toBeGreaterThanOrEqual(f.sprintEnd!); // dependents may start in the sprint their blocker ends in
    }
    const ms = doc.schedule.milestones.find((m) => m.id === 'MS-RELEASE')!;
    expect(ms.sprint).toBe(doc.schedule.delivery.sprintsExpected);
    expect(doc.schedule.delivery.sprintsLow).toBeLessThanOrEqual(doc.schedule.delivery.sprintsHigh);
    expect(doc.schedule.criticalPath.refs.length).toBeGreaterThan(1);
    const before = doc.schedule.delivery.sprintsExpected;
    const { reply } = await say(ps, id, 'Recalculate the plan assuming two experienced engineers.');
    expect(reply.kind).toBe('change');
    const d2 = ps.getPlan(id).doc;
    expect(d2.assumptions.team.reduce((n, t) => n + t.count, 0)).toBe(2);
    expect(d2.schedule.delivery.sprintsExpected).toBeGreaterThan(before);
    expect(allItems(d2).map((i) => `${i.ref}:${i.title}`)).toEqual(allItems(doc).map((i) => `${i.ref}:${i.title}`));
    expect(reply.meta?.added ?? []).toEqual([]);
  });
});

describe('reliability of generation (21–25)', () => {
  it('21. invalid model output is corrected once without corrupting the plan', async () => {
    const { ps, id, llm } = await orderly();
    llm.once((req) => (req.purpose.startsWith('plan-items:') ? '{"items": [ {"key": "T1", "title": ' : null));
    const doc = await generate(ps, id);
    expect(doc.validation.errors).toEqual([]);
    expect(llm.calls.filter((c) => c.purpose.startsWith('plan-items:')).length).toBe(doc.summary.counts.epic + 1);
  });

  it('22–23. a rate limit or exhausted allowance stops generation with checkpoints kept; resume does not repeat finished calls', async () => {
    const { ps, id, llm } = await orderly();
    let n = 0;
    llm.once((req) => (req.purpose.startsWith('plan-items:') && ++n === 3 ? (() => { throw new LlmError('rate-limited', 'slow down'); })() : null));
    const j1 = await ps.wait(ps.generate(id).id);
    expect(j1.status).toBe('failed');
    expect(j1.error?.code).toBe('rate-limited');
    expect(ps.view(id).status).toBe('incomplete');
    expect(ps.view(id).plan).toBeNull();
    llm.once((req) => (req.purpose.startsWith('plan-items:') ? (() => { throw new LlmError('quota-exhausted', 'daily allowance used'); })() : null));
    const j2 = await ps.wait(ps.resume(id).id);
    expect(j2.error?.code).toBe('quota-exhausted');
    const callsBefore = llm.calls.map((c) => c.purpose);
    const j3 = await ps.wait(ps.resume(id).id);
    expect(j3.status).toBe('succeeded');
    const newCalls = llm.calls.slice(callsBefore.length).map((c) => c.purpose);
    expect(newCalls).not.toContain('plan-epics');
    const done = new Set(callsBefore.filter((p) => p.startsWith('plan-items:')));
    const firstTwo = [...done].slice(0, 2);
    for (const p of firstTwo) expect(newCalls).not.toContain(p);
    expect(ps.getPlan(id).doc.validation.errors).toEqual([]);
  });

  it('24. cancellation stops generation and persists no partial plan', async () => {
    const { ps, id } = await orderly();
    const job = ps.generate(id);
    ps.cancel(job.id);
    const j = await ps.wait(job.id);
    expect(['cancelled', 'succeeded'], JSON.stringify(j.error)).toContain(j.status);
    if (j.status === 'cancelled') expect(ps.view(id).plan).toBeNull();
  });

  it('25. plans, approvals and plan conversation persist across restarts (isolated SQLite)', async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'tf-plan-'));
    try {
      const repo = new SqliteRepo(dir);
      const { ps, id } = await orderly(repo);
      const doc = await generate(ps, id);
      await say(ps, id, 'Remove TASK-002.');
      ps.approve(id, 2);
      repo.close();
      const repo2 = new SqliteRepo(dir);
      const ps2 = new PlanService(repo2, () => new PlanMockLlm(), { hash });
      const v = ps2.view(id);
      expect(v.versions.map((x) => x.version)).toEqual([1, 2]);
      expect(v.plan!.status).toBe('ready-for-jira-publishing');
      expect(ps2.getPlan(id, 1).doc.initiative.uuid).toBe(doc.initiative.uuid);
      expect(v.messages.some((m) => m.kind === 'change')).toBe(true);
      repo2.close();
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe('AI Architect during planning (36–47)', () => {
  it('36–37. references with and without @, several per message, resolved only in this project', async () => {
    expect(extractRefs('Merge @TASK-012 and TASK-015, see epic-004 and @SUB-1000.')).toEqual(['TASK-012', 'TASK-015', 'EPIC-004', 'SUB-1000']);
    const repo = new MemoryRepo();
    const ps = new PlanService(repo, () => new PlanMockLlm(), { hash });
    const big = seed(repo, messagingDesign());
    const small = seed(repo, internalDesign());
    const a = await generate(ps, big);
    await generate(ps, small);
    const onlyInA = allItems(a).filter((i) => i.type === 'task').map((i) => i.ref).pop()!;
    const { reply } = await say(ps, small, `Why do we need ${onlyInA}?`);
    expect(reply.kind).toBe('clarify');
    expect(reply.text).toMatch(new RegExp(`couldn't find ${onlyInA}`));
  });

  it('38. questions and what-ifs never create a plan version', async () => {
    const { ps, id, llm } = await orderly();
    const doc = await generate(ps, id);
    const h0 = hash(JSON.stringify(doc));
    for (const q of ['Why do we need TASK-003?', 'What happens if we remove TASK-002?', 'Can this project be completed within four sprints?', 'Which activities are blocking production deployment?', 'Can EPIC-001 and EPIC-005 run in parallel?']) {
      const { reply } = await say(ps, id, q);
      expect(reply.kind).toBe('answer');
      expect(reply.meta?.access).toBe('read');
    }
    expect(ps.view(id).versions).toHaveLength(1);
    expect(hash(JSON.stringify(ps.getPlan(id).doc))).toBe(h0);
    expect(llm.calls.filter((c) => c.purpose === 'plan-ops')).toHaveLength(0);
    // The read context names the referenced item in detail, without sending the whole plan.
    const read = llm.calls.filter((c) => c.purpose.startsWith('plan-read'))[0];
    const sys = read.messages[0].content;
    expect(sys).toMatch(/TASK-003 — /);
    expect(sys.length).toBeLessThan(JSON.stringify(doc).length / 2);
  });

  it('39–43. modification, deletion, split, merge and dependency recalculation', async () => {
    const { ps, id } = await orderly();
    const doc = await generate(ps, id);
    // 39: edit
    let r = await say(ps, id, 'Rename TASK-001 to "Provision landing zone and networking".');
    expect(r.reply.kind).toBe('change');
    expect(indexPlan(ps.getPlan(id).doc).byRef.get('TASK-001')!.title).toBe('Provision landing zone and networking');
    expect(r.reply.meta?.modified).toContain('TASK-001');
    // 40/43: deletion removes dangling dependencies and recomputes
    const blocked = doc.dependencies.find((d) => d.type === 'blocks' && d.from.startsWith('TASK'))!;
    r = await say(ps, id, `Remove ${blocked.from}.`);
    const d3 = ps.getPlan(id).doc;
    expect(d3.dependencies.some((d) => d.from === blocked.from || d.to === blocked.from)).toBe(false);
    expect(r.reply.meta?.removed).toContain(blocked.from);
    expect(d3.validation.errors).toEqual([]);
    // 41: split preserves scope and traceability
    const story = allItems(d3).find((i) => i.type === 'story')!;
    r = await say(ps, id, `Split ${story.ref} into smaller independently deliverable stories.`);
    const d4 = ps.getPlan(id).doc;
    const ret = d4.history.retired.find((x) => x.ref === story.ref)!;
    expect(ret.action).toBe('split');
    expect(ret.into).toHaveLength(2);
    const parts = ret.into.map((x) => indexPlan(d4).byRef.get(x)!);
    expect(parts.every((p) => p.trace.components.length || p.trace.requirements.length)).toBe(true);
    expect(parts[0].children.length).toBe(story.children.length);
    // 42: merge deduplicates criteria and re-points dependencies
    const epic = d4.initiative.children.find((e) => e.children.filter((c) => c.type === 'task').length >= 2)!;
    const [t1, t2] = epic.children.filter((c) => c.type === 'task');
    r = await say(ps, id, `Merge @${t1.ref} and @${t2.ref}.`);
    const d5 = ps.getPlan(id).doc;
    const merged = indexPlan(d5).byRef.get(t1.ref)!;
    expect(indexPlan(d5).byRef.has(t2.ref)).toBe(false);
    expect(d5.history.retired.find((x) => x.ref === t2.ref)).toMatchObject({ action: 'merged', into: [t1.ref] });
    expect(new Set(merged.acceptanceCriteria.map((a) => a.toLowerCase())).size).toBe(merged.acceptanceCriteria.length);
    expect(d5.dependencies.some((d) => d.from === t2.ref || d.to === t2.ref)).toBe(false);
    expect(d5.validation.errors).toEqual([]);
    expect(ps.view(id).versions.map((v) => v.version)).toEqual([1, 2, 3, 4, 5]);
  });

  it('removing an epic with substantial child work asks first; an explicit cascade applies', async () => {
    const { ps, id } = await orderly();
    await generate(ps, id);
    let r = await say(ps, id, 'Remove EPIC-003.');
    expect(r.reply.kind).toBe('clarify');
    expect(r.reply.text).toMatch(/EPIC-003 .* contains \d+ work item/);
    expect(ps.view(id).versions).toHaveLength(1);
    r = await say(ps, id, 'Remove EPIC-003 and all its items.');
    expect(r.reply.kind).toBe('change');
    expect(indexPlan(ps.getPlan(id).doc).byRef.has('EPIC-003')).toBe(false);
  });

  it('a request that contradicts the approved technology is explained, not applied', async () => {
    const repo = new MemoryRepo();
    const llm = new PlanMockLlm();
    const ps = new PlanService(repo, () => llm, { hash });
    const id = seed(repo, internalDesign());
    const doc = await generate(ps, id);
    const ci = byTitle(doc, /CI pipeline/);
    const calls = llm.calls.length;
    const { reply } = await say(ps, id, `Change ${ci.ref} to use Azure DevOps instead of Jenkins.`);
    expect(reply.kind).toBe('conflict');
    expect(reply.text).toMatch(/Jenkins/);
    expect(reply.text).toMatch(/PREF-001/);
    expect(llm.calls.length).toBe(calls);
    expect(ps.view(id).versions).toHaveLength(1);
    expect(techConflicts(['Use GitHub Actions'], messagingDesign())).toEqual([]);
  });

  it('duplicate submissions and retries never apply a change twice', async () => {
    const { ps, id } = await orderly();
    await generate(ps, id);
    const a = ps.chat(id, 'Remove TASK-002.', { clientId: 'c-1' });
    await ps.wait(a.job.id);
    const b = ps.chat(id, 'Remove TASK-002.', { clientId: 'c-1' });
    expect(b.duplicate).toBe(true);
    expect(ps.view(id).versions).toHaveLength(2);
  });

  it('44–47. change metadata for highlighting, versioning, approval and immutable approved snapshots', async () => {
    const { ps, id } = await orderly();
    await generate(ps, id);
    const r = await say(ps, id, 'Add a task for database restoration testing.');
    const info = ps.view(id).info!;
    expect(info.changes!.added.length).toBeGreaterThanOrEqual(1);
    expect(r.reply.text).toMatch(/Engineering plan updated to v2\./);
    expect(r.reply.text).toMatch(/Added: TASK-\d{3}/);
    const a = ps.approve(id, 2);
    expect(a.fingerprint).toBe(hash(JSON.stringify(ps.getPlan(id, 2).doc.validation.errors.length ? null : { ...ps.getPlan(id, 2).doc, status: 'draft' })));
    expect(ps.view(id).status).toBe('ready-for-jira-publishing');
    const snapshot = JSON.stringify(ps.getPlan(id, 2).doc);
    await say(ps, id, 'Remove TASK-001.');
    expect(ps.view(id).status).toBe('draft');
    expect(ps.view(id).info!.version).toBe(3);
    expect(JSON.stringify(ps.getPlan(id, 2).doc)).toBe(snapshot);
    expect(ps.getPlan(id, 2).doc.status).toBe('ready-for-jira-publishing');
    expect(ps.getPlan(id, 3).doc.status).toBe('draft');
  });
});

describe('export and isolation (48–54)', () => {
  it('48–49. the downloadable JSON is the persisted plan, formatted and schema-valid', async () => {
    const { ps, id } = await orderly();
    await generate(ps, id);
    const out = ps.exportJson(id);
    expect(out.fileName).toBe('Orderly-Engineering-Plan-v1.json');
    const parsed = JSON.parse(out.text);
    expect(parsed).toEqual(ps.getPlan(id).doc);
    expect(PlanDocSchema.safeParse(parsed).success).toBe(true);
    expect(validatePlan(parsed).errors).toEqual([]);
    expect(out.text).toContain('\n  "schemaVersion": "1.0.0"');
    expect(out.text).not.toMatch(/gsk_|api[_-]?key|password|secret_/i);
  });

  it('53–54. the whole planning lifecycle makes zero network requests (no Jira, no GroqCloud)', async () => {
    const spy = vi.spyOn(globalThis, 'fetch');
    fetchSpy = spy;
    const { ps, id, llm } = await orderly();
    await generate(ps, id);
    await say(ps, id, 'Why do we need TASK-003?');
    await say(ps, id, 'Remove TASK-002.');
    ps.approve(id, 2);
    ps.exportJson(id);
    expect(spy).not.toHaveBeenCalled();
    expect(llm.provider).toMatch(/mock/i);
  });

  it('large backlogs: identifiers beyond 999 and deterministic finalisation stay fast', async () => {
    const { ps, id, repo } = await orderly();
    const doc = await generate(ps, id);
    const design = repo.getVersion(id, 1)!.state;
    const big = structuredClone(doc);
    const alloc = RefAllocator.forDoc(big);
    const tpl = allItems(big).find((i) => i.type === 'task' && !i.children.length)!;
    for (const e of big.initiative.children) for (let k = 0; k < 110; k++) {
      const ref = alloc.next('task');
      e.children.push({ ...structuredClone(tpl), ref, uuid: crypto.randomUUID(), title: `Synthetic task ${ref}`, children: [] } as WorkItem);
    }
    const t0 = Date.now();
    finalizePlan(big, design);
    expect(Date.now() - t0).toBeLessThan(3000);
    expect(big.validation.errors).toEqual([]);
    expect(allItems(big).some((i) => i.ref === 'TASK-1000')).toBe(true);
    expect(extractRefs('Explain TASK-1000')).toEqual(['TASK-1000']);
  });

  it('planning intent: questions read, instructions write', () => {
    const w = ['Remove TASK-003.', 'Split STORY-005 into smaller independently deliverable stories.', 'Merge TASK-004 and TASK-006.', 'Move TASK-011 into EPIC-002.', 'Add a task for database restoration testing.', 'Recalculate the plan assuming six experienced engineers.', 'Update EPIC-003 so that it includes appropriate monitoring and operational readiness work.', 'Remove repository initialization tasks because our platform team already manages repositories.', 'Change TASK-007 to use Azure DevOps instead of Jenkins.', 'Re-estimate TASK-004 at 5 points.'];
    const r = ['Why do we need TASK-003?', 'What is the purpose of EPIC-004?', 'Why is STORY-009 estimated at 8 points?', 'Which activities are blocking production deployment?', 'Can these two epics run in parallel?', 'What happens if we remove TASK-012?', 'Can this project be completed within four sprints?', 'Which work items are responsible for monitoring database performance?', 'Explain the implementation scope of SUB-021.'];
    for (const t of w) expect(classifyPlanIntent(t, false).access, t).toBe('write');
    for (const t of r) expect(classifyPlanIntent(t, false).access, t).toBe('read');
  });
});
