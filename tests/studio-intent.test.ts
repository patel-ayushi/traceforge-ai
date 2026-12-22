import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { AuthorizationError, WriteGate } from '../src/agent/authorization';
import { Harness } from '../src/agent/harness';
import { classifyIntent } from '../src/agent/intent';
import { estimateTokens, LlmError, type ChatRequest } from '../src/agent/llm';
import { MemoryRepo, type ProjectRepo } from '../src/agent/repo';
import { RequestScheduler } from '../src/agent/scheduler';
import { claimsChange, extractProposals, findDiscrepancies, lenientJson, normaliseAnswer, recoverToolCall, resolveToolName } from '../src/agent/studio';
import { SqliteRepo } from '../server/db';
import { GroqProvider } from '../server/groq';
import { azureOutline, orderlyAwsArchitecture, ScriptedLlm, tool } from './agent/mock';
import { sampleText } from './helpers';

/**
 * MOCKED regression tests for Studio intent routing, execution authorization, pending recommendations and failure
 * recovery. The model is a ScriptedLlm (no network, no GroqCloud tokens); repositories are isolated (in-memory or a
 * temporary SQLite file). These verify the application's behaviour around the model, not live model quality.
 */

const hash = (s: string) => crypto.createHash('sha256').update(s).digest('hex');
const ORDERLY = () => ({ text: sampleText('orderly'), fileName: 'orderly-oms-prd.md', format: 'md' as const });
const MUTATING = ['propose_architecture_changes', 'update_assumption', 'update_constraint', 'restore_design_version'];

async function generated(repo: ProjectRepo = new MemoryRepo(), llm = new ScriptedLlm()) {
  const h = new Harness(repo, () => llm, { hash });
  const { project, job } = h.createProject(ORDERLY());
  expect((await h.wait(job.id)).status).toBe('succeeded');
  return { h, repo, llm, id: project.id };
}

async function chat(h: Harness, id: string, text: string, opts: { clientId?: string; apply?: string } = {}) {
  const { job, message } = h.chat(id, text, {}, undefined, opts);
  const j = await h.wait(job.id);
  const v = h.view(id);
  return { job: j, view: v, message, reply: v.messages[v.messages.length - 1] };
}

/** Everything a read-only turn must leave untouched: design state, versions, constraints, requirements, approvals. */
function snapshot(h: Harness, id: string) {
  const v = h.view(id);
  const s = v.version!.state;
  return {
    currentVersion: v.project.currentVersion,
    approvedVersion: v.project.approvedVersion,
    versions: v.versions.map((x) => `${x.version}:${x.kind}`),
    stateHash: hash(JSON.stringify(s)),
    constraints: JSON.stringify(s.constraints),
    requirements: hash(JSON.stringify(s.requirements)),
    assumptions: hash(JSON.stringify(s.assumptions)),
    decisions: hash(JSON.stringify(s.decisions)),
    sections: hash(JSON.stringify(s.sections)),
    diagrams: hash(JSON.stringify(s.diagrams)),
    approvals: JSON.stringify(v.approvals),
  };
}

/** Change outline fixture (the mock patches a component only for autoscaling details; content is not under test here). */
const outlineFor = (understood: string, id = 'fulfilment-worker', details = 'add queue-depth autoscaling') => ({ ...azureOutline(orderlyAwsArchitecture()), understood, platform: null, deployment: null, componentChanges: [{ id, technology: 'Spring Boot consumer', hosting: 'Amazon ECS on Fargate', language: 'Kotlin', details, reason: 'Requested change.' }], decisionChanges: [], retiredTerms: [], affectedSectionIds: ['scalability'] });
const callsSince = (llm: ScriptedLlm, n: number) => llm.calls.slice(n);
const offeredWriteTools = (calls: ChatRequest[]) => calls.some((c) => (c.tools ?? []).some((t) => MUTATING.includes(t.name)));

// ───────────────────────── 1–13: read-only questions ─────────────────────────

const READ_ONLY = [
  'Can we commit p95 <= 200ms with this architecture?',
  'Can this design support 10 million users?',
  'Why are we not using Kubernetes?',
  'Would Kafka be a better choice?',
  'What if we migrate to Azure?',
  'Is PostgreSQL sufficient for this workload?',
  'Should we introduce Redis?',
  'Can we guarantee 99.99% availability?',
  'What would happen if the database goes down?',
  'How would you improve this architecture?',
  'We should probably use Kafka, right?',
  'Explain how we could reduce the infrastructure cost.',
  'Do not change anything. Just explain the alternatives.',
];

