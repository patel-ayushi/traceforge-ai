import crypto from 'node:crypto';
import fs from 'node:fs';
import { describe, expect, it } from 'vitest';
import type { ChatRequest, LlmProvider } from '../../src/agent/llm';
import { LlmError } from '../../src/agent/llm';
import { PlanDocSchema } from '../../src/agent/plan/types';
import { MemoryStore } from '../../src/app/store';
import { handleApi, type ApiDeps } from '../../src/forge/api';
import { K, type JobRow } from '../../src/forge/hostedRepo';
import { getPacked, putPacked } from '../../src/forge/packed';
import { runQueued, STALE_MS, type QueueEvent } from '../../src/forge/worker';
import { PlanMockLlm } from '../agent/planMock';
import { JiraSite, STANDARD } from './jiraSite';

/** Forge KVS rules enforced in memory: key pattern and 240 KiB per value. */
class KvsLikeStore extends MemoryStore {
  private check(key: string, value: unknown) {
    if (!/^(?!\s+$)[a-zA-Z0-9:._\s\-#]+$/.test(key) || key.length > 500) throw new Error(`invalid key ${key}`);
    if (Buffer.byteLength(JSON.stringify(value)) > 240 * 1024) throw new Error(`value too large: ${key}`);
  }
  async set<T>(key: string, value: T) { this.check(key, value); return super.set(key, value); }
  async setIfAbsent<T>(key: string, value: T) { this.check(key, value); return super.setIfAbsent(key, value); }
}

const PRD = fs.readFileSync('samples/orderly-oms-prd.md', 'utf8');
const ann = { accountId: 'ann' };
const bob = { accountId: 'bob' };

/** The deployed backend with an in-memory store, queue and Jira. `cost` tokens per model call force rate waits. */
function world(o: { cost?: number; development?: boolean; configured?: boolean } = {}) {
  const store = new KvsLikeStore();
  const queue: { e: QueueEvent; delay: number }[] = [];
  const mock = new PlanMockLlm();
  const jira = new JiraSite();
  const uploads = new Map<string, Uint8Array>();
  const st = { offset: 0, before: null as null | ((r: ChatRequest) => void | Promise<void>), logs: [] as string[], paid: 0 };
  const now = () => Date.now() + st.offset;
  const cost = o.cost ?? 100;
  const deps: ApiDeps = {
    store, now, jira: () => jira, model: 'openai/gpt-oss-120b', configured: o.configured ?? true, development: o.development ?? false,
    hash: (s) => crypto.createHash('sha256').update(s).digest('hex'),
    limits: { rpm: 1000, rpd: 5000, tpm: 8000, tpd: 5_000_000, reserveRequests: 0 },
    push: async (e, delay) => { queue.push({ e, delay }); },
    log: (l, e, f) => { st.logs.push(JSON.stringify({ l, e, f })); },
    files: { read: async (k) => uploads.get(k) ?? null },
    verify: async () => ({ ok: true, message: 'ok' }),
    llm: (gate): LlmProvider => ({
      provider: 'mock', model: 'mock',
      chat: (r) => gate.run(cost, async () => { await st.before?.(r); st.paid++; return { value: await mock.chat(r), usedTokens: cost }; }, r.signal) as ReturnType<LlmProvider['chat']>,
    }),
  };
  const call = async (method: 'GET' | 'POST', path: string, body?: unknown, user = ann) => handleApi(deps, user, { method, path, body });
  const ok = async (method: 'GET' | 'POST', path: string, body?: unknown, user = ann) => { const r = await call(method, path, body, user); if (r.status >= 400) throw new Error(`${path}: ${JSON.stringify(r.body)}`); return r.body as any; };
  /** Delivers queue events like Forge does, each after its delay. */
  const drain = async (max = 500) => { let runs = 0; while (queue.length && runs < max) { const x = queue.shift()!; st.offset += x.delay * 1000; await runQueued(deps, x.e); runs++; } return runs; };
  return { store, queue, deps, call, ok, drain, st, mock, jira, uploads };
}
type World = ReturnType<typeof world>;
const create = (w: World, over: object = {}) => w.ok('POST', '/api/projects', { text: PRD, fileName: 'orderly.md', format: 'md', ...over });
async function designed(w: World) { const p = await create(w); await w.drain(); return p.projectId as string; }

describe('hosted projects', () => {
  it('returns the job at once, generates in the background and persists the design', async () => {
    const w = world();
    const r = await w.call('POST', '/api/projects', { text: PRD, fileName: 'orderly.md', format: 'md' });
    expect(r.status).toBe(201);
    const { projectId, jobId } = r.body as any;
    expect(w.st.paid).toBe(0);
    expect((await w.ok('GET', `/api/jobs/${jobId}`)).status).toBe('queued');
    await w.drain();
    const job = await w.ok('GET', `/api/jobs/${jobId}`);
    expect(job.status).toBe('succeeded');
    expect(job.checkpoint).toBeUndefined();
    const view = await w.ok('GET', `/api/projects/${projectId}`);
    expect(view.project.currentVersion).toBe(1);
    expect(view.version ?? view.current ?? view).toBeTruthy();
    expect((await w.ok('GET', `/api/projects/${projectId}/versions/1`)).state.sections.length).toBe(36);
    expect((await w.ok('GET', '/api/projects'))[0]).toMatchObject({ id: projectId, currentVersion: 1 });
    expect(await getPacked(w.store, `src:${projectId}`)).toBe(PRD);
  });

  it('keeps projects private to the person who created them', async () => {
    const w = world();
    const { projectId, jobId } = await create(w);
    await w.drain();
    expect(await w.ok('GET', '/api/projects', undefined, bob)).toEqual([]);
    const paths: ['GET' | 'POST', string][] = [['GET', ''], ['GET', '/versions/1'], ['GET', '/plan'], ['GET', '/export.md'], ['POST', '/chat'], ['POST', '/approve'], ['GET', '/publish'], ['GET', '/publish/projects'], ['POST', '/publish/preflight'], ['POST', '/publish/start']];
    for (const [m, p] of paths) expect((await w.call(m, `/api/projects/${projectId}${p}`, { text: 'x', version: 1 }, bob)).status, p).toBe(404);
    expect((await w.call('GET', `/api/jobs/${jobId}`, undefined, bob)).status).toBe(404);
    expect((await w.call('POST', `/api/jobs/${jobId}/cancel`, undefined, bob)).status).toBe(404);
    expect((await w.call('GET', '/api/projects', undefined, { accountId: '' })).status).toBe(401);
  });

  it('keeps an uploaded original only under the uploader’s own storage prefix', async () => {
    const w = world();
    const mine = `u/${w.deps.hash('ann').slice(0, 20)}/f1`;
    const core = async (r: any) => (await getPacked<any>(w.store, K.core(r.projectId)))!.prdFile;
    expect(await core(await create(w, { format: 'pdf', fileName: 'a.pdf', fileKey: mine, fileSize: 9 }))).toMatchObject({ key: mine, mime: 'application/pdf' });
    expect(await core(await create(w, { format: 'pdf', fileName: 'a.pdf', fileKey: `u/${w.deps.hash('bob').slice(0, 20)}/f1` }))).toBeUndefined();
  });

  it('design changes and approvals create versions; older versions stay as they were', async () => {
    const w = world();
    const id = await designed(w);
    const v1 = JSON.stringify(await w.ok('GET', `/api/projects/${id}/versions/1`));
    await w.ok('POST', `/api/projects/${id}/approve`, { version: 1 });
    await w.ok('POST', `/api/projects/${id}/chat`, { text: 'Change the message broker to RabbitMQ', baseVersion: 1 });
    await w.drain();
    const view = await w.ok('GET', `/api/projects/${id}`);
    expect(view.messages.filter((m: any) => m.role === 'assistant').length).toBeGreaterThan(0);
    expect(view.job).toBeFalsy();
    expect(view.approvals.map((a: any) => a.version)).toEqual([1]);
    expect(JSON.stringify(await w.ok('GET', `/api/projects/${id}/versions/1`))).toBe(v1);
  });

  it('generates, stores and approves an engineering plan that satisfies the unchanged plan schema', async () => {
    const w = world();
    const id = await designed(w);
    await w.ok('POST', `/api/projects/${id}/approve`, { version: 1 });
    await w.ok('POST', `/api/projects/${id}/plan/generate`, {});
    await w.drain();
    const pv = await w.ok('GET', `/api/projects/${id}/plan`);
    expect(pv.plan.planVersion).toBe(1);
    PlanDocSchema.parse(pv.plan);
    const x = await w.ok('GET', `/api/projects/${id}/plan/export.json`);
    expect(JSON.parse(x.text ?? JSON.stringify(x))).toBeTruthy();
    await w.ok('POST', `/api/projects/${id}/plan/chat`, { text: 'What is EPIC-001 about?', basePlanVersion: 1 });
    await w.drain();
    expect((await w.ok('GET', `/api/projects/${id}/plan`)).messages.length).toBeGreaterThan(1);
  });

  it('refuses oversized text and reports a missing credential instead of pretending', async () => {
    const w = world();
    expect((await w.call('POST', '/api/projects', { text: 'x'.repeat(400_001), format: 'txt' })).status).toBe(413);
    const n = world({ configured: false });
    expect((await n.ok('GET', '/api/health')).ai).toMatchObject({ available: false, state: 'not-configured' });
    expect((await n.call('POST', '/api/projects', { text: PRD, format: 'md' })).status).toBeGreaterThanOrEqual(400);
  });
});

describe('background jobs', () => {
  it('ends the run instead of sleeping when the rate limit is reached, and never pays twice for a completed call', async () => {
    const free = world();
    await designed(free);
    const w = world({ cost: 5000 });
    const { jobId, projectId } = await create(w);
    const runs = await w.drain();
    expect(runs).toBeGreaterThan(3);
    expect((await w.ok('GET', `/api/jobs/${jobId}`)).status).toBe('succeeded');
    expect(w.st.paid).toBe(free.st.paid);
    expect((await w.ok('GET', `/api/projects/${projectId}`)).project.currentVersion).toBe(1);
    // The reply shows what the whole job used, not only its last run.
    const used = (await w.ok('GET', `/api/jobs/${jobId}`)).usage;
    const reply = (await w.ok('GET', `/api/projects/${projectId}`)).messages.at(-1);
    expect(reply.meta).toMatchObject({ requests: used.requests, tokens: used.tokens });
    expect(used.requests).toBe(w.st.paid);
    // Temporary replies are removed when the job is finished.
    expect([...w.store.data.keys()].filter((k) => k.startsWith('memo:'))).toEqual([]);
  });

  it('reports the real waiting time while a job waits', async () => {
    const w = world({ cost: 5000 });
    const { jobId } = await create(w);
    await runQueued(w.deps, w.queue.shift()!.e);
    const j = await w.ok('GET', `/api/jobs/${jobId}`);
    expect(j.status).toBe('running');
    expect(j.waiting).toMatchObject({ reason: 'tokens-per-minute' });
    expect(j.waiting.seconds).toBeGreaterThan(3);
  });

  it('ignores duplicate and outdated events', async () => {
    const w = world();
    const { projectId } = await create(w);
    const e = w.queue[0].e;
    await w.drain();
    const paid = w.st.paid;
    expect(await runQueued(w.deps, e)).toBe('ignored');
    expect(await runQueued(w.deps, { jobId: 'nope', seq: 1 })).toBe('ignored');
    expect(w.st.paid).toBe(paid);
    expect((await w.ok('GET', `/api/projects/${projectId}`)).versions).toHaveLength(1);
  });

  it('two deliveries at the same time run the job once', async () => {
    const w = world();
    const { projectId } = await create(w);
    const e = w.queue.shift()!.e;
    const r = await Promise.all([runQueued(w.deps, e), runQueued(w.deps, e)]);
    expect(r.sort()).toEqual(['finished', 'ignored']);
    expect((await w.ok('GET', `/api/projects/${projectId}`)).versions).toHaveLength(1);
  });

  it('a worker that dies is replaced by the status poll and continues with stored replies', async () => {
    const free = world();
    await designed(free);
    const w = world();
    const { jobId, projectId } = await create(w);
    // The process stops for good during the fourth model call.
    let n = 0;
    w.st.before = () => (++n === 4 ? new Promise<void>(() => undefined) : undefined);
    const dead = runQueued(w.deps, w.queue.shift()!.e);
    await Promise.race([dead, new Promise((r) => setTimeout(r, 400))]);
    w.st.before = null;
    expect((await w.ok('GET', `/api/jobs/${jobId}`)).status).toBe('running');
    expect(w.queue).toHaveLength(0);
    w.st.offset += STALE_MS + 60_000;
    await w.ok('GET', `/api/jobs/${jobId}`);
    await w.ok('GET', `/api/jobs/${jobId}`);
    expect(w.queue).toHaveLength(1);
    await w.drain();
    expect((await w.ok('GET', `/api/jobs/${jobId}`)).status).toBe('succeeded');
    expect((await w.ok('GET', `/api/projects/${projectId}`)).versions).toHaveLength(1);
    expect(w.st.paid).toBe(free.st.paid);
  });

  it('stops on request, also while waiting, and can be resumed', async () => {
    const w = world({ cost: 5000 });
    const { jobId, projectId } = await create(w);
    await runQueued(w.deps, w.queue.shift()!.e);
    await w.ok('POST', `/api/jobs/${jobId}/cancel`);
    await w.drain();
    expect((await w.ok('GET', `/api/jobs/${jobId}`)).status).toBe('cancelled');
    const r = await w.ok('POST', `/api/projects/${projectId}/resume`);
    await w.drain();
    expect((await w.ok('GET', `/api/jobs/${r.jobId}`)).status).toBe('succeeded');
  });

  it('a provider failure ends in an honest failed job; the project is not damaged', async () => {
    const w = world();
    w.st.before = () => { throw new LlmError('auth', 'The key was rejected.'); };
    const { jobId, projectId } = await create(w);
    await w.drain();
    const j = await w.ok('GET', `/api/jobs/${jobId}`);
    expect(['failed', 'interrupted']).toContain(j.status);
    expect((await w.ok('GET', `/api/projects/${projectId}`)).project.currentVersion).toBe(0);
  });

  it('refuses new AI work when the installation’s daily allowance is used up', async () => {
    const w = world();
    w.deps.limits.rpd = 2;
    const { jobId } = await create(w);
    await w.drain();
    expect(w.st.paid).toBe(2);
    const j = await w.ok('GET', `/api/jobs/${jobId}`);
    expect(j.status).not.toBe('succeeded');
    expect(j.error.message).toMatch(/allowance|limit/i);
  });

  it('does not log document text or model output', async () => {
    const w = world();
    await designed(w);
    expect(w.st.logs.join('\n')).not.toMatch(/Orderly|inventory|acceptance/i);
  });
});

describe('packed records', () => {
  it('splits large values below the storage limit and removes replaced parts', async () => {
    const s = new KvsLikeStore();
    const big = { t: Array.from({ length: 30_000 }, () => crypto.randomUUID()).join('') };
    await putPacked(s, 'x:1', big);
    expect(s.data.size).toBeGreaterThan(2);
    expect(await getPacked(s, 'x:1')).toEqual(big);
    await putPacked(s, 'x:1', { t: 'small' });
    expect(s.data.size).toBe(1);
  });
});

describe('publishing through the API', () => {
  async function ready(w: World, sample = 'integration-test') {
    const { projectId } = await w.ok('POST', `/api/samples/${sample}`);
    return projectId as string;
  }
  const approve = (w: World, id: string, ack = false) => w.ok('POST', `/api/projects/${id}/plan/approve`, { version: 1, acknowledgeGaps: ack });
  const finish = async (w: World, id: string, pub: any) => { let p = pub; for (let i = 0; i < 100 && p.status === 'running'; i++) p = await w.ok('POST', `/api/projects/${id}/publish/${p.id}/step`); return p; };

  it('loads the example as a new, labelled project; loading twice never overwrites', async () => {
    const w = world();
    const a = await ready(w, 'orderly');
    const b = await ready(w, 'orderly');
    expect(a).not.toBe(b);
    const v = await w.ok('GET', `/api/projects/${a}`);
    expect(v.sample.label).toMatch(/Previously generated/);
    expect(v.approvals).toHaveLength(1);
    const pv = await w.ok('GET', `/api/projects/${a}/plan`);
    expect(pv.status).toBe('draft');
    expect(pv.coverage.open.length).toBeGreaterThan(0);
    expect(w.st.paid).toBe(0);
    expect((await w.call('POST', '/api/samples/integration-test')).status).toBe(404);
  });

  it('publishes only an approved plan, exactly once, also when Publish is clicked repeatedly', async () => {
    const w = world({ development: true });
    const id = await ready(w);
    expect((await w.call('POST', `/api/projects/${id}/publish/preflight`, { projectKey: 'DEMO' })).status).toBe(409);
    await approve(w, id, true);
    const pf = await w.ok('POST', `/api/projects/${id}/publish/preflight`, { projectKey: 'DEMO' });
    expect(pf).toMatchObject({ total: 7, blockers: [], links: 1, existing: null });
    expect(w.jira.issues).toHaveLength(0);
    const key = `u/${w.deps.hash('ann').slice(0, 20)}/pdf`;
    w.uploads.set(key, new Uint8Array([1, 2, 3]));
    const start = () => w.ok('POST', `/api/projects/${id}/publish/start`, { projectKey: 'DEMO', planVersion: 1, designPdf: { key, size: 3 } });
    const r = await Promise.all([start(), start(), start()]);
    expect(new Set(r.map((x) => x.id)).size).toBe(1);
    // Two tabs work at the same time.
    const [p] = await Promise.all([finish(w, id, r[0]), finish(w, id, r[1])]);
    expect(p.status).toBe('complete');
    expect(w.jira.issues).toHaveLength(7);
    expect(w.jira.issues[0].attachments.map((a) => a.filename)).toEqual(['traceforge-integration-test-prd.md', expect.stringMatching(/system-design-v1-approved\.pdf$/)]);
    const again = await start();
    expect(again).toMatchObject({ repeated: true, status: 'complete' });
    await finish(w, id, again);
    expect(w.jira.issues).toHaveLength(7);
    expect(w.jira.links).toHaveLength(1);
    expect((await w.ok('POST', `/api/projects/${id}/publish/preflight`, { projectKey: 'DEMO' })).existing).toMatchObject({ created: 7, total: 7 });
    // The mapping is stored and the canonical plan is unchanged by publishing.
    const saved = await w.ok('GET', `/api/projects/${id}/publish/${r[0].id}`);
    expect(saved.items.find((i: any) => i.ref === 'EPIC-001').key).toMatch(/^DEMO-\d+$/);
    expect((await w.ok('GET', `/api/projects/${id}/plan`)).plan.planVersion).toBe(1);
    expect(JSON.stringify(saved)).not.toContain('customfield');
  });

  it('a plan with acknowledged gaps can be published with a visible warning; the PDF can follow later', async () => {
    const w = world();
    const id = await ready(w, 'orderly');
    await approve(w, id, true);
    const pf = await w.ok('POST', `/api/projects/${id}/publish/preflight`, { projectKey: 'DEMO' });
    expect(pf.warnings.join(' ')).toMatch(/gap/);
    const p = await finish(w, id, await w.ok('POST', `/api/projects/${id}/publish/start`, { projectKey: 'DEMO', planVersion: 1 }));
    expect(p.status).toBe('partial');
    expect(p.created).toBe(pf.total);
    const key = `u/${w.deps.hash('ann').slice(0, 20)}/later`;
    w.uploads.set(key, new Uint8Array([1]));
    const q = await finish(w, id, await w.ok('POST', `/api/projects/${id}/publish/${p.id}/resume`, { designPdf: { key, size: 1 } }));
    expect(q.status).toBe('complete');
    expect(w.jira.issues).toHaveLength(pf.total);
  });

  it('refuses to start when the preflight finds a blocker', async () => {
    const w = world({ development: true });
    const id = await ready(w);
    await approve(w, id, true);
    w.jira.o.types = STANDARD.map((t) => (t.name === 'Task' ? { ...t, required: ['Team code'] } : t));
    const r = await w.call('POST', `/api/projects/${id}/publish/start`, { projectKey: 'DEMO', planVersion: 1 });
    expect(r.status).toBe(409);
    expect((r.body as any).error).toMatch(/Team code/);
    expect(w.jira.issues).toHaveLength(0);
  });

  it('another person cannot use someone else’s uploaded file', async () => {
    const w = world({ development: true });
    const id = await ready(w);
    await approve(w, id, true);
    const p = await w.ok('POST', `/api/projects/${id}/publish/start`, { projectKey: 'DEMO', planVersion: 1, designPdf: { key: `u/${w.deps.hash('bob').slice(0, 20)}/x`, size: 1 } });
    expect(p.files.find((f: any) => f.id === 'design').available).toBe(false);
  });
});

it('job rows never hold the account of another user after a worker run', async () => {
  const w = world();
  const { jobId } = await create(w);
  await w.drain();
  expect((await getPacked<JobRow>(w.store, K.job(jobId)))!.owner).toBe('ann');
});
