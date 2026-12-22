import { Harness } from '../agent/harness';
import type { RequestGate } from '../agent/groq';
import type { LlmProvider } from '../agent/llm';
import { PlanService } from '../agent/plan/service';
import type { Job } from '../agent/repo';
import type { LimitConfig } from '../agent/scheduler';
import type { Store } from '../app/store';
import { DeferringGate, loadLimits, ReplayLlm, type Deferral, type LimitState } from './gate';
import { HostedRepo, K, withLock, type JobRow } from './hostedRepo';
import { deletePacked, getPacked, putPacked } from './packed';

/**
 * Background worker: one queue event = one bounded run of a persisted job.
 *  - `seq` identifies the continuation. An event whose seq is not the stored one is a duplicate and is ignored.
 *  - A lease keeps two deliveries from running the same job at once; it expires with the worker's heartbeat.
 *  - Long waits end the run: progress is saved and a continuation is queued for when the rate limit allows it.
 *  - Results are written only when the job finishes, so a repeated run cannot apply anything twice.
 */

export interface QueueEvent {
  jobId: string;
  seq: number;
}
export interface Deps {
  store: Store;
  push: (e: QueueEvent, delaySeconds: number) => Promise<void>;
  /** Returns null when no provider credential is configured. */
  llm: (gate: RequestGate, limits: LimitState) => LlmProvider | null;
  limits: LimitConfig;
  hash: (s: string) => string;
  log: (level: 'info' | 'warn' | 'error', event: string, fields?: Record<string, unknown>) => void;
  now?: () => number;
}

/** A single model request may take 180 s; a worker silent for longer than this has died. */
export const STALE_MS = 240_000;
const RUN_BUDGET_MS = 600_000;
const MAX_STALLS = 8;
const MAX_HOPS = 200;
const ACTIVE = new Set<Job['status']>(['queued', 'running']);

export function newRow(owner: string, job: Job, now: number): JobRow {
  return { owner, job: { ...job, checkpoint: undefined }, run: { seq: 1, beat: now, stalls: 0, hops: 0, requests: 0, tokens: 0, memos: [] } };
}

