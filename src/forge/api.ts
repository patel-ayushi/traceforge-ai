import { diffVersions } from '../agent/change';
import type { RequestGate } from '../agent/groq';
import { Harness, HarnessError } from '../agent/harness';
import type { LlmProvider } from '../agent/llm';
import { documentMarkdown } from '../agent/markdown';
import { PlanService } from '../agent/plan/service';
import type { Job } from '../agent/repo';
import type { LimitConfig } from '../agent/scheduler';
import type { JiraApi } from '../app/jira';
import type { PrdFormat } from '../core/types';
import { discover, PublishError, searchProjects } from '../publish/discovery';
import { preflight, type MappingChoices } from '../publish/mapping';
import { identityOf, newPublication, publicationView, publishStep, resumePublication, type Publication, type PubFile } from '../publish/publisher';
import { DeferringGate, LIMITS_KEY, loadLimits, type LimitState } from './gate';
import { createProjectRecords, HostedRepo, K, NeedsRecord, withLock, type FileRef, type JobRow, type ProjectCore, type ProjectSummary } from './hostedRepo';
import { getPacked, putPacked } from './packed';
import { loadSample, SAMPLE_INFO } from './samples';
import { newRow, recoverJob, type Deps } from './worker';

/**
 * Hosted API: the same paths and answers as the local server (server/main.ts), called through a Forge resolver, plus
 * Jira publishing. AI work is only accepted here; it runs in the queue worker. Every project access checks the owner.
 */

export interface ApiDeps extends Deps {
  jira: () => JiraApi;
  /** Uploaded binary documents (Forge Object Store). */
  files: { read: (key: string) => Promise<Uint8Array | null> };
  model: string;
  configured: boolean;
  development: boolean;
  verify: () => Promise<{ ok: boolean; code?: string; message: string }>;
}
export interface ApiUser {
  accountId: string;
}
export interface ApiRequest {
  method: 'GET' | 'POST';
  path: string;
  body?: any;
}
export interface ApiResponse {
  status: number;
  body: unknown;
}

const MAX_TEXT = 400_000;
const FORMATS: PrdFormat[] = ['md', 'txt', 'pdf', 'docx', 'sample'];
const MIME: Record<string, string> = { md: 'text/markdown', txt: 'text/plain', sample: 'text/markdown', pdf: 'application/pdf', docx: 'application/vnd.openxmlformats-officedocument.wordprocessingml.document' };
const notFound = () => new HarnessError('Not found.', 404, 'not-found');
const fileOwner = (deps: ApiDeps, u: ApiUser) => `u/${deps.hash(u.accountId).slice(0, 20)}/`;
export const uploadKey = (hash: (s: string) => string, accountId: string) => `u/${hash(accountId).slice(0, 20)}/${globalThis.crypto.randomUUID()}`;

export async function handleApi(deps: ApiDeps, user: ApiUser, rq: ApiRequest): Promise<ApiResponse> {
  try {
    if (!user.accountId) throw new HarnessError('You are not signed in.', 401, 'unauthenticated');
    return await route(deps, user, rq);
  } catch (e) {
    if (e instanceof HarnessError || e instanceof PublishError) return { status: e.status, body: { error: e.message, code: e.code } };
    deps.log('error', 'api.error', { path: String(rq?.path ?? '').split('?')[0].slice(0, 120), error: String((e as Error)?.message ?? e).slice(0, 200) });
    return { status: 500, body: { error: 'Something went wrong on the server. Your saved work is unchanged.', code: 'internal' } };
  }
}

/** Stands in for the provider while a request is only being accepted; the worker makes the real calls. */
const accepting = (model: string): LlmProvider => ({ provider: 'GroqCloud', model, chat: async () => { throw new Error('Model calls run in the background worker.'); } });

const BAD_AI = new Set<LimitState['status']['state']>(['auth-failed', 'model-unavailable']);
const aiAvailable = (deps: ApiDeps, l: LimitState) => deps.configured && !BAD_AI.has(l.status.state);

/**
 * Runs engine code against one project. The engine is synchronous; when it needs an older version that is not in
 * memory, that version is loaded and the call is repeated on a fresh copy, so nothing is applied twice.
 */
