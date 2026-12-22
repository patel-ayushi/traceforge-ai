import { AuthorizationError, WriteGate, type WriteGrant } from '../authorization';
import { friendlyError, HarnessError } from '../harness';
import { LlmError, type LlmProvider } from '../llm';
import { newStats, type CallStats } from '../llmjson';
import type { Job, ProjectRepo } from '../repo';
import type { DesignState, Project, VersionRecord } from '../schemas';
import { trunc } from '../prompts';
import { classifyPlanIntent, dryRun, extractRefs, needsDeleteClarification, opTexts, resolveRefs, runPlanRead, runPlanWrite } from './agent';
import { allItems, indexPlan } from './compute';
import { evaluateCoverage } from './coverage';
import { estimatePlanUsage, generatePlan, PLAN_STAGES, planFileName, REPAIR_STAGE, REPAIR_STAGES, repairPlan, type PlanGenContext } from './generate';
import { techConflicts } from './ops';
import { newDiagnostics } from './planCall';
import { applyStatedTeam, planningDefaults, statedTeam } from './team';
import type { PlanApproval, PlanChange, PlanDiagnostics, PlanDoc, PlanInfo, PlanRecommendation, PlanRecord, PlanTurn } from './types';

/**
 * Engineering-plan harness. Owns everything the model must not: the approved-design gate, jobs and checkpoints,
 * authorization of plan modifications, validation, atomic versioning, approval and export. One authoritative plan
 * document per version; every view (visual, raw, chat context, download) is derived from it.
 */

export interface PlanServiceOptions {
  hash: (text: string) => string;
  onJob?: (j: Job) => void;
  /** Hosted runtimes: hand an accepted job to a background worker instead of running it in this process. */
  enqueue?: (j: Job) => void;
  /** Called once per finished generation or repair run (metadata only). */
  onDiagnostics?: (e: { projectId: string; jobId: string; diagnostics: PlanDiagnostics }) => void;
  onIntent?: (e: { projectId: string; messageId: string; intent: string; access: string; reason: string; stage: 'plan' }) => void;
}

export interface PlanView {
  projectId: string;
  title: string;
  design: { currentVersion: number; approvedVersion: number | null; approvedAt: string | null; draftNewer: boolean; approvedVersions: number[] };
  plan: PlanDoc | null;
  info: PlanInfo | null;
  versions: PlanInfo[];
  approvals: PlanApproval[];
  status: 'not-started' | 'generating' | 'incomplete' | 'draft' | 'approved' | 'ready-for-jira-publishing';
  /** Requirement coverage of the latest plan. `checked` is false for plans made before coverage checking existed. */
  coverage: { checked: boolean; needsReview: boolean; open: { id: string; statement: string; gap: string }[] } | null;
  /** The approved design is newer than the one this plan was generated from. */
  newerApprovedDesign: number | null;
  messages: PlanTurn[];
  job: Job | null;
  lastJob: Job | null;
  recommendations: PlanRecommendation[];
  estimate: ReturnType<typeof estimatePlanUsage> | null;
}

const now = () => new Date().toISOString();
const uid = (p: string) => `${p}_${crypto.randomUUID().replace(/-/g, '').slice(0, 16)}`;
const NOT_RETRYABLE = new Set(['auth', 'not-configured', 'model-unavailable', 'quota-exhausted', 'invalid-request', 'unauthorized', 'duplicate', 'stale', 'conflict', 'not-found', 'ai-unavailable']);

export class PlanService {
  private controllers = new Map<string, AbortController>();
  private running = new Map<string, Promise<void>>();
  private gate: WriteGate = new WriteGate();

  constructor(private readonly repo: ProjectRepo, private readonly llm: () => LlmProvider | null, private readonly opts: PlanServiceOptions) {}

  // ───────────── jobs ─────────────

  private saveJob(j: Job) {
    j.updatedAt = now();
    this.repo.saveJob(j);
    this.opts.onJob?.(j);
  }

  private newJob(projectId: string, kind: Job['kind'], stages: { id: string; label: string }[], input?: Job['input'], checkpoint?: Record<string, unknown>): Job {
    return { id: uid('job'), projectId, kind, status: 'queued', createdAt: now(), updatedAt: now(), stage: stages[0]?.id ?? '', stages: stages.map((s) => ({ ...s, status: 'pending' })), input, checkpoint, usage: { requests: 0, tokens: 0, cached: 0 } };
  }

  private launch(j: Job, fn: (signal: AbortSignal) => Promise<void>) {
    // Hosted runtimes accept the job here and run it later in a background worker (runPersisted).
    if (this.opts.enqueue) {
      j.status = 'queued';
      this.saveJob(j);
      this.opts.enqueue(j);
      return;
    }
    const ac = new AbortController();
    this.controllers.set(j.id, ac);
    j.status = 'running';
    this.saveJob(j);
    const p = fn(ac.signal).finally(() => {
      this.controllers.delete(j.id);
      this.running.delete(j.id);
    });
    this.running.set(j.id, p);
  }

  /** Runs a job that was accepted earlier (possibly by another process), continuing from its checkpoints. */
  async runPersisted(jobId: string): Promise<Job> {
    const job = this.repo.getJob(jobId);
    if (!job) throw new HarnessError('Job not found.', 404, 'not-found');
    if (job.kind === 'plan') this.runGeneration(job);
    else if (job.kind === 'plan-chat') {
      const msg = this.repo.listPlanMessages(job.projectId).find((m) => m.id === job.input?.messageId);
      if (!msg) throw new HarnessError('Message not found.', 404, 'not-found');
      this.runChat(job, msg);
    } else throw new HarnessError('Not a planning job.', 400);
    return this.wait(jobId);
  }

