import { HarnessError } from '../agent/harness';
import type { PlanInfo, PlanMeta, PlanRecord, PlanApproval, PlanTurn } from '../agent/plan/types';
import { MemoryRepo, type Approval, type Job, type VersionInfo } from '../agent/repo';
import type { ChatTurn, Project, VersionRecord } from '../agent/schemas';
import type { Store } from '../app/store';
import { getPacked, putPacked } from './packed';

/**
 * Project persistence on Forge. The engine (Harness, PlanService) uses the synchronous ProjectRepo interface, so each
 * invocation loads one project into memory, runs the unchanged engine code, and writes back exactly what changed.
 *
 * Tenant isolation: the Key-Value Store is partitioned by the platform per app installation and environment.
 * User isolation: a project belongs to the account that created it; every load checks the owner.
 *
 * Keys:  sum:<account>:<project>  list entry        core:<project>  status, history index, approvals, job ids
 *        prd:<project>            parsed PRD        ver:<project>:<n>, plan:<project>:<n>  immutable versions
 *        msg:<project>, pmsg:<project>  conversations     job:<id>, jobcp:<id>  jobs and their checkpoints
 */

export interface FileRef {
  /** Object Store key. */
  key: string;
  name: string;
  mime: string;
  size: number;
}

export interface ProjectCore {
  rev: number;
  owner: string;
  project: Omit<Project, 'prd'>;
  versions: VersionInfo[];
  approvals: Approval[];
  plans: PlanInfo[];
  planApprovals: PlanApproval[];
  planMeta: PlanMeta;
  jobs: { id: string; kind: Job['kind'] }[];
  /** The file the user uploaded, kept so it can be attached to the Jira initiative. */
  prdFile?: FileRef;
  /** Set on projects loaded from the bundled example: previously generated content, not a live AI run. */
  sample?: { id: string; label: string };
}

/** Execution state of a job in the queue; never shown to users directly. */
export interface JobRun {
  seq: number;
  beat: number;
  /** When a waiting job continues (ms since epoch). */
  resumeAt?: number;
  waiting?: string;
  /** Consecutive continuations without a completed model call (bounds retries across invocations). */
  stalls: number;
  hops: number;
  cancel?: boolean;
  requests: number;
  tokens: number;
  memos: string[];
}
export interface JobRow {
  owner: string;
  job: Job;
  run: JobRun;
}

export type ProjectSummary = Omit<Project, 'prd'> & { sample?: ProjectCore['sample'] };

const pad = (n: number) => String(n).padStart(5, '0');
export const K = {
  sum: (account: string, pid: string) => `sum:${account}:${pid}`,
  core: (pid: string) => `core:${pid}`,
  prd: (pid: string) => `prd:${pid}`,
  ver: (pid: string, v: number) => `ver:${pid}:${pad(v)}`,
  plan: (pid: string, v: number) => `plan:${pid}:${pad(v)}`,
  msg: (pid: string) => `msg:${pid}`,
  pmsg: (pid: string) => `pmsg:${pid}`,
  job: (id: string) => `job:${id}`,
  jobcp: (id: string) => `jobcp:${id}`,
  lock: (name: string) => `lock:${name}`,
};

/** Raised when the engine asks for a version that is not in memory yet: the caller loads it and repeats the call. */
export class NeedsRecord extends Error {
  constructor(readonly need: { kind: 'version' | 'plan'; n: number }) {
    super(`Record ${need.kind} ${need.n} is not loaded.`);
  }
}

export class HostedRepo extends MemoryRepo {
  readonly missing: NeedsRecord['need'][] = [];
  private newVersions: number[] = [];
  private newPlans: number[] = [];
  private msgCount: number;
  private pmsgCount: number;
  readonly touchedJobs = new Set<string>();
  private coreJson: string;

  private constructor(readonly core: ProjectCore, readonly pid: string, prd: Project['prd'], messages: ChatTurn[], planMessages: PlanTurn[], jobs: Job[]) {
    super();
    this.projects.set(pid, { ...structuredClone(core.project), prd } as Project);
    this.approvalsList = structuredClone(core.approvals);
    this.planApprovalsList = structuredClone(core.planApprovals);
    this.planMeta.set(pid, structuredClone(core.planMeta));
    this.messages = messages;
    this.planMessages = planMessages;
    this.msgCount = messages.length;
    this.pmsgCount = planMessages.length;
    for (const j of jobs.sort((a, b) => a.createdAt.localeCompare(b.createdAt))) this.jobs.set(j.id, j);
    this.coreJson = JSON.stringify(this.snapshotCore());
  }

