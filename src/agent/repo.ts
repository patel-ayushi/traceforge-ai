import type { ChatTurn, Project, VersionRecord } from './schemas';
import type { PlanApproval, PlanDiagnostics, PlanInfo, PlanMeta, PlanRecord, PlanTurn } from './plan/types';

/** Durable state of a long-running operation (generation or a Studio turn). */
export interface Job {
  id: string;
  projectId: string;
  kind: 'generate' | 'chat' | 'plan' | 'plan-chat';
  status: 'queued' | 'running' | 'succeeded' | 'failed' | 'cancelled' | 'interrupted';
  createdAt: string;
  updatedAt: string;
  stage: string; // current stage id
  stages: { id: string; label: string; status: 'pending' | 'running' | 'done' | 'skipped' | 'failed'; detail?: string }[];
  detail?: string; // human-readable live detail, e.g. "Waiting 18 s for the per-minute token limit"
  error?: { code: string; message: string };
  result?: { messageId?: string; version?: number };
  /** Stage outputs saved as they complete, so interrupted generation resumes without repeating model calls. */
  checkpoint?: Record<string, unknown>;
  input?: { text?: string; context?: ChatTurn['context']; baseVersion?: number; messageId?: string; retry?: boolean; /** Plan jobs: fill gaps in an existing plan version instead of generating one. */ mode?: 'repair' };
  /** Engineering-planning jobs only: request metadata (identifiers and counts, never prompt text). */
  diagnostics?: PlanDiagnostics;
  usage: { requests: number; tokens: number; cached: number };
}

export interface VersionInfo {
  version: number;
  parentVersion: number | null;
  createdAt: string;
  kind: VersionRecord['kind'];
  request: string;
  summary: string;
  changes: VersionRecord['changes'];
}

export interface Approval {
  projectId: string;
  version: number;
  approvedAt: string;
  fingerprint: string;
}

export interface ProjectRepo {
  createProject(p: Project): void;
  getProject(id: string): Project | null;
  listProjects(): Omit<Project, 'prd'>[];
  updateProject(id: string, patch: Partial<Omit<Project, 'id'>>): void;
  getVersion(projectId: string, version: number): VersionRecord | null;
  listVersions(projectId: string): VersionInfo[];
  /** Atomically inserts a version and makes it current, only if the project is still at expectedCurrent. */
  commitVersion(rec: VersionRecord, expectedCurrent: number): boolean;
  addMessage(t: ChatTurn): void;
  listMessages(projectId: string, limit?: number): ChatTurn[];
  saveJob(j: Job): void;
  getJob(id: string): Job | null;
  activeJob(projectId: string): Job | null;
  latestJob(projectId: string, kind?: Job['kind']): Job | null;
  approve(a: Approval): void;
  approvals(projectId: string): Approval[];
  // ── Engineering plans (Phase 2), stored separately from design versions and design conversation ──
  listPlans(projectId: string): PlanInfo[];
  /** Latest plan version when version is omitted. */
  getPlan(projectId: string, version?: number): PlanRecord | null;
  /** Atomically inserts a plan version only if the latest plan version is still expectedLatest (0 = none). */
  commitPlan(rec: PlanRecord, expectedLatest: number): boolean;
  addPlanMessage(t: PlanTurn): void;
  listPlanMessages(projectId: string, limit?: number): PlanTurn[];
  approvePlan(a: PlanApproval): void;
  planApprovals(projectId: string): PlanApproval[];
  getPlanMeta(projectId: string): PlanMeta;
  setPlanMeta(projectId: string, m: PlanMeta): void;
}