  async wait(jobId: string): Promise<Job> {
    await this.running.get(jobId);
    return this.repo.getJob(jobId)!;
  }

  cancel(jobId: string): boolean {
    const ac = this.controllers.get(jobId);
    if (!ac) return false;
    ac.abort();
    return true;
  }

  private requireLlm(): LlmProvider {
    const l = this.llm();
    if (!l) throw new HarnessError('The AI model is not configured or not reachable, so this action cannot run. The engineering plan is unchanged.', 503, 'ai-unavailable');
    return l;
  }

  private mustProject(id: string): Project {
    const p = this.repo.getProject(id);
    if (!p) throw new HarnessError('Project not found.', 404, 'not-found');
    return p;
  }

  private addUsage(projectId: string, stats: CallStats) {
    const p = this.mustProject(projectId);
    const u = p.meta.usage;
    this.repo.updateProject(p.id, { meta: { ...p.meta, usage: { requests: u.requests + stats.requests, promptTokens: u.promptTokens + stats.tokens, completionTokens: u.completionTokens, cachedRequests: u.cachedRequests + stats.cached } } });
  }

  // ───────────── source design ─────────────

  /** The planning source is the latest EXPLICITLY APPROVED design version; drafts are never used. */
  approvedSource(projectId: string): { record: VersionRecord; approvedAt: string; fingerprint: string } | null {
    const approvals = this.repo.approvals(projectId);
    if (!approvals.length) return null;
    const a = approvals.reduce((x, y) => (y.version > x.version ? y : x));
    const record = this.repo.getVersion(projectId, a.version);
    return record ? { record, approvedAt: a.approvedAt, fingerprint: a.fingerprint } : null;
  }

  private designFor(doc: PlanDoc): DesignState {
    const v = this.repo.getVersion(doc.projectId, doc.source.designVersion);
    if (!v) throw new HarnessError('The approved design this plan was generated from is missing.', 409, 'conflict');
    return v.state;
  }

  /** Status overlay: approval state is derived from approvals, so every view of a version agrees. */
  private withStatus(doc: PlanDoc, approvals: PlanApproval[]): PlanDoc {
    const approved = approvals.some((a) => a.version === doc.planVersion);
    return { ...doc, status: approved ? (doc.validation.errors.length || doc.traceability.coverage?.status === 'needs-review' ? 'approved' : 'ready-for-jira-publishing') : 'draft' };
  }

  // ───────────── views ─────────────

  view(projectId: string): PlanView {
    const p = this.mustProject(projectId);
    const approvals = this.repo.approvals(projectId);
    const approvedVersions = approvals.map((a) => a.version).sort((a, b) => a - b);
    const src = this.approvedSource(projectId);
    const rec = this.repo.getPlan(projectId);
    const planApprovals = this.repo.planApprovals(projectId);
    const job = this.repo.activeJob(projectId);
    const lastJob = this.repo.latestJob(projectId, 'plan');
    const doc = rec ? this.withStatus(rec.doc, planApprovals) : null;
    const active = job && job.kind === 'plan' ? job : null;
    const status: PlanView['status'] = active ? 'generating' : doc ? doc.status : lastJob && ['failed', 'interrupted', 'cancelled'].includes(lastJob.status) && Object.keys(lastJob.checkpoint ?? {}).length ? 'incomplete' : 'not-started';
    return {
      projectId,
      title: p.title,
      design: { currentVersion: p.currentVersion, approvedVersion: src?.record.version ?? null, approvedAt: src?.approvedAt ?? null, draftNewer: !!src && p.currentVersion > src.record.version && !approvedVersions.includes(p.currentVersion), approvedVersions },
      plan: doc,
      info: rec ? (({ doc: _d, ...i }) => i)(rec) : null,
      versions: this.repo.listPlans(projectId),
      approvals: planApprovals,
      status,
      coverage: doc ? this.coverageView(doc) : null,
      newerApprovedDesign: doc && src && src.record.version > doc.source.designVersion ? src.record.version : null,
      messages: this.repo.listPlanMessages(projectId, 200),
      job,
      lastJob,
      recommendations: this.repo.getPlanMeta(projectId).recommendations,
      estimate: src ? estimatePlanUsage(src.record.state) : null,
    };
  }

  /** Open mandatory work. Older plans are checked by the rules on read only; their stored document never changes. */
  private coverageView(doc: PlanDoc): NonNullable<PlanView['coverage']> {
    const c = doc.traceability.coverage ?? evaluateCoverage(doc, this.designFor(doc));
    const epics = doc.initiative.children.filter((e) => c.openEpics.includes(e.ref));
    return {
      checked: !!doc.traceability.coverage,
      needsReview: c.status === 'needs-review',
      open: [...c.rows.filter((r) => c.openRequirements.includes(r.id)).map((r) => ({ id: r.id, statement: r.statement, gap: r.gap ?? '' })), ...epics.map((e) => ({ id: e.ref, statement: e.title, gap: 'No work item matches this epic\'s objective.' }))],
    };
  }

  getPlan(projectId: string, version?: number): PlanRecord {
    this.mustProject(projectId);
    const r = this.repo.getPlan(projectId, version);
    if (!r) throw new HarnessError(version ? `Engineering plan v${version} does not exist.` : 'No engineering plan has been generated yet.', 404, 'not-found');
    return { ...r, doc: this.withStatus(r.doc, this.repo.planApprovals(projectId)) };
  }

  /** The downloadable file: the same persisted document every view uses, formatted. No credentials or configuration. */
  exportJson(projectId: string, version?: number): { fileName: string; text: string } {
    const r = this.getPlan(projectId, version);
    return { fileName: planFileName(r.doc.source.product, r.version), text: `${JSON.stringify(r.doc, null, 2)}\n` };
  }

  // ───────────── generation ─────────────