async function withProject<T>(deps: ApiDeps, user: ApiUser, pid: string, o: { write?: boolean; checkpoints?: boolean }, fn: (x: { harness: Harness; plans: PlanService; repo: HostedRepo }) => T): Promise<T> {
  const run = async () => {
    const needs: NeedsRecord['need'][] = [];
    const limits = await loadLimits(deps.store, deps.limits);
    const llm = aiAvailable(deps, limits) ? accepting(deps.model) : null;
    for (let i = 0; i < 6; i++) {
      const repo = await HostedRepo.load(deps.store, pid, user.accountId, { checkpoints: o.checkpoints });
      await repo.preload(deps.store);
      for (const n of needs) await repo.fetch(deps.store, n);
      const queued: Job[] = [];
      const opts = { hash: deps.hash, enqueue: (j: Job) => void queued.push(j) };
      let out: T;
      try {
        out = fn({ harness: new Harness(repo, () => llm, opts), plans: new PlanService(repo, () => llm, opts), repo });
      } catch (e) {
        if (e instanceof NeedsRecord) { needs.push(e.need); continue; }
        throw e;
      }
      if (o.write) {
        for (const j of queued) {
          await putPacked(deps.store, K.jobcp(j.id), j.checkpoint ?? {});
          await putPacked(deps.store, K.job(j.id), newRow(user.accountId, j, Date.now()));
        }
        await repo.flush(deps.store);
        for (const j of queued) await deps.push({ jobId: j.id, seq: 1 }, 0);
      }
      return out;
    }
    throw new Error('Too many missing records.');
  };
  return o.write ? withLock(deps.store, pid, run) : run();
}