  /** The engine knows only the usage of its own run; a job that waited has earlier runs too. */
  setReplyUsage(usage: { requests: number; tokens: number }) {
    for (const m of [this.messages.length > this.msgCount && this.messages.at(-1), this.planMessages.length > this.pmsgCount && this.planMessages.at(-1)])
      if (m && m.role === 'assistant' && m.meta?.requests !== undefined) m.meta = { ...m.meta, ...usage };
  }

  // ── loading ──

  static async loadCore(store: Store, pid: string, account: string): Promise<ProjectCore> {
    const core = await getPacked<ProjectCore>(store, K.core(pid));
    if (!core || core.owner !== account) throw new HarnessError('Project not found.', 404, 'not-found');
    return core;
  }

  static async load(store: Store, pid: string, account: string, opts: { checkpoints?: boolean } = {}): Promise<HostedRepo> {
    const core = await HostedRepo.loadCore(store, pid, account);
    const [prd, messages, planMessages, ...rows] = await Promise.all([
      getPacked<Project['prd']>(store, K.prd(pid)),
      getPacked<ChatTurn[]>(store, K.msg(pid)),
      getPacked<PlanTurn[]>(store, K.pmsg(pid)),
      ...core.jobs.map(async ({ id }) => {
        const row = await getPacked<JobRow>(store, K.job(id));
        if (row && opts.checkpoints) row.job.checkpoint = await getPacked<Record<string, unknown>>(store, K.jobcp(id));
        return row?.job;
      }),
    ]);
    if (!prd) throw new HarnessError('Project not found.', 404, 'not-found');
    return new HostedRepo(core, pid, prd, messages ?? [], planMessages ?? [], rows.filter((j): j is Job => !!j));
  }

  /** Loads the versions almost every engine call needs (current, approved, latest plan and its source design). */
  async preload(store: Store): Promise<void> {
    const v = new Set<number>([this.core.project.currentVersion, ...this.core.approvals.map((a) => a.version).sort((a, b) => b - a).slice(0, 1)]);
    const plan = this.core.plans.at(-1);
    if (plan) v.add(plan.sourceDesignVersion);
    await Promise.all([...[...v].filter((n) => n > 0).map((n) => this.fetch(store, { kind: 'version', n })), ...(plan ? [this.fetch(store, { kind: 'plan', n: plan.version })] : [])]);
  }

  async fetch(store: Store, need: NeedsRecord['need']): Promise<void> {
    const id = `${this.pid}:${need.n}`;
    if (need.kind === 'version') {
      const r = this.versions.has(id) ? null : await getPacked<VersionRecord>(store, K.ver(this.pid, need.n));
      if (r) this.versions.set(id, r);
    } else {
      const r = this.plans.has(id) ? null : await getPacked<PlanRecord>(store, K.plan(this.pid, need.n));
      if (r) this.plans.set(id, r);
    }
  }

  private need(kind: 'version' | 'plan', n: number): never {
    const need = { kind, n };
    this.missing.push(need);
    throw new NeedsRecord(need);
  }

  // ── ProjectRepo overrides: history comes from the index, content is loaded on demand ──

  override getVersion(pid: string, version: number) {
    const r = super.getVersion(pid, version);
    if (!r && this.core.versions.some((v) => v.version === version)) this.need('version', version);
    return r;
  }
  override listVersions(pid: string) {
    const fresh = this.newVersions.map((n) => super.listVersions(pid).find((v) => v.version === n)!);
    return structuredClone([...this.core.versions, ...fresh]);
  }
  override commitVersion(rec: VersionRecord, expected: number) {
    if (this.core.versions.some((v) => v.version === rec.version) || !super.commitVersion(rec, expected)) return false;
    this.newVersions.push(rec.version);
    return true;
  }
  override listPlans(pid: string) {
    const fresh = this.newPlans.map((n) => super.listPlans(pid).find((p) => p.version === n)!);
    return structuredClone([...this.core.plans, ...fresh]);
  }
  override getPlan(pid: string, version?: number) {
    const n = version ?? this.listPlans(pid).at(-1)?.version;
    if (n === undefined) return null;
    const r = super.getPlan(pid, n);
    if (!r && this.core.plans.some((p) => p.version === n)) this.need('plan', n);
    return r;
  }
  override commitPlan(rec: PlanRecord, expected: number) {
    const latest = this.listPlans(rec.projectId).at(-1)?.version ?? 0;
    const id = `${rec.projectId}:${rec.version}`;
    if (latest !== expected || this.plans.has(id)) return false;
    this.plans.set(id, structuredClone(rec));
    this.newPlans.push(rec.version);
    return true;
  }
  override saveJob(j: Job) {
    super.saveJob(j);
    this.touchedJobs.add(j.id);
  }

  // ── saving ──