  generate(projectId: string, opts: { regenerate?: boolean } = {}): Job {
    const p = this.mustProject(projectId);
    const src = this.approvedSource(projectId);
    if (!src) throw new HarnessError('Engineering planning needs an explicitly approved system design. Approve a design version in the Design Studio first.', 409, 'not-approved');
    if (this.repo.activeJob(projectId)) throw new HarnessError('The AI Architect is still working on a previous request.', 409, 'busy');
    const latest = this.repo.getPlan(projectId);
    if (latest && !opts.regenerate) throw new HarnessError(`Engineering plan v${latest.version} already exists. Ask the AI Architect to change it.`, 409, 'conflict');
    if (latest && opts.regenerate && latest.doc.source.designVersion >= src.record.version) throw new HarnessError(`The plan is already based on the latest approved design (v${src.record.version}).`, 409, 'conflict');
    this.requireLlm();
    const prev = this.repo.latestJob(projectId, 'plan');
    // Resume from checkpoints only when the previous attempt targeted the same approved design.
    const resumable = prev && prev.status !== 'succeeded' && prev.input?.mode !== 'repair' && prev.input?.baseVersion === src.record.version ? prev.checkpoint ?? {} : {};
    const job = this.newJob(projectId, 'plan', PLAN_STAGES, { baseVersion: src.record.version }, resumable);
    void p;
    this.runGeneration(job);
    return job;
  }

  resume(projectId: string): Job {
    const prev = this.repo.latestJob(projectId, 'plan');
    if (!prev || prev.status === 'succeeded') throw new HarnessError('There is no interrupted plan generation to resume.', 409, 'conflict');
    if (prev.input?.mode === 'repair') return this.repair(projectId);
    return this.generate(projectId, { regenerate: !!this.repo.getPlan(projectId) });
  }

  /** Plans only the missing work of the latest plan and saves the result as a new draft version. */
  repair(projectId: string): Job {
    this.mustProject(projectId);
    if (this.repo.activeJob(projectId)) throw new HarnessError('The AI Architect is still working on a previous request.', 409, 'busy');
    const latest = this.repo.getPlan(projectId);
    if (!latest) throw new HarnessError('Generate the engineering plan first.', 409, 'not-ready');
    const c = this.coverageView(latest.doc);
    if (c.checked && !c.needsReview) throw new HarnessError(`Engineering plan v${latest.version} has no open mandatory requirements to plan.`, 409, 'conflict');
    this.requireLlm();
    const prev = this.repo.latestJob(projectId, 'plan');
    const resumable = prev && prev.status !== 'succeeded' && prev.input?.mode === 'repair' && prev.input.baseVersion === latest.version ? prev.checkpoint ?? {} : {};
    const job = this.newJob(projectId, 'plan', REPAIR_STAGES, { baseVersion: latest.version, mode: 'repair' }, resumable);
    this.runGeneration(job);
    return job;
  }