async function route(deps: ApiDeps, user: ApiUser, rq: ApiRequest): Promise<ApiResponse> {
  const m = rq.method === 'POST' ? 'POST' : 'GET';
  const url = new URL(String(rq.path ?? '/'), 'https://app.invalid');
  const [a, id, b, c, d, e] = url.pathname.replace(/^\/api\/?/, '').split('/').filter(Boolean).map(decodeURIComponent);
  const body = rq.body && typeof rq.body === 'object' ? rq.body : {};
  const ok = (x: unknown, status = 200): ApiResponse => ({ status, body: x });

  if (a === 'health' && m === 'GET') return ok(await health(deps));
  if (a === 'ai' && id === 'verify' && m === 'POST') {
    const r = await deps.verify();
    const s = await loadLimits(deps.store, deps.limits);
    const t = new Date().toISOString();
    const state = r.ok ? 'connected' : r.code === 'auth' ? 'auth-failed' : r.code === 'model-unavailable' ? 'model-unavailable' : 'unreachable';
    // A key check proves nothing about the daily allowance, so it does not clear that state.
    if (!(r.ok && s.status.state === 'quota-exhausted')) s.status = { state, message: r.message, checkedAt: t, lastSuccessAt: r.ok ? t : s.status.lastSuccessAt };
    await deps.store.set(LIMITS_KEY, s);
    return ok(await health(deps));
  }
  if (a === 'ai' && id === 'selftest' && m === 'POST' && deps.development) return ok(await selfTest(deps));

  if (a === 'samples' && id && m === 'POST') {
    const info = SAMPLE_INFO.find((s) => s.id === id && (!s.developmentOnly || deps.development));
    if (!info) throw notFound();
    const pid = await loadSample(deps.store, user.accountId, info);
    return ok({ projectId: pid }, 201);
  }

  if (a === 'projects' && !id && m === 'GET') {
    const rows = await deps.store.list<ProjectSummary>(`sum:${user.accountId}:`, 200);
    return ok(rows.map((r) => r.value).sort((x, y) => y.updatedAt.localeCompare(x.updatedAt)));
  }
  if (a === 'projects' && !id && m === 'POST') return ok(await createProject(deps, user, body), 201);

  if (a === 'projects' && id) {
    const read = <T>(fn: Parameters<typeof withProject<T>>[4]) => withProject(deps, user, id, {}, fn);
    const write = <T>(fn: Parameters<typeof withProject<T>>[4], checkpoints = false) => withProject(deps, user, id, { write: true, checkpoints }, fn);
    if (!b && m === 'GET') {
      const v = url.searchParams.get('version');
      return ok(await read(({ harness, repo }) => ({ ...harness.view(id, v ? Number(v) : undefined), sample: repo.core.sample })));
    }
    if (b === 'versions' && c && m === 'GET') return ok(await read(({ harness }) => harness.getVersion(id, Number(c))));
    if (b === 'compare' && m === 'GET')
      return ok(await read(({ harness }) => {
        const va = harness.getVersion(id, Number(url.searchParams.get('a')));
        const vb = harness.getVersion(id, Number(url.searchParams.get('b')));
        return { a: va.version, b: vb.version, summaryA: va.summary, summaryB: vb.summary, platform: { from: va.state.architecture.platform.provider, to: vb.state.architecture.platform.provider }, style: { from: va.state.architecture.style, to: vb.state.architecture.style }, ...diffVersions(va.state, vb.state) };
      }));
    if (b === 'chat' && m === 'POST') {
      const r = await write(({ harness }) => harness.chat(id, String(body.text ?? ''), body.context ?? {}, body.baseVersion ? Number(body.baseVersion) : undefined, { clientId: body.clientId ? String(body.clientId) : undefined, apply: body.apply ? String(body.apply) : undefined }));
      return ok({ jobId: r.job.id, messageId: r.message.id, duplicate: !!r.duplicate }, 202);
    }
    if (b === 'messages' && c && d === 'retry' && m === 'POST') {
      const r = await write(({ harness }) => harness.retry(id, c));
      return ok({ jobId: r.job.id, messageId: r.message.id }, 202);
    }
    if (b === 'undo' && m === 'POST') return ok({ version: (await write(({ harness }) => harness.undo(id))).version });
    if (b === 'restore' && m === 'POST') return ok({ version: (await write(({ harness }) => harness.restore(id, Number(body.version)))).version });
    if (b === 'approve' && m === 'POST') return ok(await write(({ harness }) => harness.approve(id, Number(body.version))));
    if (b === 'resume' && m === 'POST') return ok({ jobId: (await write(({ harness }) => harness.resumeGeneration(id), true)).id }, 202);
    if (b === 'export.md' && m === 'GET')
      return ok(await read(({ harness }) => {
        const view = harness.view(id);
        const v = harness.getVersion(id, Number(url.searchParams.get('version') ?? view.project.currentVersion));
        const approval = view.approvals.find((x) => x.version === v.version) ?? null;
        return { fileName: `${documentName(v.state.analysis.productName || view.project.title, v.version, !!approval)}.md`, text: documentMarkdown(v, approval) };
      }));
    if (b === 'plan') {
      if (!c && m === 'GET') return ok(await read(({ plans }) => plans.view(id)));
      if (c === 'versions' && d && m === 'GET') return ok(await read(({ plans }) => plans.getPlan(id, Number(d))));
      if (c === 'generate' && m === 'POST') return ok({ jobId: (await write(({ plans }) => plans.generate(id, { regenerate: !!body.regenerate }), true)).id }, 202);
      if (c === 'resume' && m === 'POST') return ok({ jobId: (await write(({ plans }) => plans.resume(id), true)).id }, 202);
      if (c === 'repair' && m === 'POST') return ok({ jobId: (await write(({ plans }) => plans.repair(id), true)).id }, 202);
      if (c === 'chat' && m === 'POST') {
        const r = await write(({ plans }) => plans.chat(id, String(body.text ?? ''), { clientId: body.clientId ? String(body.clientId) : undefined, basePlanVersion: body.basePlanVersion ? Number(body.basePlanVersion) : undefined }));
        return ok({ jobId: r.job.id, messageId: r.message.id, duplicate: !!r.duplicate }, 202);
      }
      if (c === 'messages' && d && e === 'retry' && m === 'POST') {
        const r = await write(({ plans }) => plans.retry(id, d));
        return ok({ jobId: r.job.id, messageId: r.message.id }, 202);
      }
      if (c === 'approve' && m === 'POST') return ok(await write(({ plans }) => plans.approve(id, Number(body.version), { acknowledgeGaps: body.acknowledgeGaps === true })));
      if (c === 'export.json' && m === 'GET') {
        const v = url.searchParams.get('version');
        return ok(await read(({ plans }) => plans.exportJson(id, v ? Number(v) : undefined)));
      }
    }
    if (b === 'publish') return publishApi(deps, user, id, m, [c, d], url, body);
  }

  if (a === 'jobs' && id && m === 'GET' && !b) {
    const row = await jobRow(deps, user, id);
    const r = await recoverJob(deps, row);
    const active = r.job.status === 'running' || r.job.status === 'queued';
    const left = r.run.resumeAt ? Math.ceil((r.run.resumeAt - Date.now()) / 1000) : 0;
    return ok({ ...r.job, checkpoint: undefined, waiting: active && left > 0 && r.run.waiting !== 'continuing' ? { reason: r.run.waiting, seconds: left } : null });
  }
  if (a === 'jobs' && id && b === 'cancel' && m === 'POST') {
    const row = await jobRow(deps, user, id);
    if (row.job.status !== 'running' && row.job.status !== 'queued') return ok({ cancelled: false });
    await putPacked(deps.store, K.job(id), { ...row, run: { ...row.run, cancel: true } });
    // Wake a waiting job now; the later, scheduled event is then outdated and ignored.
    await deps.push({ jobId: id, seq: row.run.seq }, 0);
    return ok({ cancelled: true });
  }
  throw notFound();
}