export async function runQueued(deps: Deps, ev: QueueEvent): Promise<'ignored' | 'deferred' | 'finished'> {
  const { store } = deps;
  const now = deps.now ?? Date.now;
  const jobId = String(ev?.jobId ?? '');
  const row = jobId ? await getPacked<JobRow>(store, K.job(jobId)) : undefined;
  if (!row || !ACTIVE.has(row.job.status) || row.run.seq !== ev.seq) return 'ignored';

  const leaseKey = `lease:${jobId}`;
  if (!(await store.setIfAbsent(leaseKey, { seq: ev.seq, at: now() }))) {
    if (now() - row.run.beat < STALE_MS) return 'ignored';
    await store.delete(leaseKey);
    if (!(await store.setIfAbsent(leaseKey, { seq: ev.seq, at: now() }))) return 'ignored';
  }
  const started = now();
  let deferred: Deferral | null = null;
  try {
    const pid = row.job.projectId;
    const limits = await loadLimits(store, deps.limits, now());
    const memoKey = (id: string) => `memo:${jobId}:${id}`;
    let live: Job = row.job;
    let checkpoint: Record<string, unknown> = {};
    let final: Job | null = null;
    const pendingNeeds: { kind: 'version' | 'plan'; n: number }[] = [];
    let requests = 0;
    let tokens = 0;

    // Progress writes are chained so an older snapshot can never overwrite a newer one.
    let writing: Promise<void> = Promise.resolve();
    let queuedWrite = false;
    let cpCount = -1;
    const write = () => {
      if (queuedWrite) return;
      queuedWrite = true;
      writing = writing.then(async () => {
        queuedWrite = false;
        const cur = await getPacked<JobRow>(store, K.job(jobId));
        row.run.cancel = cur?.run.cancel;
        row.run.beat = now();
        await putPacked(store, K.job(jobId), { ...row, job: { ...live, checkpoint: undefined, usage: { requests: row.run.requests + requests, tokens: row.run.tokens + tokens, cached: 0 } } });
        const n = Object.keys(checkpoint).length;
        if (n !== cpCount) { cpCount = n; await putPacked(store, K.jobcp(jobId), checkpoint); }
      }).catch((e) => deps.log('warn', 'job.progress_write_failed', { jobId, error: String((e as Error).message).slice(0, 160) }));
    };

    for (let round = 0; round < 6 && !final; round++) {
      const repo = await HostedRepo.load(store, pid, row.owner, { checkpoints: true });
      await repo.preload(store);
      for (const n of pendingNeeds) await repo.fetch(store, n);
      const base = repo.getJob(jobId);
      if (!base) return 'ignored';
      const chatJob = base.kind === 'chat' || base.kind === 'plan-chat';
      // A conversation turn starts over (its completed model replies are replayed); generations keep their stages.
      if (chatJob) { base.stages = base.stages.slice(0, 1).map((s) => ({ ...s, status: 'pending', detail: undefined })); repo.saveJob(base); }
      const gate = new DeferringGate({
        store, cfg: deps.limits, state: limits, deadline: started + RUN_BUDGET_MS, mayDefer: row.run.stalls < MAX_STALLS && row.run.hops < MAX_HOPS, now: deps.now,
        isCancelled: async () => {
          const c = !!(await getPacked<JobRow>(store, K.job(jobId)))?.run.cancel;
          if (c) { harness.cancel(jobId); plans.cancel(jobId); }
          return c;
        },
        onDefer: (d) => { deferred = d; },
      });
      const inner = deps.llm(gate, limits);
      const replay = inner && new ReplayLlm(inner, deps.hash, {
        get: (id) => getPacked(store, memoKey(id)),
        set: async (id, m) => {
          await putPacked(store, memoKey(id), m);
          if (!row.run.memos.includes(id)) row.run.memos.push(id);
          requests++;
          if ('ok' in m) tokens += m.ok.usage.totalTokens;
          write();
        },
      });
      const onJob = (j: Job) => {
        if (deferred || repo.missing.length) return;
        live = structuredClone(j);
        checkpoint = j.checkpoint ? structuredClone(j.checkpoint) : checkpoint;
        if (ACTIVE.has(j.status)) write();
      };
      const log = (event: string) => (e: Record<string, unknown>) => deps.log('info', event, e);
      const harness = new Harness(repo, () => replay, { hash: deps.hash, onJob, onIntent: log('studio.intent') });
      const plans = new PlanService(repo, () => replay, { hash: deps.hash, onJob, onIntent: log('plan.intent'), onDiagnostics: ({ projectId, diagnostics: d }) => { if (!deferred) deps.log('info', 'plan.diagnostics', { projectId, jobId, requests: d.requests, retries: d.retries, truncations: d.truncations, repairRounds: d.repairRounds, finalStatus: d.finalStatus }); } });
      const done = await (base.kind === 'generate' || base.kind === 'chat' ? harness : plans).runPersisted(jobId);
      await writing;

      if (deferred) break;
      if (repo.missing.length) {
        pendingNeeds.push(...repo.missing);
        continue;
      }
      final = done;
      const total = { requests: row.run.requests + requests, tokens: row.run.tokens + tokens };
      // Count model usage of every run of this job, not only of the last one.
      const p = repo.getProject(pid)!;
      const u = p.meta.usage;
      repo.updateProject(pid, { meta: { ...p.meta, usage: { ...u, requests: u.requests + total.requests - done.usage.requests, promptTokens: u.promptTokens + total.tokens - done.usage.tokens } } });
      repo.setReplyUsage(total);
      final.usage = { ...total, cached: 0 };
      await withLock(store, pid, () => repo.flush(store), { waitMs: 20_000 });
      await putPacked(store, K.jobcp(jobId), final.status === 'succeeded' ? {} : final.checkpoint ?? checkpoint);
      await putPacked(store, K.job(jobId), { ...row, job: { ...final, checkpoint: undefined }, run: { ...row.run, beat: now(), resumeAt: undefined, waiting: undefined, requests: total.requests, tokens: total.tokens, memos: [] } });
      deps.log(final.status === 'succeeded' ? 'info' : 'warn', 'job.finished', { jobId, kind: final.kind, status: final.status, code: final.error?.code, requests: total.requests, tokens: total.tokens, hops: row.run.hops });
      for (const id of row.run.memos) await deletePacked(store, memoKey(id));
      return 'finished';
    }

    const d: Deferral = deferred ?? { delayMs: 5_000, reason: 'continuing' };
    const delay = Math.min(900, Math.max(1, Math.ceil(d.delayMs / 1000)));
    const next: JobRow = {
      owner: row.owner,
      job: { ...live, status: 'running', checkpoint: undefined, updatedAt: new Date(now()).toISOString(), usage: { requests: row.run.requests + requests, tokens: row.run.tokens + tokens, cached: 0 } },
      run: { ...row.run, seq: row.run.seq + 1, beat: now(), resumeAt: now() + delay * 1000, waiting: d.reason, stalls: requests ? 0 : row.run.stalls + 1, hops: row.run.hops + 1, requests: row.run.requests + requests, tokens: row.run.tokens + tokens },
    };
    const cur = await getPacked<JobRow>(store, K.job(jobId));
    next.run.cancel = cur?.run.cancel;
    await putPacked(store, K.jobcp(jobId), Object.keys(checkpoint).length ? checkpoint : (await getPacked<Record<string, unknown>>(store, K.jobcp(jobId))) ?? {});
    await putPacked(store, K.job(jobId), next);
    await store.delete(leaseKey);
    // If this push is lost, the page's status poll re-queues the continuation (see recoverJob).
    await deps.push({ jobId, seq: next.run.seq }, next.run.cancel ? 0 : delay);
    deps.log('info', 'job.deferred', { jobId, reason: d.reason, delay, requests, hops: next.run.hops });
    return 'deferred';
  } catch (e) {
    deps.log('error', 'job.crashed', { jobId, error: String((e as Error)?.message ?? e).slice(0, 200) });
    row.run.stalls++;
    const failed = row.run.stalls >= 3;
    const cur = await getPacked<JobRow>(store, K.job(jobId));
    const job: Job = { ...(cur?.job ?? row.job), checkpoint: undefined };
    const next: JobRow = { ...row, job: failed ? { ...job, status: 'failed', error: { code: 'internal', message: 'The background worker stopped unexpectedly. Completed stages are saved; you can resume.' } } : job, run: { ...row.run, seq: row.run.seq + 1, beat: now(), resumeAt: now() + 15_000, waiting: 'continuing' } };
    await putPacked(store, K.job(jobId), next);
    if (!failed) await deps.push({ jobId, seq: next.run.seq }, 15);
    return failed ? 'finished' : 'deferred';
  } finally {
    await store.delete(leaseKey).catch(() => undefined);
  }
}

/** Called from the status poll: re-queues a job whose worker died or whose continuation event was lost. */
export async function recoverJob(deps: Deps, row: JobRow): Promise<JobRow> {
  const now = (deps.now ?? Date.now)();
  if (!ACTIVE.has(row.job.status)) return row;
  const due = Math.max(row.run.beat + STALE_MS, (row.run.resumeAt ?? 0) + 60_000);
  if (now < due) return row;
  const id = row.job.id;
  const next: JobRow = { ...row, run: { ...row.run, seq: row.run.seq + 1, beat: now, resumeAt: now } };
  // One poll wins; others see the new heartbeat.
  if (!(await deps.store.setIfAbsent(`requeue:${id}:${next.run.seq}`, 1))) return row;
  await deps.store.delete(`lease:${id}`);
  await putPacked(deps.store, K.job(id), next);
  await deps.push({ jobId: id, seq: next.run.seq }, 0);
  await deps.store.delete(`requeue:${id}:${next.run.seq}`);
  deps.log('warn', 'job.requeued', { jobId: id, seq: next.run.seq });
  return next;
}