  private runGeneration(job: Job) {
    this.launch(job, async (signal) => {
      const p = this.mustProject(job.projectId);
      const repairing = job.input?.mode === 'repair';
      const latest = this.repo.getPlan(p.id);
      const stats = newStats();
      const diagnostics = newDiagnostics();
      const cp = job.checkpoint ?? (job.checkpoint = {});
      const version = (latest?.version ?? 0) + 1;
      const usage = () => { job.usage = { requests: stats.requests, tokens: stats.tokens, cached: stats.cached }; job.diagnostics = diagnostics; };
      const stage = (id: string, status: 'running' | 'done' | 'skipped' | 'failed', detail?: string) => {
        let s = job.stages.find((x) => x.id === id);
        if (!s && id === REPAIR_STAGE.id) {
          // Shown only when missing work is actually being planned.
          s = { ...REPAIR_STAGE, status: 'pending' };
          job.stages.splice(job.stages.findIndex((x) => x.id === 'coverage') + 1, 0, s);
        }
        if (!s) return;
        s.status = status;
        if (detail !== undefined) s.detail = detail;
        if (status === 'running') { job.stage = id; job.detail = detail ?? s.label; }
        usage();
        this.saveJob(job);
      };
      try {
        const src = repairing ? null : this.approvedSource(p.id)!;
        const base = latest?.doc;
        const design = src ? src.record.state : this.designFor(base!);
        const team = statedTeam(p.prd);
        const ctx: PlanGenContext = {
          llm: this.requireLlm(),
          design,
          designVersion: src?.record.version ?? base!.source.designVersion,
          designApprovedAt: src?.approvedAt ?? base!.source.designApprovedAt,
          designFingerprint: src?.fingerprint ?? base!.source.designFingerprint,
          prd: { title: p.prd.title, fileName: p.prd.fileName },
          projectId: p.id,
          planId: latest?.planId ?? uid('plan'),
          planVersion: version,
          assumptions: base ? applyStatedTeam(base.assumptions, team) : planningDefaults(design, team),
          idCounters: { ...(base?.history.idCounters ?? {}) },
          retired: [...(base?.history.retired ?? []), ...(base && src ? allItems(base).map((i) => ({ ref: i.ref, uuid: i.uuid, type: i.type, title: i.title, action: 'removed' as const, version, into: [], reason: `Superseded by a plan regenerated from approved design v${src.record.version}.` })) : [])],
          signal,
          stats,
          diagnostics,
          progress: {
            stage,
            setEpics: (epics) => {
              const fixed = job.stages.filter((s) => !s.id.startsWith('items:'));
              const items = epics.map((e) => job.stages.find((s) => s.id === `items:${e.key}`) ?? { id: `items:${e.key}`, label: `Generating work items: ${trunc(e.title, 60)}`, status: 'pending' as const });
              const at = fixed.findIndex((s) => s.id === 'coverage');
              job.stages = [...fixed.slice(0, at), ...items, ...fixed.slice(at)];
              this.saveJob(job);
            },
          },
          checkpoint: {
            get: <T>(k: string) => cp[k] as T | undefined,
            set: (k, v) => {
              cp[k] = v;
              usage();
              this.saveJob(job);
            },
          },
        };
        const out = repairing ? await repairPlan(ctx, base!) : { doc: await generatePlan(ctx), added: [], modified: [] };
        const doc = out.doc;
        const cov = doc.traceability.coverage;
        const changes: PlanChange | null = repairing ? { request: 'Plan the missing engineering work', summary: `Planned missing work: ${out.added.length} item(s) added, ${out.modified.length} extended`, added: out.added, modified: out.modified, removed: [], notes: [], operations: ['add_item', 'update_item'] } : null;
        const rec: PlanRecord = { projectId: p.id, version, planId: doc.planId, createdAt: now(), kind: repairing ? 'modification' : 'initial', request: changes?.request ?? (latest ? `Regenerated from approved design v${src!.record.version}` : `Generated from approved design v${src!.record.version}`), summary: changes?.summary ?? `${doc.summary.counts.epic} epics, ${doc.summary.counts.story + doc.summary.counts.task + doc.summary.counts.bug} stories/tasks, ${doc.summary.storyPoints} SP`, sourceDesignVersion: doc.source.designVersion, changes, doc };
        if (!this.repo.commitPlan(rec, latest?.version ?? 0)) throw new HarnessError('Another engineering plan version was saved meanwhile; nothing was overwritten.', 409, 'conflict');
        this.addUsage(p.id, stats);
        this.repo.addPlanMessage({ id: uid('pmsg'), projectId: p.id, role: 'assistant', at: now(), kind: repairing ? 'change' : 'info', planVersion: repairing ? latest!.version : version, createdVersion: version, text: repairing ? repairText(rec, base!) : introText(doc), refs: out.added, meta: { model: this.llm()?.model, requests: stats.requests, tokens: stats.tokens, ...(repairing ? { added: out.added, modified: out.modified, removed: [] } : {}) } });
        // The version is saved either way; open mandatory work is reported on the job, in the chat and on the plan.
        job.status = 'succeeded';
        job.result = { version };
        job.detail = cov?.status === 'needs-review' ? `Saved as v${version}, but it needs review: ${cov.openRequirements.length} must-have requirement(s) and ${cov.openEpics.length} epic(s) still lack engineering work.` : undefined;
        usage();
        this.saveJob(job);
      } catch (e) {
        const what = repairing ? 'Planning the missing work' : 'Plan generation';
        const err = signal.aborted ? { code: 'cancelled', message: `${what} was cancelled. Completed stages are saved and can be resumed.` } : friendlyError(e);
        const running = job.stages.find((s) => s.status === 'running');
        if (running) running.status = 'failed';
        diagnostics.finalStatus = 'stopped';
        job.status = err.code === 'cancelled' ? 'cancelled' : 'failed';
        job.error = err;
        const pending = job.stages.filter((s) => s.status === 'pending' || s.status === 'failed').map((s) => s.label);
        job.detail = err.code === 'quota-exhausted' ? `${err.message} Completed stages are saved; resume when the allowance refills.` : err.message;
        if (pending.length && err.code !== 'cancelled') job.detail += ` Still to do: ${pending.slice(0, 4).join('; ')}${pending.length > 4 ? ` and ${pending.length - 4} more` : ''}.`;
        usage();
        this.saveJob(job);
        if (stats.requests) this.addUsage(p.id, stats);
        // A plan is already on screen during a repair, so the reason also goes to the conversation.
        if (repairing) this.repo.addPlanMessage({ id: uid('pmsg'), projectId: p.id, role: 'assistant', at: now(), kind: 'info', planVersion: latest!.version, text: `Planning the missing work stopped. ${job.detail} The engineering plan is unchanged (still v${latest!.version}); finished steps are kept and reused when you try again.` });
      }
      this.opts.onDiagnostics?.({ projectId: p.id, jobId: job.id, diagnostics });
    });
  }

  // ───────────── conversation ─────────────

  chat(projectId: string, text: string, opts: { clientId?: string; basePlanVersion?: number } = {}): { job: Job; message: PlanTurn; duplicate?: boolean } {
    this.mustProject(projectId);
    const t = String(text ?? '').trim();
    if (!t) throw new HarnessError('Empty message.');
    const clientId = opts.clientId ? String(opts.clientId).slice(0, 80) : undefined;
    if (clientId) {
      const prior = this.repo.listPlanMessages(projectId, 400).find((m) => m.role === 'user' && m.clientId === clientId);
      const priorJob = prior?.jobId ? this.repo.getJob(prior.jobId) : null;
      if (prior && priorJob) return { job: priorJob, message: prior, duplicate: true };
    }
    const plan = this.repo.getPlan(projectId);
    if (!plan) throw new HarnessError('Generate the engineering plan first.', 409, 'not-ready');
    if (this.repo.activeJob(projectId)) throw new HarnessError('The AI Architect is still working on the previous request.', 409, 'busy');
    if (opts.basePlanVersion && opts.basePlanVersion !== plan.version) throw new HarnessError(`The plan moved to v${plan.version} while you were viewing v${opts.basePlanVersion}. Reload to continue.`, 409, 'stale');
    this.requireLlm();
    const message: PlanTurn = { id: uid('pmsg'), projectId, role: 'user', at: now(), text: t.slice(0, 4000), planVersion: plan.version, clientId, refs: extractRefs(t) };
    const job = this.newJob(projectId, 'plan-chat', [{ id: 'think', label: 'Reviewing the engineering plan' }], { text: message.text, baseVersion: plan.version, messageId: message.id });
    message.jobId = job.id;
    this.repo.addPlanMessage(message);
    this.runChat(job, message);
    return { job, message };
  }