/** In-memory repository for tests. */
export class MemoryRepo implements ProjectRepo {
  projects = new Map<string, Project>();
  versions = new Map<string, VersionRecord>();
  messages: ChatTurn[] = [];
  jobs = new Map<string, Job>();
  approvalsList: Approval[] = [];
  plans = new Map<string, PlanRecord>();
  planMessages: PlanTurn[] = [];
  planApprovalsList: PlanApproval[] = [];
  planMeta = new Map<string, PlanMeta>();
  private clone<T>(x: T): T {
    return structuredClone(x);
  }
  createProject(p: Project) {
    this.projects.set(p.id, this.clone(p));
  }
  getProject(id: string) {
    const p = this.projects.get(id);
    return p ? this.clone(p) : null;
  }
  listProjects() {
    return [...this.projects.values()].map(({ prd: _prd, ...rest }) => this.clone(rest));
  }
  updateProject(id: string, patch: Partial<Project>) {
    const p = this.projects.get(id);
    if (p) this.projects.set(id, { ...p, ...this.clone(patch) });
  }
  getVersion(projectId: string, version: number) {
    const v = this.versions.get(`${projectId}:${version}`);
    return v ? this.clone(v) : null;
  }
  listVersions(projectId: string) {
    return [...this.versions.values()]
      .filter((v) => v.projectId === projectId)
      .sort((a, b) => a.version - b.version)
      .map(({ state: _s, projectId: _p, mode: _m, ...info }) => this.clone(info));
  }
  commitVersion(rec: VersionRecord, expectedCurrent: number) {
    const p = this.projects.get(rec.projectId);
    if (!p || p.currentVersion !== expectedCurrent || this.versions.has(`${rec.projectId}:${rec.version}`)) return false;
    this.versions.set(`${rec.projectId}:${rec.version}`, this.clone(rec));
    this.projects.set(p.id, { ...p, currentVersion: rec.version, updatedAt: rec.createdAt });
    return true;
  }
  addMessage(t: ChatTurn) {
    this.messages.push(this.clone(t));
  }
  listMessages(projectId: string, limit = 500) {
    return this.messages.filter((m) => m.projectId === projectId).slice(-limit).map((m) => this.clone(m));
  }
  saveJob(j: Job) {
    this.jobs.set(j.id, this.clone(j));
  }
  getJob(id: string) {
    const j = this.jobs.get(id);
    return j ? this.clone(j) : null;
  }
  activeJob(projectId: string) {
    const j = [...this.jobs.values()].find((x) => x.projectId === projectId && (x.status === 'queued' || x.status === 'running'));
    return j ? this.clone(j) : null;
  }
  latestJob(projectId: string, kind?: Job['kind']) {
    const js = [...this.jobs.values()].filter((x) => x.projectId === projectId && (!kind || x.kind === kind));
    return js.length ? this.clone(js[js.length - 1]) : null;
  }
  approve(a: Approval) {
    if (!this.approvalsList.some((x) => x.projectId === a.projectId && x.version === a.version)) this.approvalsList.push({ ...a });
    const p = this.projects.get(a.projectId);
    if (p) p.approvedVersion = a.version;
  }
  approvals(projectId: string) {
    return this.approvalsList.filter((a) => a.projectId === projectId).map((a) => ({ ...a }));
  }
  listPlans(projectId: string) {
    return [...this.plans.values()].filter((p) => p.projectId === projectId).sort((a, b) => a.version - b.version).map(({ doc: _d, ...info }) => this.clone(info));
  }
  getPlan(projectId: string, version?: number) {
    const all = [...this.plans.values()].filter((p) => p.projectId === projectId).sort((a, b) => a.version - b.version);
    const p = version === undefined ? all[all.length - 1] : all.find((x) => x.version === version);
    return p ? this.clone(p) : null;
  }
  commitPlan(rec: PlanRecord, expectedLatest: number) {
    const latest = this.getPlan(rec.projectId)?.version ?? 0;
    if (latest !== expectedLatest || this.plans.has(`${rec.projectId}:${rec.version}`)) return false;
    this.plans.set(`${rec.projectId}:${rec.version}`, this.clone(rec));
    return true;
  }
  addPlanMessage(t: PlanTurn) {
    this.planMessages.push(this.clone(t));
  }
  listPlanMessages(projectId: string, limit = 500) {
    return this.planMessages.filter((m) => m.projectId === projectId).slice(-limit).map((m) => this.clone(m));
  }
  approvePlan(a: PlanApproval) {
    if (!this.planApprovalsList.some((x) => x.projectId === a.projectId && x.version === a.version)) this.planApprovalsList.push({ ...a });
  }
  planApprovals(projectId: string) {
    return this.planApprovalsList.filter((a) => a.projectId === projectId).map((a) => ({ ...a }));
  }
  getPlanMeta(projectId: string): PlanMeta {
    return this.clone(this.planMeta.get(projectId) ?? { recommendations: [] });
  }
  setPlanMeta(projectId: string, m: PlanMeta) {
    this.planMeta.set(projectId, this.clone(m));
  }
}