describe('read-only questions never modify the design (tests 1–13)', () => {
  it.each(READ_ONLY.map((q, i) => [i + 1, q]))('%i. "%s"', async (_n, q) => {
    const { h, id, llm } = await generated();
    // A model that would love to change things: every tool-carrying request proposes a modification.
    llm.once((req) => (req.tools ? { toolCalls: [tool('propose_architecture_changes', { instruction: 'Rewrite everything.', assumption_updates: [], constraint_updates: [], explain: false })] } : null));
    const before = snapshot(h, id);
    const n = llm.calls.length;
    const msgsBefore = h.view(id).messages.length;
    const { reply, view } = await chat(h, id, q);
    const calls = callsSince(llm, n);
    expect(reply.kind).toBe('answer');
    expect(reply.meta?.access).toBe('read');
    expect(reply.text).not.toMatch(/Applied as v/);
    // No mutation tools offered or executed, no change pipeline, one inference request.
    expect(offeredWriteTools(calls)).toBe(false);
    expect(calls.every((c) => !c.tools)).toBe(true);
    expect(calls.some((c) => /^change-/.test(c.purpose))).toBe(false);
    expect(calls).toHaveLength(1);
    // Architecture, requirements, constraints, assumptions, decisions, sections, diagrams, versions, approvals: unchanged.
    expect(snapshot(h, id)).toEqual(before);
    // Conversation is persisted (user message + answer).
    expect(view.messages.length).toBe(msgsBefore + 2);
    expect(view.messages[view.messages.length - 2].text).toBe(q);
  });

  it('answers from a read-only prompt with the PRD figures, discrepancies and feasibility focus', async () => {
    const { h, id, llm } = await generated();
    const n = llm.calls.length;
    await chat(h, id, 'Can we commit p95 <= 200ms with this architecture?');
    const sys = llm.calls[n].messages[0].content;
    expect(sys).toMatch(/This turn is READ-ONLY/);
    expect(sys).toMatch(/FOCUS \(feasibility\): identify which API or workflow/);
    expect(sys).toMatch(/1,200 orders per minute/);
    expect(sys).toMatch(/Checkout API p95 latency under 400 ms/);
    expect(sys).toMatch(/CAPACITY FORMULAS/);
  });

  it('persists a read-only conversation across a restart (isolated SQLite file), design untouched', async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'tf-intent-'));
    try {
      const repo = new SqliteRepo(dir);
      const { h, id } = await generated(repo);
      const before = snapshot(h, id);
      await chat(h, id, 'Can we commit p95 <= 200ms with this architecture?');
      repo.close();
      const repo2 = new SqliteRepo(dir);
      const h2 = new Harness(repo2, () => new ScriptedLlm(), { hash });
      expect(snapshot(h2, id)).toEqual(before);
      const msgs = h2.view(id).messages;
      expect(msgs.map((m) => m.text)).toContain('Can we commit p95 <= 200ms with this architecture?');
      expect(msgs[msgs.length - 1].meta?.access).toBe('read');
      repo2.close();
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });
});

// ───────────────────────── 14–18: explicit modifications ─────────────────────────

describe('explicit modification instructions still execute directly (tests 14–18)', () => {
  const cases: [number, string, Record<string, unknown> | null, boolean][] = [
    [14, 'Update the architecture to target p95 <= 200ms.', outlineFor('Target p95 ≤ 200 ms for checkout.'), false],
    [15, 'Please replace AWS with Azure.', null, false],
    [16, 'Can you please update the design to use Kafka?', outlineFor('Use Kafka for domain events.'), false],
    [17, 'Implement Redis caching.', outlineFor('Add Redis caching.'), false],
    [18, 'Change the database to PostgreSQL and explain why.', outlineFor('Use PostgreSQL.'), true],
  ];
  it.each(cases)('%i. "%s"', async (_n, q, outline, explain) => {
    const { h, id, llm } = await generated();
    const cloud = /azure/i.test(q);
    llm.once((req) => (req.tools ? { toolCalls: [tool(cloud ? 'update_constraint' : 'propose_architecture_changes', cloud ? { category: 'cloud', value: 'Azure', action: 'set' } : { instruction: `${q} (resolved)`, assumption_updates: [], constraint_updates: [], explain })] } : null));
    if (outline) llm.once((req) => (req.jsonSchema?.name === 'change_outline' ? JSON.stringify(outline) : null));
    const n = llm.calls.length;
    const { reply, view } = await chat(h, id, q);
    expect(reply.kind, reply.text).toBe('change');
    expect(reply.meta?.access).toBe('write');
    expect(view.project.currentVersion).toBe(2);
    expect(offeredWriteTools(callsSince(llm, n))).toBe(true);
    expect(view.version!.changes!.sourceMessageId).toBe(view.messages[view.messages.length - 2].id);
    if (explain) expect(llm.calls.filter((c) => c.purpose.startsWith('studio:')).at(-1)!.tools!.some((t) => t.name === 'propose_architecture_changes')).toBe(true);
  });
});

// ───────────────────────── 19–25: multi-turn authorization ─────────────────────────

const answerWith = (body: string, proposals: [string, string][]) => `${body}\n\nWould you like me to update the architecture accordingly?\n<proposal>\n${proposals.map(([s, i]) => `- ${s} :: ${i}`).join('\n')}\n</proposal>`;