  retry(projectId: string, messageId: string): { job: Job; message: PlanTurn } {
    const msgs = this.repo.listPlanMessages(projectId, 400);
    const i = msgs.findIndex((m) => m.id === messageId && m.role === 'user');
    if (i < 0) throw new HarnessError('Message not found.', 404, 'not-found');
    if (this.repo.activeJob(projectId)) throw new HarnessError('The AI Architect is still working on the previous request.', 409, 'busy');
    const after = msgs.slice(i + 1);
    if (after.some((m) => m.role === 'user')) throw new HarnessError('Only the most recent message can be retried.', 409, 'not-retryable');
    const last = after[after.length - 1];
    if (!last || last.kind !== 'error' || last.meta?.retryable === false) throw new HarnessError('This message cannot be retried.', 409, 'not-retryable');
    const plan = this.repo.getPlan(projectId);
    if (!plan || msgs[i].planVersion !== plan.version) throw new HarnessError('The plan changed since this message; send it again.', 409, 'stale');
    this.requireLlm();
    const job = this.newJob(projectId, 'plan-chat', [{ id: 'think', label: 'Reviewing the engineering plan' }], { text: msgs[i].text, baseVersion: plan.version, messageId, retry: true });
    this.runChat(job, msgs[i]);
    return { job, message: msgs[i] };
  }