  private snapshotCore(): ProjectCore {
    const { prd: _prd, ...project } = this.projects.get(this.pid)!;
    // The latest job of each kind is enough for status, retry and resume.
    const latest = new Map<Job['kind'], string>();
    for (const j of this.jobs.values()) latest.set(j.kind, j.id);
    const jobs = [...this.jobs.values()].filter((j) => latest.get(j.kind) === j.id).map((j) => ({ id: j.id, kind: j.kind }));
    return { ...this.core, project, versions: this.listVersions(this.pid), approvals: this.approvalsList, plans: this.listPlans(this.pid), planApprovals: this.planApprovalsList, planMeta: this.getPlanMeta(this.pid), jobs };
  }

  /** Writes what changed. Content first, the core record (which makes it visible) last. */
  async flush(store: Store): Promise<void> {
    const next = this.snapshotCore();
    const changed = JSON.stringify(next) !== this.coreJson;
    if (changed) {
      const stored = await getPacked<ProjectCore>(store, K.core(this.pid));
      if ((stored?.rev ?? 0) !== this.core.rev) throw new HarnessError('This project was changed at the same time, so nothing was saved. Please try again.', 409, 'stale');
    }
    await Promise.all([
      ...this.newVersions.map((n) => putPacked(store, K.ver(this.pid, n), this.versions.get(`${this.pid}:${n}`))),
      ...this.newPlans.map((n) => putPacked(store, K.plan(this.pid, n), this.plans.get(`${this.pid}:${n}`))),
      ...(this.messages.length !== this.msgCount ? [putPacked(store, K.msg(this.pid), this.messages)] : []),
      ...(this.planMessages.length !== this.pmsgCount ? [putPacked(store, K.pmsg(this.pid), this.planMessages)] : []),
    ]);
    if (changed) await saveCore(store, { ...next, rev: this.core.rev + 1 });
  }
}

export async function saveCore(store: Store, core: ProjectCore): Promise<void> {
  await putPacked(store, K.core(core.project.id), core);
  const { meta, ...rest } = core.project;
  const summary: ProjectSummary = { ...rest, meta: { ...meta, recommendations: [] }, ...(core.sample ? { sample: core.sample } : {}) };
  await store.set(K.sum(core.owner, core.project.id), summary);
}

/** Creates a project (new upload or bundled example) with all of its records. */
export async function createProjectRecords(store: Store, p: { project: Project; owner: string; versions?: VersionRecord[]; approvals?: Approval[]; plans?: PlanRecord[]; planApprovals?: PlanApproval[]; messages?: ChatTurn[]; planMessages?: PlanTurn[]; prdFile?: FileRef; sample?: ProjectCore['sample']; jobs?: ProjectCore['jobs'] }): Promise<void> {
  const { prd, ...project } = p.project;
  const pid = project.id;
  await Promise.all([
    putPacked(store, K.prd(pid), prd),
    ...(p.versions ?? []).map((v) => putPacked(store, K.ver(pid, v.version), v)),
    ...(p.plans ?? []).map((v) => putPacked(store, K.plan(pid, v.version), v)),
    ...(p.messages?.length ? [putPacked(store, K.msg(pid), p.messages)] : []),
    ...(p.planMessages?.length ? [putPacked(store, K.pmsg(pid), p.planMessages)] : []),
  ]);
  await saveCore(store, {
    rev: 1,
    owner: p.owner,
    project,
    versions: (p.versions ?? []).map(({ state: _s, projectId: _p, mode: _m, ...i }) => i),
    approvals: p.approvals ?? [],
    plans: (p.plans ?? []).map(({ doc: _d, ...i }) => i),
    planApprovals: p.planApprovals ?? [],
    planMeta: { recommendations: [] },
    jobs: p.jobs ?? [],
    prdFile: p.prdFile,
    sample: p.sample,
  });
}

/** Short exclusive section per name. A holder that died is replaced after `ttlMs`. */
export async function withLock<T>(store: Store, name: string, fn: () => Promise<T>, opts: { ttlMs?: number; waitMs?: number; now?: () => number } = {}): Promise<T> {
  const now = opts.now ?? Date.now;
  const ttl = opts.ttlMs ?? 30_000;
  const key = K.lock(name);
  const token = globalThis.crypto.randomUUID();
  const until = now() + (opts.waitMs ?? 6_000);
  for (;;) {
    if (await store.setIfAbsent(key, { token, at: now() })) break;
    const held = await store.get<{ token: string; at: number }>(key);
    if (held && now() - held.at > ttl) await store.delete(key);
    else if (now() >= until) throw new HarnessError('Another request for this project is still being processed. Please try again in a moment.', 409, 'busy');
    else await new Promise((r) => setTimeout(r, 250));
  }
  try {
    return await fn();
  } finally {
    const held = await store.get<{ token: string }>(key);
    if (held?.token === token) await store.delete(key);
  }
}