describe('pending recommendations and follow-up authorization (tests 19–25)', () => {
  it('19. feasibility question → recommendation → "Yes, go ahead." executes once, one new version', async () => {
    const { h, id, llm } = await generated();
    llm.once((req) => (!req.tools && req.role === 'studio-agent' ? answerWith('**Not committable yet.** The 400 ms NFR is met on paper; 200 ms needs evidence.', [['Target p95 ≤ 200 ms for checkout', 'Add queue-depth autoscaling for the fulfilment worker.']]) : null));
    const q = await chat(h, id, 'Can we commit p95 <= 200ms with this architecture?');
    expect(q.reply.kind).toBe('answer');
    expect(q.view.project.currentVersion).toBe(1);
    expect(q.reply.text).not.toMatch(/<proposal>/);
    const rec = q.view.project.meta.recommendations.at(-1)!;
    expect(rec).toMatchObject({ status: 'pending', version: 1, origin: 'ai', messageId: q.reply.id, sourceMessageId: q.message.id, summary: 'Target p95 ≤ 200 ms for checkout' });
    expect(q.reply.meta?.recommendationIds).toEqual([rec.id]);
    llm.once((req) => (req.jsonSchema?.name === 'change_outline' ? JSON.stringify(outlineFor('Add queue-depth autoscaling.')) : null));
    const n = llm.calls.length;
    const yes = await chat(h, id, 'Yes, go ahead.');
    expect(yes.reply.kind, yes.reply.text).toBe('change');
    expect(yes.view.project.currentVersion).toBe(2);
    // The approval itself needs no model call to decide intent: it goes straight to the change pipeline.
    expect(callsSince(llm, n).some((c) => c.purpose.startsWith('studio'))).toBe(false);
    expect(callsSince(llm, n).find((c) => c.purpose === 'change-plan')!.messages.map((m) => m.content).join('\n')).toMatch(/queue-depth autoscaling for the fulfilment worker/);
    const after = yes.view.project.meta.recommendations.find((r) => r.id === rec.id)!;
    expect(after.status).toBe('applied');
    expect(after.consumedBy).toBe(yes.message.id);
    // Saying yes again cannot apply it twice.
    const again = await chat(h, id, 'Yes, go ahead.');
    expect(again.reply.kind).not.toBe('change');
    expect(again.view.project.currentVersion).toBe(2);
  });

  it('20. recommendation → "No, just explain the cost." continues the discussion, nothing applied', async () => {
    const { h, id } = await generated();
    await chat(h, id, 'Would Kubernetes be a better option?');
    const before = snapshot(h, id);
    const { reply, view } = await chat(h, id, 'No, just explain the cost.');
    expect(reply.kind).toBe('answer');
    expect(reply.meta?.access).toBe('read');
    expect(snapshot(h, id)).toEqual(before);
    expect(view.project.meta.recommendations[0].status).toBe('declined');
  });

  it('21. several alternatives → ambiguous "Yes." asks which; "Apply option 2" applies exactly that one', async () => {
    const { h, id, llm } = await generated();
    llm.once((req) => (!req.tools && req.role === 'studio-agent' ? answerWith('Two ways to get there.', [['Cache reads in Redis', 'Add a Redis cache for order reads.'], ['Autoscale the worker', 'Add queue-depth autoscaling for the fulfilment worker.']]) : null));
    await chat(h, id, 'How would you improve this architecture?');
    const before = snapshot(h, id);
    const yes = await chat(h, id, 'Yes.');
    expect(yes.reply.kind).toBe('clarify');
    expect(yes.reply.text).toMatch(/which one/i);
    expect(snapshot(h, id)).toEqual(before);
    llm.once((req) => (req.jsonSchema?.name === 'change_outline' ? JSON.stringify(outlineFor('Add queue-depth autoscaling.')) : null));
    const pick = await chat(h, id, 'Apply option 2');
    expect(pick.reply.kind, pick.reply.text).toBe('change');
    const recs = pick.view.project.meta.recommendations;
    expect(recs.find((r) => r.option === 2)!.status).toBe('applied');
    expect(recs.find((r) => r.option === 1)!.status).not.toBe('applied');
    const plan = llm.calls.find((c) => c.purpose === 'change-plan')!.messages.map((m) => m.content).join('\n');
    expect(plan).toMatch(/queue-depth autoscaling/);
    expect(plan).not.toMatch(/Redis cache for order reads/);
  });

  it('22. recommendation → unrelated discussion → "Go ahead." confirms first instead of executing', async () => {
    const { h, id, llm } = await generated();
    await chat(h, id, 'Would Kubernetes be a better option?');
    await chat(h, id, 'Explain the cache.');
    const before = snapshot(h, id);
    const go = await chat(h, id, 'Go ahead.');
    expect(go.reply.kind).toBe('clarify');
    expect(go.reply.text).toMatch(/Just to confirm/);
    expect(snapshot(h, id)).toEqual(before);
    // An explicit confirmation of the named proposal then executes it.
    llm.once((req) => (req.jsonSchema?.name === 'change_outline' ? JSON.stringify(outlineFor('Add queue-depth autoscaling.')) : null));
    const yes = await chat(h, id, 'Yes');
    expect(yes.reply.kind, yes.reply.text).toBe('change');
    expect(yes.view.project.currentVersion).toBe(2);
  });

  it('23. a recommendation never carries over to another project', async () => {
    const repo = new MemoryRepo();
    const llm = new ScriptedLlm();
    const a = await generated(repo, llm);
    const b = await generated(repo, llm);
    await chat(a.h, a.id, 'Would Kubernetes be a better option?');
    const beforeA = snapshot(a.h, a.id);
    const beforeB = snapshot(b.h, b.id);
    const go = await chat(b.h, b.id, 'Go ahead.');
    expect(go.reply.kind).toBe('clarify');
    expect(go.reply.text).toMatch(/no pending recommendation/i);
    expect(snapshot(a.h, a.id)).toEqual(beforeA);
    expect(snapshot(b.h, b.id)).toEqual(beforeB);
    expect(b.h.view(b.id).project.meta.recommendations).toEqual([]);
    // Applying project A's recommendation id inside project B is refused.
    const recA = a.h.view(a.id).project.meta.recommendations[0].id;
    expect(() => b.h.chat(b.id, 'Apply', {}, undefined, { apply: recA })).toThrow(/does not exist in this project/);
  });

  it('24. a recommendation made for an older version is not executed against a newer one', async () => {
    const { h, id, llm } = await generated();
    await chat(h, id, 'my company uses Azure not AWS, please update the entire system accordingly.'); // v2
    llm.once((req) => (!req.tools && req.role === 'studio-agent' ? answerWith('Worth doing.', [['Autoscale the worker', 'Add queue-depth autoscaling for the fulfilment worker.']]) : null));
    await chat(h, id, 'Should we autoscale the worker?'); // recommendation for v2
    h.undo(id); // v3: design moved on without the recommendation being resolved
    const before = snapshot(h, id);
    const rec = h.view(id).project.meta.recommendations.at(-1)!;
    expect(rec.version).toBe(2);
    const confirm = await chat(h, id, 'Yes, go ahead.');
    expect(confirm.reply.kind).toBe('clarify'); // not the immediately preceding proposal
    const yes = await chat(h, id, 'Yes');
    expect(yes.reply.kind).toBe('clarify');
    expect(yes.reply.text).toMatch(/made for \*\*v2\*\*.*now \*\*v3\*\*/);
    expect(snapshot(h, id)).toEqual(before);
    expect(yes.view.project.meta.recommendations.find((r) => r.id === rec.id)!.status).toBe('stale');
    expect(() => h.chat(id, 'Apply', {}, undefined, { apply: rec.id })).toThrow(/no longer pending/);
  });

  it('25. double-clicked "Apply recommendation" executes once', async () => {
    const { h, id, llm } = await generated();
    await chat(h, id, 'Would Kubernetes be a better option?');
    const rec = h.view(id).project.meta.recommendations[0];
    llm.once((req) => (req.jsonSchema?.name === 'change_outline' ? JSON.stringify(outlineFor('Add queue-depth autoscaling.')) : null));
    const first = h.chat(id, `Apply the recommendation: ${rec.summary}`, {}, 1, { apply: rec.id, clientId: 'click-1' });
    // Same click delivered twice (same client id): the original turn is returned, nothing new is created.
    const dup = h.chat(id, `Apply the recommendation: ${rec.summary}`, {}, 1, { apply: rec.id, clientId: 'click-1' });
    expect(dup.duplicate).toBe(true);
    expect(dup.message.id).toBe(first.message.id);
    // A second, separate click while the first runs is refused.
    expect(() => h.chat(id, `Apply the recommendation: ${rec.summary}`, {}, 1, { apply: rec.id, clientId: 'click-2' })).toThrow(/still working|already/);
    await h.wait(first.job.id);
    // A click after completion is refused too.
    expect(() => h.chat(id, `Apply the recommendation: ${rec.summary}`, {}, 2, { apply: rec.id, clientId: 'click-3' })).toThrow(/already been applied/);
    const v = h.view(id);
    expect(v.project.currentVersion).toBe(2);
    expect(v.versions).toHaveLength(2);
    expect(v.messages.filter((m) => m.role === 'user' && m.text.startsWith('Apply the recommendation'))).toHaveLength(1);
    expect(v.project.meta.recommendations[0].status).toBe('applied');
  });
});