  private runChat(job: Job, userMsg: PlanTurn) {
    this.launch(job, async (signal) => {
      const projectId = job.projectId;
      const rec = this.repo.getPlan(projectId)!;
      const doc = rec.doc;
      const design = this.designFor(doc);
      const stats = newStats();
      let access: 'read' | 'write' = 'read';
      const reply = (r: Omit<PlanTurn, 'id' | 'projectId' | 'role' | 'at'>): PlanTurn => {
        const m: PlanTurn = { id: uid('pmsg'), projectId, role: 'assistant', at: now(), replyTo: userMsg.id, ...r, meta: { model: this.llm()?.model, requests: stats.requests, tokens: stats.tokens, access, ...r.meta } };
        this.repo.addPlanMessage(m);
        return m;
      };
      const setDetail = (d: string) => { job.stages[0].detail = d; job.detail = d; this.saveJob(job); };
      try {
        const text = userMsg.text;
        const meta = this.repo.getPlanMeta(projectId);
        const pending = meta.recommendations.filter((r) => r.status === 'pending' && r.planVersion === rec.version);
        const intent = classifyPlanIntent(text, pending.length > 0);
        this.opts.onIntent?.({ projectId, messageId: userMsg.id, intent: intent.intent, access: intent.access, reason: intent.reason, stage: 'plan' });
        const refs = resolveRefs(doc, extractRefs(text));
        const history = this.repo.listPlanMessages(projectId, 40).filter((m) => m.id !== userMsg.id);
        const approvedPlans = this.repo.planApprovals(projectId).map((a) => a.version);

        // Unknown references are reported, never guessed (no model call).
        if (refs.unknown.length) {
          reply({ kind: 'clarify', planVersion: rec.version, text: `I couldn't find ${refs.unknown.join(', ')} in engineering plan v${rec.version} of this project. ${refs.unknown.length > 1 ? 'They are' : 'It is'} not a current or past work item here, so I haven't ${intent.access === 'read' ? 'answered about' : 'changed'} anything. Click an ID in the backlog to insert an exact reference.`, meta: { intent: intent.intent } });
          return this.finish(job, stats, projectId);
        }

        if (intent.access === 'read' || (intent.access === 'approve' && !pending.length)) {
          if (intent.declines && pending.length) this.setRecs(projectId, (r) => (r.status === 'pending' ? { ...r, status: 'declined' } : r));
          setDetail('Reviewing the engineering plan…');
          const out = await runPlanRead({ llm: this.requireLlm(), doc, design, text, refs, history, approved: approvedPlans, projectId, signal, stats });
          const recIds = this.storeProposals(projectId, out.proposals, rec.version, userMsg.id);
          reply({ kind: 'answer', planVersion: rec.version, text: out.markdown, refs: extractRefs(out.markdown), meta: { intent: intent.intent, recommendationIds: recIds } });
          return this.finish(job, stats, projectId);
        }

        if (intent.access === 'clarify') {
          const id = this.storeProposals(projectId, [{ summary: trunc(text, 140), instruction: text }], rec.version, userMsg.id)[0];
          reply({ kind: 'clarify', planVersion: rec.version, text: `Should I update the engineering plan to reflect this? Reply **yes** to apply it as plan v${rec.version + 1}, or tell me more precisely what to change. Nothing has been changed yet.`, meta: { intent: intent.intent, recommendationIds: [id] } });
          return this.finish(job, stats, projectId);
        }

        // ── Write path ──
        let instruction = text;
        let recId: string | undefined;
        if (intent.access === 'approve') {
          const target = intent.option ? pending.find((r, i) => i + 1 === intent.option) : pending[pending.length - 1];
          if (!target || (pending.length > 1 && !intent.option)) {
            reply({ kind: 'clarify', planVersion: rec.version, text: `Which change should I apply?\n\n${pending.map((r, i) => `${i + 1}. ${r.summary}`).join('\n')}`, meta: { intent: intent.intent } });
            return this.finish(job, stats, projectId);
          }
          this.setRecs(projectId, (r) => (r.id === target.id ? { ...r, status: 'executing', consumedBy: userMsg.id } : r));
          instruction = target.instruction;
          recId = target.id;
        }
        access = 'write';
        const grant = this.gate.issue(intent, { projectId, messageId: userMsg.id, baseVersion: rec.version }, recId);
        if (!grant) throw new AuthorizationError('This change was not authorized by the user, so nothing was applied.');
        const instrRefs = recId ? resolveRefs(doc, extractRefs(instruction)) : refs;

        if (instrRefs.retired.length) {
          reply({ kind: 'clarify', planVersion: rec.version, text: `${instrRefs.retired.map((r) => `${r.ref} ("${trunc(r.title, 60)}") was ${r.action} in plan v${r.version}${r.into.length ? ` into ${r.into.join(', ')}` : ''}`).join('; ')}, so it can't be changed. Refer to the current item instead. The plan is unchanged (v${rec.version}).`, meta: { intent: intent.intent } });
          if (recId) this.setRecs(projectId, (r) => (r.id === recId ? { ...r, status: 'pending', consumedBy: undefined } : r));
          return this.finish(job, stats, projectId);
        }
        const conflicts = techConflicts([instruction], design);
        if (conflicts.length) {
          reply({ kind: 'conflict', planVersion: rec.version, text: conflictText(conflicts, doc), meta: { intent: intent.intent } });
          if (recId) this.setRecs(projectId, (r) => (r.id === recId ? { ...r, status: 'pending', consumedBy: undefined } : r));
          return this.finish(job, stats, projectId);
        }
        const parent = needsDeleteClarification(doc, instrRefs.active.map((i) => i.ref), instruction);
        if (parent && /\b(remove|delete|drop|discard|eliminate|get rid of)\b/i.test(instruction)) {
          reply({ kind: 'clarify', planVersion: rec.version, text: deleteQuestion(parent), meta: { intent: intent.intent } });
          return this.finish(job, stats, projectId);
        }

        setDetail('Working out the backlog changes…');
        const out = await runPlanWrite({ llm: this.requireLlm(), doc, design, text: instruction, refs: instrRefs, history, approved: approvedPlans, projectId, signal, stats });
        const v = out.value;
        if (v.action !== 'apply') {
          reply({ kind: v.action === 'conflict' ? 'conflict' : v.action === 'clarify' ? 'clarify' : 'answer', planVersion: rec.version, text: `${v.message}${v.action === 'none' ? '' : `\n\nThe plan is unchanged (v${rec.version}).`}`, meta: { intent: intent.intent } });
          if (recId) this.setRecs(projectId, (r) => (r.id === recId ? { ...r, status: 'pending', consumedBy: undefined } : r));
          return this.finish(job, stats, projectId);
        }
        const opConflicts = techConflicts(opTexts(v), design);
        if (opConflicts.length) {
          reply({ kind: 'conflict', planVersion: rec.version, text: conflictText(opConflicts, doc), meta: { intent: intent.intent } });
          return this.finish(job, stats, projectId);
        }
        const removedParents = v.operations.filter((o) => o.op === 'remove_item' && o.ref).map((o) => o.ref!.toUpperCase());
        const unclear = needsDeleteClarification(doc, removedParents, instruction);
        if (unclear) {
          reply({ kind: 'clarify', planVersion: rec.version, text: deleteQuestion(unclear), meta: { intent: intent.intent } });
          return this.finish(job, stats, projectId);
        }
        if (out.problems.length) throw new LlmError('invalid-output', `The proposed plan changes failed validation: ${out.problems.slice(0, 3).join(' ')}`);
        setDetail('Validating and recalculating the plan…');
        const next = dryRun(doc, design, v, instruction, rec.version + 1);
        if (next.problems.length) throw new LlmError('invalid-output', `The proposed plan changes failed validation: ${next.problems.slice(0, 3).join(' ')}`);
        const committed = this.commitChange(rec, next, instruction, userMsg.id, grant, v.operations.map((o) => o.op));
        if (recId) this.setRecs(projectId, (r) => (r.id === recId ? { ...r, status: 'applied' } : r.status === 'pending' ? { ...r, status: 'superseded' } : r));
        reply({ kind: 'change', planVersion: rec.version, createdVersion: committed.version, text: changeText(committed, rec.doc, v.message), refs: [...(committed.changes!.added), ...committed.changes!.modified], meta: { intent: intent.intent, added: committed.changes!.added, modified: committed.changes!.modified, removed: committed.changes!.removed } });
        return this.finish(job, stats, projectId);
      } catch (e) {
        const err = signal.aborted ? { code: 'cancelled', message: 'Request cancelled.' } : e instanceof AuthorizationError ? { code: e.code, message: e.message } : friendlyError(e);
        const recIdInFlight = this.repo.getPlanMeta(projectId).recommendations.find((r) => r.status === 'executing' && r.consumedBy === userMsg.id)?.id;
        if (recIdInFlight) this.setRecs(projectId, (r) => (r.id === recIdInFlight ? { ...r, status: 'pending', consumedBy: undefined } : r));
        const cur = this.repo.getPlan(projectId)?.version ?? rec.version;
        reply({ kind: 'error', planVersion: cur, text: failText(err, access, cur), meta: { errorCode: err.code, retryable: !NOT_RETRYABLE.has(err.code) } });
        job.status = err.code === 'cancelled' ? 'cancelled' : 'failed';
        job.error = err;
        job.usage = { requests: stats.requests, tokens: stats.tokens, cached: stats.cached };
        this.saveJob(job);
        if (stats.requests) this.addUsage(projectId, stats);
      }
    });
  }

  private finish(job: Job, stats: CallStats, projectId: string) {
    job.status = 'succeeded';
    job.detail = undefined;
    job.usage = { requests: stats.requests, tokens: stats.tokens, cached: stats.cached };
    this.saveJob(job);
    if (stats.requests) this.addUsage(projectId, stats);
  }