async function jobRow(deps: ApiDeps, user: ApiUser, id: string): Promise<JobRow> {
  const row = await getPacked<JobRow>(deps.store, K.job(id));
  if (!row || row.owner !== user.accountId) throw new HarnessError('Job not found.', 404, 'not-found');
  return row;
}

export const documentName = (product: string, version: number, approved: boolean) => `${product.replace(/[^A-Za-z0-9]+/g, '-').replace(/^-|-$/g, '').slice(0, 60)}-system-design-v${version}${approved ? '-approved' : '-draft'}`;

async function createProject(deps: ApiDeps, user: ApiUser, body: any) {
  const text = String(body.text ?? '');
  if (text.length > MAX_TEXT) throw new HarnessError(`The document contains ${Math.round(text.length / 1000)}K characters of text; the limit is ${MAX_TEXT / 1000}K. Please split it.`, 413, 'too-large');
  const format: PrdFormat = FORMATS.includes(body.format) ? body.format : 'txt';
  const limits = await loadLimits(deps.store, deps.limits);
  const llm = aiAvailable(deps, limits) ? accepting(deps.model) : null;
  const { MemoryRepo } = await import('../agent/repo');
  const repo = new MemoryRepo();
  const queued: Job[] = [];
  const harness = new Harness(repo, () => llm, { hash: deps.hash, enqueue: (j) => void queued.push(j) });
  const { project, job } = harness.createProject({ text, fileName: String(body.fileName ?? 'prd.md').slice(0, 200), format, title: body.title ? String(body.title).slice(0, 200) : undefined, sampleId: body.sampleId ? String(body.sampleId).slice(0, 40) : undefined });
  const name = (String(body.fileName ?? 'prd.md').split(/[\\/]/).pop() || 'prd.md').slice(0, 200);
  let prdFile: FileRef | undefined;
  if (format === 'md' || format === 'txt' || format === 'sample') {
    // For text documents the extracted text is the original file.
    await putPacked(deps.store, `src:${project.id}`, text);
    prdFile = { key: `kv:${project.id}`, name, mime: MIME[format], size: Buffer.byteLength(text) };
  } else if (typeof body.fileKey === 'string' && body.fileKey.startsWith(fileOwner(deps, user))) prdFile = { key: body.fileKey, name, mime: MIME[format], size: Number(body.fileSize) || 0 };
  for (const j of queued) await putPacked(deps.store, K.job(j.id), newRow(user.accountId, j, Date.now()));
  await createProjectRecords(deps.store, { project, owner: user.accountId, prdFile, jobs: [{ id: job.id, kind: job.kind }] });
  for (const j of queued) await deps.push({ jobId: j.id, seq: 1 }, 0);
  deps.log('info', 'project.created', { projectId: project.id, chars: project.prd.charCount, format, original: !!prdFile });
  return { projectId: project.id, jobId: job.id };
}