// ───────────────────────── 26–38: failure recovery ─────────────────────────

describe('failure recovery never causes unauthorized or duplicate changes (tests 26–38)', () => {
  const realFetch = globalThis.fetch;
  afterEach(() => { globalThis.fetch = realFetch; vi.useRealTimers(); });

  it('26. malformed JSON: tool arguments are never guessed; markdown-wrapped JSON answers are normalised', async () => {
    const { h, id, llm } = await generated();
    llm.once((req) => (req.tools ? { toolCalls: [{ id: 'c1', name: 'propose_architecture_changes', arguments: '{"instruction": "Use Kafka", assumption_updates: [' }] } : null));
    const w = await chat(h, id, 'Update the design to use Kafka.');
    expect(w.view.project.currentVersion).toBe(1);
    expect(llm.calls.some((c) => c.purpose === 'change-plan')).toBe(false);
    llm.once((req) => (!req.tools && req.role === 'studio-agent' ? { content: '```json\n{"answer_markdown": "PostgreSQL is sufficient for 1,200 orders/min with headroom."}\n```' } : null));
    const r = await chat(h, id, 'Is PostgreSQL sufficient for this workload?');
    expect(r.reply.kind).toBe('answer');
    expect(r.reply.text).toBe('PostgreSQL is sufficient for 1,200 orders/min with headroom.');
  });

  it('27. missing optional presentation fields do not fail an otherwise valid answer', async () => {
    const { h, id, llm } = await generated();
    llm.once((req) => (!req.tools && req.role === 'studio-agent' ? { content: 'Yes — with caveats. No proposal block here.' } : null));
    const a = await chat(h, id, 'Should we introduce Redis?');
    expect(a.reply.kind).toBe('answer');
    expect(a.view.project.meta.recommendations).toEqual([]);
    // Write path: respond without the optional recommendation field.
    llm.once((req) => (req.tools ? { toolCalls: [tool('respond', { answer_markdown: 'That is already the case.' })] } : null));
    const b = await chat(h, id, 'Make sure we use PostgreSQL.');
    expect(b.reply.kind).toBe('answer');
    expect(b.view.project.currentVersion).toBe(1);
  });

  it('28. provider-rejected tool calls (as seen in the live logs) are recovered without changes', async () => {
    const { h, id, llm } = await generated();
    const prose = '**Answer**\n\nThe current architecture can approach a p95 of 200 ms for checkout, but it cannot be committed yet without load-test evidence at 1,200 orders per minute.';
    // Read path: "Tool choice is required, but model did not call a tool" with a prose answer in failed_generation.
    llm.once(() => { throw Object.assign(new LlmError('invalid-output', 'tool_use_failed'), { failedGeneration: prose }); });
    const n = llm.calls.length;
    const a = await chat(h, id, 'Can we commit p95 <= 200ms with this architecture?');
    expect(a.reply.kind).toBe('answer');
    expect(a.reply.text).toMatch(/cannot be committed yet/);
    expect(callsSince(llm, n)).toHaveLength(1); // salvaged locally, no second request
    // Write path: hallucinated tool "response_schema" carrying an answer → treated as a read-only answer.
    llm.once((req) => { if (!req.tools) return null; throw Object.assign(new LlmError('invalid-output', 'tool_use_failed'), { failedGeneration: '{"name": "response_schema", "arguments": {"answer_markdown": "It already uses PostgreSQL."}}' }); });
    const b = await chat(h, id, 'Make sure we use PostgreSQL.');
    expect(b.reply.kind).toBe('answer');
    expect(b.reply.text).toBe('It already uses PostgreSQL.');
    expect(b.view.project.currentVersion).toBe(1);
  });

  // Shape observed in the live logs on 2026-12-22: eight valid modifications rejected because the call was labelled
  // "commentary" / "json" (HTTP 400 "attempted to call tool 'commentary' which was not in request.tools").
  const mislabelled = (name: string, args: Record<string, unknown>) => () => { throw Object.assign(new LlmError('invalid-output', 'tool_use_failed'), { failedGeneration: `{"name": "${name}", "arguments": ${JSON.stringify(args, null, 2)}}` }); };
  const MOD = { assumption_updates: [], constraint_updates: [], explain: true, instruction: 'Add queue-depth autoscaling to the fulfilment worker.\n2. Keep everything else.' };
  const APPLY = 'Apply all recommended changes to potentially achieve p95 <= 200 ms  (or improve performance).';

  it.each(['commentary', 'json'])('28b. a valid modification labelled "%s" is applied once, without a second studio request', async (name) => {
    const { h, id, llm } = await generated();
    const n = llm.calls.length;
    llm.once((req) => (req.tools ? mislabelled(name, MOD)() : null));
    llm.once((req) => (req.purpose === 'change-plan' ? JSON.stringify(outlineFor('Queue-depth autoscaling')) : null));
    const r = await chat(h, id, APPLY);
    expect(r.reply.kind, r.reply.text).toBe('change');
    expect(r.view.project.currentVersion).toBe(2);
    const calls = callsSince(llm, n);
    expect(calls.filter((c) => c.purpose.startsWith('studio:'))).toHaveLength(1);
    expect(calls.find((c) => c.purpose === 'change-plan')!.messages.map((m) => m.content).join('\n')).toContain(MOD.instruction);
  });

  it('28c. a mislabelled modification is still validated strictly: specific correction, then nothing applied', async () => {
    const { h, id, llm } = await generated();
    const bad = { ...MOD, assumption_updates: [{ key: 'not_an_assumption', value: 200 }] };
    llm.once((req) => (req.tools ? mislabelled('commentary', bad)() : null));
    llm.once((req) => (req.tools ? mislabelled('commentary', bad)() : null));
    const r = await chat(h, id, APPLY);
    expect(r.reply.kind).toBe('error');
    expect(r.view.project.currentVersion).toBe(1);
    expect(llm.calls.some((c) => c.purpose === 'change-plan')).toBe(false);
    expect(llm.calls.filter((c) => c.purpose.startsWith('studio:')).at(-1)!.messages.at(-1)!.content).toMatch(/failed validation[\s\S]*not_an_assumption/);
  });

  it('28d. a mislabelled modification on a read-only question stays a non-binding proposal', async () => {
    const { h, id, llm } = await generated();
    const before = snapshot(h, id);
    llm.once((req) => (!req.tools && req.role === 'studio-agent' ? mislabelled('commentary', MOD)() : null));
    const r = await chat(h, id, 'Should we introduce Redis?');
    expect(r.reply.kind).toBe('answer');
    expect(r.reply.text).toMatch(/if you confirm/);
    expect(snapshot(h, id)).toEqual(before);
  });

  it('28e. tool names are inferred only from an exact, unambiguous argument signature', () => {
    expect(resolveToolName('commentary', MOD)).toBe('propose_architecture_changes');
    expect(resolveToolName('commentary', { ...MOD, extra: 1 })).toBe('commentary');
    expect(resolveToolName('commentary', { instruction: 'Only part of the arguments' })).toBe('commentary');
    expect(resolveToolName('commentary', {})).toBe('commentary');
    expect(resolveToolName('respond', MOD)).toBe('respond'); // a real tool name is never reinterpreted
    // Pretty-printed arguments with raw newlines inside a string parse without breaking the JSON structure.
    expect(lenientJson('{\n  "instruction": "1. A\n2. \\"B\\"",\n  "explain": true\n}')).toEqual({ instruction: '1. A\n2. "B"', explain: true });
    expect(recoverToolCall(JSON.stringify(MOD))?.name).toBe('propose_architecture_changes');
  });

  it('28f. "apply all recommended changes": the model receives the recommendations at the end of a long answer', async () => {
    const { h, id, llm } = await generated();
    const recs = '| R1 | Provisioned concurrency for the order API |\n| R5 | Load-testing harness before rollout |';
    llm.once((req) => (!req.tools && req.role === 'studio-agent' ? { content: `Not committable yet. ${'Detailed latency budget reasoning. '.repeat(140)}\n${recs}` } : null));
    await chat(h, id, 'Can we commit p95 <= 200ms with this architecture?');
    const n = llm.calls.length;
    llm.once((req) => (req.tools ? mislabelled('commentary', MOD)() : null));
    llm.once((req) => (req.purpose === 'change-plan' ? JSON.stringify(outlineFor('Queue-depth autoscaling')) : null));
    const r = await chat(h, id, APPLY);
    expect(r.reply.kind, r.reply.text).toBe('change');
    const studio = callsSince(llm, n).find((c) => c.purpose === 'studio:1')!;
    expect(studio.messages.some((m) => m.role === 'assistant' && m.content.includes(recs))).toBe(true);
    expect(estimateTokens(studio.messages, JSON.stringify(studio.tools)) + studio.maxCompletionTokens).toBeLessThanOrEqual(7600);
    expect(studio.maxCompletionTokens).toBeGreaterThanOrEqual(1900);
  });

  it('29. truncated output: retried once with a larger completion budget', async () => {
    const { h, id, llm } = await generated();
    llm.once((req) => (!req.tools && req.role === 'studio-agent' ? { content: '', finishReason: 'length' } : null));
    const n = llm.calls.length;
    const r = await chat(h, id, 'What would happen if the database goes down?');
    const calls = callsSince(llm, n);
    expect(calls).toHaveLength(2);
    expect(calls[1].maxCompletionTokens).toBeGreaterThan(calls[0].maxCompletionTokens);
    expect(r.reply.kind).toBe('answer');
    // A long answer that hit the limit is kept, with an honest note, rather than discarded.
    llm.once((req) => (!req.tools && req.role === 'studio-agent' ? { content: `Long analysis. ${'Detail. '.repeat(120)}`, finishReason: 'length' } : null));
    const t = await chat(h, id, 'Explain the cache.');
    expect(t.reply.text).toMatch(/reached the length limit/);
  });

  it('30. temporary network failure: provider retries with bounded backoff; harness offers Retry', async () => {
    vi.useFakeTimers();
    let n = 0;
    globalThis.fetch = (async () => {
      n++;
      if (n === 1) throw new TypeError('fetch failed');
      return new Response(JSON.stringify({ choices: [{ message: { content: 'ok' }, finish_reason: 'stop' }], usage: { prompt_tokens: 1, completion_tokens: 1, total_tokens: 2 }, model: 'm' }), { status: 200 });
    }) as typeof fetch;
    const g = new GroqProvider({ apiKey: 'gsk_test_not_real_000000000000', model: 'm', baseUrl: 'https://api.groq.test/openai/v1', reasoningEffort: 'low' }, new RequestScheduler({ rpm: 100, rpd: 100, tpm: 100_000, tpd: 1_000_000, reserveRequests: 0 }));
    const p = g.chat({ role: 'studio-agent', purpose: 't', messages: [{ role: 'user', content: 'hi' }], maxCompletionTokens: 50 });
    await vi.advanceTimersByTimeAsync(5000);
    expect((await p).content).toBe('ok');
    expect(n).toBe(2);
    vi.useRealTimers();
    // When the provider gives up, the turn fails cleanly and can be retried without retyping.
    const { h, id, llm } = await generated();
    llm.once(() => { throw new LlmError('network', 'Network error contacting GroqCloud.'); });
    const r = await chat(h, id, 'Should we introduce Redis?');
    expect(r.reply.kind).toBe('error');
    expect(r.reply.meta?.retryable).toBe(true);
    expect(r.reply.text).toMatch(/could not reach GroqCloud.*unchanged \(still v1\)/);
  });

  it('31. HTTP 429 rate limiting is reported as such (distinct from technical failure) and is retryable', async () => {
    const { h, id, llm } = await generated();
    llm.once(() => { throw new LlmError('rate-limited', 'Rate limit reached.'); });
    const r = await chat(h, id, 'Should we introduce Redis?');
    expect(r.reply.kind).toBe('error');
    expect(r.reply.meta).toMatchObject({ errorCode: 'rate-limited', retryable: true });
    expect(r.reply.text).toMatch(/rate-limiting/);
    expect(r.view.project.currentVersion).toBe(1);
  });

  it('32. exhausted daily quota: accurate message, no automatic or manual retry loop', async () => {
    const { h, id, llm } = await generated();
    llm.once(() => { throw new LlmError('quota-exhausted', 'GroqCloud reports the free-tier daily allowance for this model is used up (next request possible in about 7m).'); });
    const n = llm.calls.length;
    const r = await chat(h, id, 'Should we introduce Redis?');
    expect(callsSince(llm, n)).toHaveLength(1);
    expect(r.reply.meta).toMatchObject({ errorCode: 'quota-exhausted', retryable: false });
    expect(r.reply.text).toMatch(/daily allowance/);
    expect(() => h.retry(id, r.message.id)).toThrow(/cannot be fixed by retrying/);
  });

  it('33. invalid modification payload: strict validation, one correction, never applied', async () => {
    const { h, id, llm } = await generated();
    const bad = () => ({ toolCalls: [tool('propose_architecture_changes', { instruction: 'Scale up', assumption_updates: [{ key: 'not_an_assumption', value: 'lots' }], constraint_updates: [{ category: 'galaxy', value: '', action: 'set' }], explain: 'no' })] });
    llm.once((req) => (req.tools ? bad() : null));
    llm.once((req) => (req.tools ? bad() : null));
    const r = await chat(h, id, 'Update the design to support 10 million users.');
    expect(r.reply.kind).toBe('error');
    expect(r.view.project.currentVersion).toBe(1);
    expect(llm.calls.some((c) => c.purpose === 'change-plan')).toBe(false);
    const correction = llm.calls.filter((c) => c.purpose.startsWith('studio:')).at(-1)!.messages.at(-1)!.content;
    expect(correction).toMatch(/failed validation[\s\S]*not_an_assumption/);
  });

  it('34. a write tool proposed for a read-only question is never executed (becomes a proposal)', async () => {
    const { h, id, llm } = await generated();
    llm.once((req) => (!req.tools && req.role === 'studio-agent' ? { content: '', toolCalls: [tool('propose_architecture_changes', { instruction: 'Introduce Redis caching for order reads.', assumption_updates: [], constraint_updates: [], explain: false })] } : null));
    const before = snapshot(h, id);
    const r = await chat(h, id, 'Should we introduce Redis?');
    expect(r.reply.kind).toBe('answer');
    expect(r.reply.text).toMatch(/if you confirm/);
    expect(snapshot(h, id)).toEqual(before);
    expect(llm.calls.some((c) => c.purpose === 'change-plan')).toBe(false);
    expect(r.view.project.meta.recommendations[0]).toMatchObject({ status: 'pending', instruction: 'Introduce Redis caching for order reads.' });
  });

  it('35. repeated delivery after a successful change creates no second version', async () => {
    const { h, id } = await generated();
    const text = 'my company uses Azure not AWS, please update the entire system accordingly.';
    const first = h.chat(id, text, {}, 1, { clientId: 'req-1' });
    await h.wait(first.job.id);
    const dup = h.chat(id, text, {}, 1, { clientId: 'req-1' });
    expect(dup.duplicate).toBe(true);
    expect(() => h.retry(id, first.message.id)).toThrow(/already has a reply/);
    const v = h.view(id);
    expect(v.versions).toHaveLength(2);
    expect(v.messages.filter((m) => m.role === 'user')).toHaveLength(1);
  });

  it('36. failed correction attempt followed by the user pressing Retry: same message, one version', async () => {
    const { h, id, llm } = await generated();
    llm.once((req) => { if (!req.tools) return null; throw new LlmError('invalid-output', 'tool_use_failed'); });
    llm.once((req) => { if (!req.tools) return null; throw new LlmError('invalid-output', 'tool_use_failed'); });
    const failed = await chat(h, id, 'my company uses Azure not AWS, please update the entire system accordingly.');
    expect(failed.reply.kind).toBe('error');
    expect(failed.reply.meta?.retryable).toBe(true);
    expect(failed.view.project.currentVersion).toBe(1);
    const { job } = h.retry(id, failed.message.id);
    await h.wait(job.id);
    const v = h.view(id);
    expect(v.project.currentVersion).toBe(2);
    expect(v.messages.filter((m) => m.role === 'user')).toHaveLength(1); // no duplicate user bubble
    expect(v.messages.at(-1)!.replyTo).toBe(failed.message.id);
    expect(() => h.retry(id, failed.message.id)).toThrow(/already has a reply/);
  });

  it('37. cancellation during a modification leaves the design intact and releases the approval', async () => {
    const { h, id, llm } = await generated();
    await chat(h, id, 'Would Kubernetes be a better option?');
    let jobId = '';
    llm.once((req) => {
      if (req.purpose !== 'change-plan') return null;
      h.cancel(jobId);
      throw new LlmError('cancelled', 'The request was cancelled.');
    });
    const { job } = h.chat(id, 'Yes, go ahead.');
    jobId = job.id;
    const j = await h.wait(job.id);
    expect(j.status).toBe('cancelled');
    const v = h.view(id);
    expect(v.project.currentVersion).toBe(1);
    expect(v.messages.at(-1)!.text).toMatch(/cancelled.*unchanged/i);
    expect(v.project.meta.recommendations[0].status).toBe('pending'); // can still be approved later
  });

  it('38. an answer falsely claiming a change is corrected; nothing is applied', async () => {
    const { h, id, llm } = await generated();
    llm.once((req) => (!req.tools && req.role === 'studio-agent' ? { content: "I've updated the architecture to use Redis. Applied as v2." } : null));
    const before = snapshot(h, id);
    const r = await chat(h, id, 'Should we introduce Redis?');
    expect(r.reply.kind).toBe('answer');
    expect(r.reply.text).toMatch(/no changes were made.*still \*\*v1\*\*/);
    expect(snapshot(h, id)).toEqual(before);
  });
});