  /** Persistence boundary: authorization re-checked, duplicate execution refused, version committed atomically. */
  private commitChange(rec: PlanRecord, next: ReturnType<typeof dryRun>, request: string, messageId: string, grant: WriteGrant, ops: string[]): PlanRecord {
    const at = { projectId: rec.projectId, messageId, baseVersion: rec.version };
    this.gate.check(grant, at);
    if (this.repo.listPlans(rec.projectId).some((p) => p.changes?.sourceMessageId === messageId)) throw new AuthorizationError('This request was already applied; it cannot be applied twice.', 'duplicate');
    const doc = next.doc;
    doc.planVersion = rec.version + 1;
    doc.createdAt = now();
    doc.status = 'draft';
    doc.source = { ...doc.source, engineeringPlanFile: planFileName(doc.source.product, doc.planVersion) };
    const before = new Set(rec.doc.traceability.requirements.map((r) => r.id));
    const lost = doc.traceability.uncovered.filter((u) => before.has(u.id));
    const notes = [...next.result.notes, ...(lost.length ? [`No work item references ${lost.map((u) => u.id).join(', ')} any more: review whether this scope is covered elsewhere.`] : [])];
    const changes: PlanChange = { request: trunc(request, 400), summary: next.result.applied.join('; ') || 'Plan updated', added: next.result.added, modified: next.result.modified, removed: next.result.removed, notes, operations: ops, sourceMessageId: messageId };
    const out: PlanRecord = { projectId: rec.projectId, version: rec.version + 1, planId: rec.planId, createdAt: doc.createdAt, kind: 'modification', request: changes.request, summary: trunc(changes.summary, 200), sourceDesignVersion: rec.sourceDesignVersion, changes, doc };
    if (!this.gate.consume(grant)) throw new AuthorizationError('This request was already applied; it cannot be applied twice.', 'duplicate');
    if (!this.repo.commitPlan(out, rec.version)) throw new HarnessError('The plan changed while this request was running; nothing was overwritten. Please retry.', 409, 'stale');
    return out;
  }

  private setRecs(projectId: string, fn: (r: PlanRecommendation) => PlanRecommendation) {
    const m = this.repo.getPlanMeta(projectId);
    this.repo.setPlanMeta(projectId, { ...m, recommendations: m.recommendations.map(fn) });
  }

  private storeProposals(projectId: string, proposals: { summary: string; instruction: string }[], planVersion: number, messageId: string): string[] {
    if (!proposals.length) return [];
    const m = this.repo.getPlanMeta(projectId);
    const n = m.recommendations.length;
    const recs: PlanRecommendation[] = proposals.slice(0, 3).map((p, i) => ({ id: `PREC-${n + i + 1}`, summary: p.summary, instruction: p.instruction, planVersion, at: now(), status: 'pending', messageId }));
    this.repo.setPlanMeta(projectId, { ...m, recommendations: [...m.recommendations.map((r) => (r.status === 'pending' ? { ...r, status: 'superseded' as const } : r)), ...recs] });
    return recs.map((r) => r.id);
  }

  // ───────────── approval ─────────────

  approve(projectId: string, version: number, opts: { acknowledgeGaps?: boolean } = {}): PlanApproval {
    this.mustProject(projectId);
    const r = this.repo.getPlan(projectId, version);
    if (!r) throw new HarnessError(`Engineering plan v${version} does not exist.`, 404, 'not-found');
    if (this.repo.activeJob(projectId)) throw new HarnessError('Wait for the current AI request to finish before approving.', 409, 'busy');
    if (r.doc.validation.errors.length) throw new HarnessError('This plan version has validation errors and cannot be approved.', 409, 'invalid');
    const existing = this.repo.planApprovals(projectId).find((a) => a.version === version);
    if (existing) return existing;
    const cov = r.doc.traceability.coverage;
    const gaps = cov?.status === 'needs-review' ? [...cov.openRequirements, ...cov.openEpics] : [];
    if (gaps.length && !opts.acknowledgeGaps) throw new HarnessError(`Engineering plan v${version} needs review: ${gaps.slice(0, 8).join(', ')}${gaps.length > 8 ? '…' : ''} still lack engineering work. Plan the missing work, or approve with these gaps acknowledged.`, 409, 'incomplete');
    const a: PlanApproval = { projectId, version, approvedAt: now(), fingerprint: this.opts.hash(JSON.stringify(r.doc)) };
    this.repo.approvePlan(a);
    this.repo.addPlanMessage({ id: uid('pmsg'), projectId, role: 'assistant', at: now(), kind: 'info', planVersion: version, text: `**Engineering plan v${version} approved.** The approved snapshot is immutable (fingerprint \`${a.fingerprint.slice(0, 12)}\`) ${gaps.length ? `. It was approved with acknowledged gaps (${gaps.join(', ')}), so it is not marked ready for Jira publishing.` : 'and is ready for Jira publishing.'} Nothing was published. Further changes create a new draft version and never alter this snapshot.` });
    return a;
  }
}

// ───────────────────────── Reply texts ─────────────────────────

function introText(doc: PlanDoc): string {
  const s = doc.summary;
  const d = doc.schedule.delivery;
  return [
    `**Engineering plan v${doc.planVersion} generated** from approved system design **v${doc.source.designVersion}**.`,
    doc.generatedBy.mode === 'mock' ? '_Generated by the offline mock planner from scripted fixtures — no AI inference was used._' : '',
    `${s.counts.epic} epics · ${s.counts.story} stories · ${s.counts.task} tasks · ${s.counts.subtask} subtasks · ${s.storyPoints} SP · ${s.hours.low.toLocaleString('en-US')}–${s.hours.high.toLocaleString('en-US')} engineering hours.`,
    `With ${doc.assumptions.team.reduce((n, t) => n + t.count, 0)} engineers in ${doc.assumptions.sprintWeeks}-week sprints that is about **${d.sprintsExpected} sprints** (range ${d.sprintsLow}–${d.sprintsHigh}) — an estimate, not a commitment.`,
    reviewText(doc),
    doc.validation.warnings.length ? `${doc.validation.warnings.length} planning warning(s) to review (for example: ${trunc(doc.validation.warnings[0], 160)}).` : '',
    'Ask me about any work item (click an ID to reference it), or tell me what to change.',
  ].filter(Boolean).join('\n\n');
}