async function health(deps: ApiDeps) {
  const s = await loadLimits(deps.store, deps.limits);
  const st = deps.configured ? s.status : { ...s.status, state: 'not-configured' as const, message: 'No AI provider key is configured for this app environment.' };
  const model = deps.model.replace(/^openai\//, '').toUpperCase();
  const label: Record<string, [string, string]> = {
    unchecked: ['info', `AI Ready · GroqCloud · ${model}`],
    connected: ['ok', `AI Connected · GroqCloud · ${model}`],
    'auth-failed': ['bad', 'AI Unavailable · Authentication failed'],
    'model-unavailable': ['bad', 'AI Unavailable · Model not available'],
    unreachable: ['bad', 'AI Offline · Cannot reach GroqCloud'],
    'not-configured': ['bad', 'AI Unavailable · Not configured'],
    'quota-exhausted': ['warn', 'AI Paused · Daily limit reached'],
  };
  const waiting = s.blockedUntil > Date.now();
  const [tone, text] = waiting && st.state === 'connected' ? ['warn', 'AI Waiting · Rate limit reached'] : label[st.state];
  return {
    server: 'ok',
    ai: { provider: 'GroqCloud', model: deps.model, ...st, tone, label: text, available: aiAvailable(deps, s), scheduler: { phase: waiting ? 'waiting' : 'idle', queued: 0, daily: s.daily, limits: deps.limits, providerRemaining: s.remaining } },
    pdf: { available: true },
    interruptedJobsAtStartup: 0,
    hosted: { development: deps.development, samples: SAMPLE_INFO.filter((x) => !x.developmentOnly || deps.development).map(({ id, title, description }) => ({ id, title, description })) },
  };
}

/** Development environment only: one tiny synthetic request that proves the deployed backend can reach Groq. */
async function selfTest(deps: ApiDeps) {
  const limits: LimitConfig = deps.limits;
  const state = await loadLimits(deps.store, limits);
  const gate: RequestGate = new DeferringGate({ store: deps.store, cfg: limits, state, deadline: Date.now() + 15_000, mayDefer: false, isCancelled: async () => false, onDefer: () => undefined });
  const llm = deps.llm(gate, state);
  if (!llm) return { ok: false, message: 'Not configured.' };
  try {
    const r = await llm.chat({ role: 'studio-agent', purpose: 'connectivity-test', messages: [{ role: 'user', content: 'Reply with exactly: TraceForge connection OK' }], maxCompletionTokens: 120, reasoningEffort: 'low', temperature: 0 });
    return { ok: true, reply: r.content.slice(0, 120), model: r.model, latencyMs: r.latencyMs, usage: r.usage };
  } catch (e) {
    return { ok: false, message: String((e as Error).message).slice(0, 200) };
  }
}

// ───────────────────────── Jira publishing ─────────────────────────

interface PubInfo {
  id: string;
  identity: string;
  planVersion: number;
  jiraKey: string;
  jiraName: string;
  startedAt: string;
  status: Publication['status'];
  created: number;
  total: number;
}
const pubKey = (pid: string, id: string) => `pub:${pid}:${id}`;
const pubsKey = (pid: string) => `pubs:${pid}`;

async function savePub(deps: ApiDeps, p: Publication) {
  await putPacked(deps.store, pubKey(p.projectId, p.id), p);
}
async function saveInfo(deps: ApiDeps, p: Publication) {
  const list = (await deps.store.get<PubInfo[]>(pubsKey(p.projectId))) ?? [];
  const info: PubInfo = { id: p.id, identity: p.identity, planVersion: p.planVersion, jiraKey: p.jira.key, jiraName: p.jira.name, startedAt: p.startedAt, status: p.status, created: p.items.filter((i) => i.status === 'created').length, total: p.items.length };
  await deps.store.set(pubsKey(p.projectId), [...list.filter((x) => x.id !== p.id), info]);
}

/** The approved plan that would be published, with the approved design it was generated from. */
async function publishable(deps: ApiDeps, user: ApiUser, pid: string) {
  return withProject(deps, user, pid, {}, ({ plans, repo }) => {
    const approvals = repo.planApprovals(pid);
    if (!approvals.length) throw new HarnessError('Approve the engineering plan before publishing it to Jira.', 409, 'not-approved');
    const version = Math.max(...approvals.map((a) => a.version));
    const doc = plans.getPlan(pid, version).doc;
    const design = repo.approvals(pid).find((a) => a.version === doc.source.designVersion);
    if (!design) throw new HarnessError('The system design behind this plan is not approved.', 409, 'not-approved');
    const latest = repo.listPlans(pid).at(-1)!.version;
    return { doc, core: repo.core, planApprovedAt: approvals.find((a) => a.version === version)!.approvedAt, designApprovedAt: design.approvedAt, latestPlan: latest, product: doc.source.product };
  });
}

function filesFor(deps: ApiDeps, user: ApiUser, core: ProjectCore, product: string, designVersion: number, design?: { key?: string; size?: number }): PubFile[] {
  const prd = core.prdFile;
  const valid = typeof design?.key === 'string' && design.key.startsWith(fileOwner(deps, user));
  return [
    prd
      ? { id: 'prd', label: 'Product requirements document', name: prd.name, mime: prd.mime, size: prd.size, source: prd.key, status: 'pending' }
      : { id: 'prd', label: 'Product requirements document', name: core.project.meta.fileName, mime: '', size: 0, source: null, status: 'unavailable', note: 'The original file was not stored with this project, so it cannot be attached.' },
    { id: 'design', label: `Approved system design v${designVersion}`, name: `${documentName(product, designVersion, true)}.pdf`, mime: 'application/pdf', size: Number(design?.size) || 0, source: valid ? design!.key! : null, status: valid ? 'pending' : 'failed', note: valid ? undefined : 'The design PDF was not uploaded.' },
  ];
}

const readFile = (deps: ApiDeps) => async (source: string): Promise<Uint8Array | null> => {
  if (!source.startsWith('kv:')) return deps.files.read(source);
  const text = await getPacked<string>(deps.store, `src:${source.slice(3)}`);
  return text === undefined ? null : new Uint8Array(Buffer.from(text, 'utf8'));
};

const choicesOf = (b: any): MappingChoices => ({ initiative: b?.choices?.initiative ? String(b.choices.initiative).slice(0, 40) : undefined, levels: b?.choices?.levels && typeof b.choices.levels === 'object' ? Object.fromEntries(Object.entries(b.choices.levels).slice(0, 10).map(([k, v]) => [k, String(v).slice(0, 40)])) : undefined });

async function publishApi(deps: ApiDeps, user: ApiUser, pid: string, m: string, [c, d]: (string | undefined)[], url: URL, body: any): Promise<ApiResponse> {
  const ok = (x: unknown, status = 200): ApiResponse => ({ status, body: x });
  await HostedRepo.loadCore(deps.store, pid, user.accountId);
  const list = async () => ((await deps.store.get<PubInfo[]>(pubsKey(pid))) ?? []).sort((a, b) => a.startedAt.localeCompare(b.startedAt));

  if (!c && m === 'GET') return ok({ publications: (await list()).map(({ identity: _i, ...x }) => x) });
  if (c === 'projects' && m === 'GET') return ok(await searchProjects(deps.jira(), url.searchParams.get('q') ?? ''));

  if (c === 'preflight' && m === 'POST') {
    const p = await publishable(deps, user, pid);
    const dis = await discover(deps.jira(), String(body.projectKey ?? ''));
    const pf = preflight(dis, p.doc, choicesOf(body));
    const files = filesFor(deps, user, p.core, p.product, p.doc.source.designVersion).map(({ source: _s, status, note, ...f }) => ({ ...f, status: f.id === 'design' ? 'pending' : status, note: f.id === 'design' ? undefined : note }));
    const open = p.doc.traceability.coverage;
    if (open?.status === 'needs-review' || p.core.sample) pf.warnings.unshift(p.core.sample && !open ? 'This is a previously generated example plan. It was made before coverage checking existed and has known gaps in its must-have requirements.' : `This plan was approved with ${open!.openRequirements.length + open!.openEpics.length} acknowledged gap(s).`);
    const all = await list();
    const identity = identityOf({ site: dis.site, projectId: pid, planId: p.doc.planId, planVersion: p.doc.planVersion, jiraProjectId: dis.project.id });
    const same = all.find((x) => x.identity === identity);
    const earlier = all.filter((x) => x.jiraKey === dis.project.key && x.identity !== identity && x.created);
    return ok({
      ...pf,
      plan: { version: p.doc.planVersion, approvedAt: p.planApprovedAt, latest: p.latestPlan, status: p.doc.status },
      design: { version: p.doc.source.designVersion, approvedAt: p.designApprovedAt },
      product: p.product,
      files,
      existing: same ? { id: same.id, status: same.status, created: same.created, total: same.total } : null,
      earlier: earlier.map((x) => ({ planVersion: x.planVersion, created: x.created })),
    });
  }

  if (c === 'start' && m === 'POST') {
    const p = await publishable(deps, user, pid);
    if (body.planVersion && Number(body.planVersion) !== p.doc.planVersion) throw new HarnessError(`Plan v${p.doc.planVersion} is now the approved plan. Check the preview again.`, 409, 'stale');
    const dis = await discover(deps.jira(), String(body.projectKey ?? ''));
    const pf = preflight(dis, p.doc, choicesOf(body));
    if (pf.blockers.length || !pf.mapping) throw new HarnessError(pf.blockers[0] ?? 'This project cannot be used.', 409, 'blocked');
    const identity = identityOf({ site: dis.site, projectId: pid, planId: p.doc.planId, planVersion: p.doc.planVersion, jiraProjectId: dis.project.id });
    return withLock(deps.store, `publish:${pid}`, async () => {
      const all = await list();
      const same = all.find((x) => x.identity === identity);
      const id = same?.id ?? `pub_${deps.hash(identity).slice(0, 16)}`;
      const existing = await getPacked<Publication>(deps.store, pubKey(pid, id));
      if (existing) { await saveInfo(deps, existing); return ok({ ...publicationView(existing), repeated: true }); }
      if (all.some((x) => x.jiraKey === dis.project.key && x.created) && body.acknowledgeEarlier !== true) throw new HarnessError(`Another version of this plan was already published to ${dis.project.key}. Publishing again creates a second, separate set of work items.`, 409, 'published-before');
      const pub = newPublication({ id, identity, account: user.accountId, doc: p.doc, discovery: dis, mapping: pf.mapping!, files: filesFor(deps, user, p.core, p.product, p.doc.source.designVersion, body.designPdf), fallbacks: pf.fallbacks, now: Date.now() });
      await savePub(deps, pub);
      await saveInfo(deps, pub);
      deps.log('info', 'publish.started', { projectId: pid, publication: id, items: pub.items.length, scenario: pub.mapping.scenario });
      return ok(publicationView(pub), 201);
    });
  }

  if (c) {
    const load = async () => {
      const p = await getPacked<Publication>(deps.store, pubKey(pid, c));
      if (!p) throw notFound();
      return p;
    };
    if (!d && m === 'GET') return ok(publicationView(await load()));
    if ((d === 'step' || d === 'resume') && m === 'POST') {
      const lease = `lease:pub:${c}`;
      // Only one page (or tab) works at a time; others just see the progress. A dead worker's lease expires.
      if (!(await deps.store.setIfAbsent(lease, Date.now()))) {
        const at = await deps.store.get<number>(lease);
        if (at && Date.now() - at < 35_000) return ok(publicationView(await load()));
        await deps.store.delete(lease);
        if (!(await deps.store.setIfAbsent(lease, Date.now()))) return ok(publicationView(await load()));
      }
      try {
        const pub = await load();
        if (d === 'resume' && pub.status === 'partial') {
          const f = pub.files.find((x) => x.id === 'design');
          if (f && f.status !== 'attached' && typeof body.designPdf?.key === 'string' && body.designPdf.key.startsWith(fileOwner(deps, user))) Object.assign(f, { source: body.designPdf.key, size: Number(body.designPdf.size) || 0 });
          resumePublication(pub);
          await savePub(deps, pub);
        }
        if (pub.status === 'running') {
          const doc = await withProject(deps, user, pid, {}, ({ plans }) => plans.getPlan(pid, pub.planVersion).doc);
          const io = { now: Date.now, save: (x: Publication) => savePub(deps, x), file: readFile(deps) };
          const until = Date.now() + 7_000;
          const jira = deps.jira();
          do await publishStep(jira, pub, doc, io);
          while (pub.status === 'running' && !pub.notBefore && !pub.inflight && Date.now() < until);
        }
        await saveInfo(deps, pub);
        if (pub.status !== 'running') deps.log(pub.status === 'complete' ? 'info' : 'warn', 'publish.stopped', { publication: pub.id, status: pub.status, created: pub.items.filter((i) => i.status === 'created').length, total: pub.items.length });
        return ok(publicationView(pub));
      } finally {
        await deps.store.delete(lease);
      }
    }
  }
  throw notFound();
}