// ───────────────────────── units ─────────────────────────

describe('intent classification (semantic categories, not keywords)', () => {
  const access = (t: string, hasPending = true) => classifyIntent(t, { hasPending }).access;
  it('distinguishes asking about the design from asking the assistant to change it', () => {
    expect(access('Can you please update the architecture to use Azure?')).toBe('write');
    expect(access('Can this architecture run on Azure?')).toBe('read');
    expect(access('Can we switch to Kafka?')).toBe('read');
    expect(access('Could you switch the queue to Kafka?')).toBe('write');
    expect(access('Would you change the database?')).toBe('read');
    expect(access('Would you please change the database to PostgreSQL?')).toBe('write');
    expect(access('Please explain how we could update the design to use Kafka.')).toBe('read');
    expect(access('Update the system to target p95 <= 200ms.')).toBe('write');
    expect(access('Remove Kubernetes and use managed container services.')).toBe('write');
    expect(access('Update the architecture to support 10 million DAU.')).toBe('write');
  });
  it('treats stated preferences and standards as needing confirmation, not as instructions', () => {
    expect(access('We are an Azure shop now.')).toBe('clarify');
    expect(access('We need to migrate to Azure.')).toBe('clarify');
    expect(access('We should probably use Kafka, right?')).toBe('read');
  });
  it('recognises approvals, declines and option choices', () => {
    for (const t of ['Implement that.', 'Yes, please make those changes.', 'Go ahead.', 'Apply your recommendation.', 'Yes, go ahead.', 'Please implement your previous recommendation.']) expect(access(t), t).toBe('approve');
    expect(classifyIntent('Proceed with the second option.', { hasPending: true }).option).toBe(2);
    for (const t of ['No.', 'Not right now.', 'Let us discuss further.', 'What would that cost?', 'Why do we need that?', 'Yes, but what would it cost?']) expect(access(t), t).toBe('read');
    expect(classifyIntent('No, just explain the cost.', { hasPending: true }).declines).toBe(true);
    expect(access('Yes', false)).toBe('clarify');
  });
  it('is not triggered by targets, technology names or volumes alone', () => {
    for (const t of ['p95 <= 200ms with Redis and Kafka at 10 million users?', 'Azure, Kafka, PostgreSQL, 99.99%?', 'Is 1,200 orders per minute realistic on Container Apps?']) expect(access(t), t).toBe('read');
  });
});