/** States open mandatory work plainly; empty when the checks found none. */
function reviewText(doc: PlanDoc): string {
  const c = doc.traceability.coverage;
  if (c?.status !== 'needs-review') return '';
  const rows = c.rows.filter((r) => c.openRequirements.includes(r.id));
  const list = [...rows.map((r) => `- **${r.id}** ${trunc(r.statement, 90)}: ${trunc(r.gap ?? '', 140)}`), ...c.openEpics.map((e) => `- **${e}** has no work item that matches its objective.`)];
  return `⚠️ **This plan needs review.** Engineering work is still missing after ${c.repairRounds} repair round(s):\n\n${list.slice(0, 12).join('\n')}${list.length > 12 ? `\n- and ${list.length - 12} more` : ''}\n\nThe rest of the plan is saved. Use **Plan missing work** to continue, or tell me what to add.`;
}

function repairText(rec: PlanRecord, before: PlanDoc): string {
  const c = rec.changes!;
  const d = rec.doc;
  const n = c.added.length + c.modified.length;
  return [
    n ? `**Engineering plan updated to v${rec.version}** with the missing engineering work. Existing items and their IDs are unchanged.` : `**Engineering plan v${rec.version} saved.** Coverage was checked, but no new work was planned.`,
    [c.added.length ? `Added: ${c.added.join(', ')}` : '', c.modified.length ? `Extended: ${c.modified.join(', ')}` : ''].filter(Boolean).join('\n'),
    `${before.summary.storyPoints} → ${d.summary.storyPoints} SP · ${before.schedule.delivery.sprintsExpected} → ${d.schedule.delivery.sprintsExpected} sprints expected.`,
    reviewText(d),
  ].filter(Boolean).join('\n\n');
}

function changeText(rec: PlanRecord, before: PlanDoc, lead: string): string {
  const c = rec.changes!;
  const a = rec.doc;
  const line = (label: string, xs: string[]) => (xs.length ? `${label}: ${xs.join(', ')}` : '');
  const delta = (x: number, y: number, unit: string) => (x === y ? `${y} ${unit}` : `${x} → ${y} ${unit}`);
  return [
    `**Engineering plan updated to v${rec.version}.**${lead ? ` ${trunc(lead, 240)}` : ''}`,
    [line('Added', c.added), line('Modified', c.modified), line('Removed', c.removed)].filter(Boolean).join('\n'),
    `Dependencies, effort estimates and the schedule were recalculated: ${delta(before.summary.storyPoints, a.summary.storyPoints, 'SP')} · ${delta(before.schedule.delivery.sprintsExpected, a.schedule.delivery.sprintsExpected, 'sprints')} expected.`,
    c.notes.length ? c.notes.map((n) => `- ${n}`).join('\n') : '',
  ].filter(Boolean).join('\n\n');
}

function conflictText(cs: ReturnType<typeof techConflicts>, doc: PlanDoc): string {
  const c = cs[0];
  return `I can't make that change within engineering planning: the approved system design **v${doc.source.designVersion}** uses **${c.approved.join(', ')}** for ${c.category.toLowerCase()} (${c.sources.join(', ')}), and ${c.requested} would contradict it. Engineering planning follows the approved design; it cannot change technology choices.\n\nIf ${c.requested} is the new direction, change it in the Design Studio and approve the new design version; the engineering plan can then be regenerated from it. The plan is unchanged (v${doc.planVersion}).`;
}

function deleteQuestion(parent: { ref: string; title: string; children: { type: string }[]; rollup: { storyPoints: number } }): string {
  const n = parent.children.length;
  const kinds = (['story', 'task', 'bug'] as const).map((t) => [t, parent.children.filter((c) => c.type === t).length] as const).filter(([, k]) => k).map(([t, k]) => `${k} ${t === 'story' ? (k > 1 ? 'stories' : 'story') : `${t}${k > 1 ? 's' : ''}`}`);
  return `${parent.ref} "${trunc(parent.title, 70)}" contains ${n} work item(s) (${kinds.join(', ')}; ${parent.rollup.storyPoints} SP). Should I remove the epic **and all of its items**, or move its items to another epic first (tell me which)? Nothing has been changed yet.`;
}

function failText(err: { code: string; message: string }, access: 'read' | 'write', version: number): string {
  const unchanged = `The engineering plan is unchanged (still v${version}).`;
  const lead = access === 'read' ? "I couldn't complete the answer this time." : "I couldn't complete the change this time.";
  switch (err.code) {
    case 'cancelled': return `Request cancelled. ${unchanged}`;
    case 'rate-limited': return `${lead} GroqCloud is rate-limiting requests (per-minute limit). ${unchanged} Please retry in a minute.`;
    case 'quota-exhausted': return `${err.message} ${unchanged} Retrying now would fail again; send the request once the allowance refills.`;
    case 'invalid-output': return `${lead} ${access === 'write' ? 'The proposed backlog changes failed validation, even after an automatic correction, so nothing was applied.' : 'The model did not return a usable answer.'} ${unchanged} Please retry or rephrase.`;
    case 'unauthorized': case 'duplicate': case 'stale': return `${err.message} ${unchanged}`;
    default: return `${lead} ${err.message} ${unchanged}`;
  }
}

export { indexPlan };