describe('execution authorization gate', () => {
  const at = { projectId: 'p', messageId: 'm', baseVersion: 3 };
  it('issues no grant for read or clarify intents, or for an approval without a proposal', () => {
    const g = new WriteGate();
    expect(g.issue({ access: 'read' }, at)).toBeNull();
    expect(g.issue({ access: 'clarify' }, at)).toBeNull();
    expect(g.issue({ access: 'approve' }, at)).toBeNull();
  });
  it('rejects forged, foreign, stale and reused grants', () => {
    const g: WriteGate = new WriteGate();
    const grant = g.issue({ access: 'write' }, at)!;
    expect(() => g.check({ ...grant }, at)).toThrow(AuthorizationError); // forged copy
    expect(() => g.check(grant, { ...at, messageId: 'other' })).toThrow(/does not belong/);
    expect(() => g.check(grant, { ...at, baseVersion: 4 })).toThrow(/moved/);
    g.check(grant, at);
    expect(g.consume(grant)).toBe(true);
    expect(g.consume(grant)).toBe(false);
    expect(() => g.check(grant, at)).toThrow(/already applied/);
  });
});

describe('response normalisation helpers', () => {
  it('extracts proposals and keeps the visible answer', () => {
    const { markdown, proposals } = extractProposals('Answer.\n\nWould you like me to?\n<proposal>\n- Add Redis :: Add a Redis cache for order reads.\n- Bad\n</proposal>');
    expect(markdown).toBe('Answer.\n\nWould you like me to?');
    expect(proposals).toEqual([{ summary: 'Add Redis', instruction: 'Add a Redis cache for order reads.' }]);
  });
  it('strips template tokens and JSON wrappers', () => {
    expect(normaliseAnswer('<|channel|>final<|message|>Hello there')).toBe('Hello there');
    expect(normaliseAnswer('{"answer_markdown":"Hi"}')).toBe('Hi');
  });
  it('detects claims of having changed the design', () => {
    expect(claimsChange("I've updated the architecture.")).toBe(true);
    expect(claimsChange('The design was migrated to Azure in v8 (history).')).toBe(false);
  });
  it('flags PRD-stated rates that disagree with assumption-derived capacity (generic)', async () => {
    const { h, id } = await generated();
    const s = structuredClone(h.view(id).version!.state);
    s.assumptions = [
      { ...s.assumptions[0], key: 'daily_active_users', value: 200000, basis: 'assumption' },
      { ...s.assumptions[0], key: 'orders_per_user_per_day', value: 0.05, basis: 'assumption' },
      { ...s.assumptions[0], key: 'peak_to_average_ratio', value: 5, basis: 'assumption' },
    ];
    s.capacityModel = [
      { key: 'avg_orders_per_day', label: 'a', formula: 'daily_active_users * orders_per_user_per_day', unit: 'orders/day' } as never,
      { key: 'peak_orders_per_minute', label: 'b', formula: 'avg_orders_per_day / 1440 * peak_to_average_ratio', unit: 'orders/min' } as never,
    ];
    s.capacity = [{ key: 'avg_orders_per_day', value: 10000, unit: 'orders/day' } as never, { key: 'peak_orders_per_minute', value: 34.72, unit: 'orders/min' } as never];
    const d = findDiscrepancies(s);
    expect(d).toHaveLength(1);
    expect(d[0]).toMatch(/1,200 orders per minute.*peak_orders_per_minute = .*34\.7.*daily_active_users=200000/);
  });
});
