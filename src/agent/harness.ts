import { parsePrd } from '../core/parse';
import type { PrdFormat } from '../core/types';
import { applyChange, CHANGE_STAGES, type ChangeInput } from './change';
import { LlmError, type LlmProvider } from './llm';
import { newStats, type CallStats } from './llmjson';
import { GENERATION_STAGES, generateDesign } from './pipeline';
import type { Approval, Job, ProjectRepo, VersionInfo } from './repo';
import type { ChatTurn, DesignState, Project, Recommendation, VersionChange, VersionRecord } from './schemas';
import { AuthorizationError, WriteGate, type WriteGrant } from './authorization';
import { classifyIntent, type IntentResult, type ReadIntent } from './intent';
import { trunc } from './prompts';
import { runReadOnlyTurn, runStudioTurn, type Proposal, type StudioOutcome } from './studio';

/**
 * Agent harness: owns application state and execution. The model proposes; the harness validates, executes
 * allowlisted operations, versions the design atomically, persists progress and recovers from interruptions.
 */

export class HarnessError extends Error {
  constructor(message: string, public readonly status = 400, public readonly code = 'bad-request') {
    super(message);
  }
}

export interface HarnessOptions {
  hash: (text: string) => string;
  /** Called whenever a job changes (for live status). */
  onJob?: (j: Job) => void;
  /** Hosted runtimes: hand an accepted job to a background worker instead of running it in this process. */
  enqueue?: (j: Job) => void;
  /** Called with the routing decision of each Studio turn (metadata only, never message content). */
  onIntent?: (e: { projectId: string; messageId: string; intent: string; access: string; reason: string; retry: boolean }) => void;
}

/** Honest progress labels for read-only turns: they describe what the request asks the model to do. */
const READ_STATUS: Record<string, string> = {
  FEASIBILITY_ANALYSIS: 'Evaluating feasibility against the requirements…',
  WHAT_IF_ANALYSIS: 'Exploring the what-if scenario…',
  ALTERNATIVE_COMPARISON: 'Comparing alternatives…',
  RECOMMENDATION: 'Working out recommendations…',
  ARCHITECTURE_REVIEW: 'Reviewing the architecture for risks…',
  EXPLANATION: 'Preparing your answer…',
  CLARIFICATION: 'Preparing your answer…',
  QUESTION: 'Preparing your answer…',
};

/** Failures that retrying cannot fix (or that must not be retried, like an exhausted daily allowance). */
const NOT_RETRYABLE = new Set(['auth', 'not-configured', 'model-unavailable', 'quota-exhausted', 'invalid-request', 'unauthorized', 'duplicate', 'stale', 'conflict', 'not-found', 'ai-unavailable']);

/** User-facing failure text: what happened, that the design is unchanged, and whether retrying helps. */
export function failureText(err: { code: string; message: string }, access: 'read' | 'write', version: number): string {
  const unchanged = `Your design is unchanged (still v${version}).`;
  const lead = access === 'read' ? "I couldn't complete the analysis this time." : "I couldn't complete the change this time.";
  switch (err.code) {
    case 'cancelled':
      return `Request cancelled. ${unchanged}`;
    case 'rate-limited':
      return `${lead} GroqCloud is rate-limiting requests at the moment (per-minute limit). ${unchanged} Please retry in a minute.`;
    case 'quota-exhausted':
      return `${err.message} ${unchanged}${access === 'write' ? ' Partial changes are never saved.' : ''} Retrying now would fail again; send the request once the allowance refills.`;
    case 'network':
      return `${lead} The local server could not reach GroqCloud (network interruption). ${unchanged} Please retry.`;
    case 'provider-unavailable':
      return `${lead} GroqCloud is temporarily unavailable. ${unchanged} Please retry shortly.`;
    case 'invalid-output':
      return `${lead} ${access === 'read' ? 'The model did not return a usable answer, even after an automatic retry.' : 'The model’s change plan failed validation, even after an automatic correction, so nothing was applied.'} ${unchanged} Please retry.`;
    case 'too-large':
      return `${lead} The request was too large for the model’s per-minute token limit. ${unchanged} Try a shorter question.`;
    case 'internal':
      return `${lead} An unexpected error occurred. ${unchanged} Please retry.`;
    default:
      return `${err.message} ${unchanged}`;
  }
}

export interface ProjectView {
  project: Omit<Project, 'prd'> & { prd: { title: string; fileName: string; format: string; charCount: number; sections: number; paragraphs: number } };
  version: VersionRecord | null;
  versions: VersionInfo[];
  messages: ChatTurn[];
  job: Job | null;
  lastJob: Job | null;
  approvals: Approval[];
}

const now = () => new Date().toISOString();
const uid = (p: string) => `${p}_${crypto.randomUUID().replace(/-/g, '').slice(0, 16)}`;

export function friendlyError(e: unknown): { code: string; message: string } {
  if (e instanceof LlmError) {
    const m: Record<string, string> = {
      auth: 'The AI provider rejected the API key (authentication failed). Check the server configuration.',
      'not-configured': 'No AI provider key is configured on the local server.',
      'model-unavailable': 'The configured AI model is not available to this account.',
      'quota-exhausted': e.message,
      'rate-limited': 'The AI provider is rate-limiting requests. Please try again shortly.',
      'provider-unavailable': 'The AI provider is temporarily unavailable. Please try again shortly.',
      network: 'The local server could not reach the AI provider (network interruption).',
      cancelled: 'Cancelled.',
      'too-large': 'The request was too large for the model’s per-minute token limit.',
      'invalid-output': 'The AI model returned output that failed validation, even after a correction attempt.',
      'invalid-request': 'The AI provider rejected the request.',
    };
    return { code: e.code, message: m[e.code] ?? e.message };
  }
  if (e instanceof HarnessError) return { code: e.code, message: e.message };
  return { code: 'internal', message: 'An unexpected error occurred. The previous valid design is unchanged.' };
}

export class Harness {
  private controllers = new Map<string, AbortController>();
  private gate: WriteGate = new WriteGate();
  private running = new Map<string, Promise<void>>();

  constructor(private readonly repo: ProjectRepo, private readonly llm: () => LlmProvider | null, private readonly opts: HarnessOptions) {}

  // ───────────── jobs ─────────────

  private saveJob(j: Job) {
    j.updatedAt = now();
    this.repo.saveJob(j);
    this.opts.onJob?.(j);
  }

  private newJob(projectId: string, kind: Job['kind'], stages: { id: string; label: string }[], input?: Job['input'], checkpoint?: Record<string, unknown>): Job {
    return { id: uid('job'), projectId, kind, status: 'queued', createdAt: now(), updatedAt: now(), stage: stages[0]?.id ?? '', stages: stages.map((s) => ({ ...s, status: 'pending' })), input, checkpoint, usage: { requests: 0, tokens: 0, cached: 0 } };
  }

  private stageFn(j: Job) {
    return (id: string, status: 'running' | 'done' | 'skipped' | 'failed', detail?: string) => {
      const s = j.stages.find((x) => x.id === id);
      if (!s) return;
      s.status = status;
      if (detail !== undefined) s.detail = detail;
      if (status === 'running') j.stage = id;
      j.detail = status === 'running' ? detail : j.detail;
      this.saveJob(j);
    };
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
    if (job.kind === 'generate') this.runGeneration(job);
    else if (job.kind === 'chat') {
      const msg = this.repo.listMessages(job.projectId).find((m) => m.id === job.input?.messageId);
      if (!msg) throw new HarnessError('Message not found.', 404, 'not-found');
      this.runChat(job, msg);
    } else throw new HarnessError('Not a design job.', 400);
    return this.wait(jobId);
  }

  /** For tests and scripts: wait for a job to finish. */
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
    if (!l) throw new HarnessError('The AI model is not configured or not reachable, so this action cannot run. Completed work is unchanged.', 503, 'ai-unavailable');
    return l;
  }

  private addUsage(p: Project, stats: CallStats) {
    const u = p.meta.usage;
    this.repo.updateProject(p.id, { meta: { ...p.meta, usage: { requests: u.requests + stats.requests, promptTokens: u.promptTokens + stats.tokens, completionTokens: u.completionTokens, cachedRequests: u.cachedRequests + stats.cached } } });
  }

  // ───────────── projects & generation ─────────────

  createProject(input: { text: string; fileName: string; format: PrdFormat; title?: string; sampleId?: string }): { project: Project; job: Job } {
    const text = String(input.text ?? '');
    if (text.trim().length < 200) throw new HarnessError('The document has too little text to analyse (minimum 200 characters). If it is a scanned PDF, export it with selectable text.', 400, 'invalid-document');
    const prd = parsePrd(text, { fileName: input.fileName || 'prd.md', format: input.format, title: input.title });
    const paragraphs = prd.sections.reduce((n, s) => n + s.paragraphs.length, 0);
    if (paragraphs < 3) throw new HarnessError('No usable paragraphs were found in the document.', 400, 'invalid-document');
    const project: Project = { id: uid('prj'), title: prd.title, createdAt: now(), updatedAt: now(), status: 'generating', currentVersion: 0, approvedVersion: null, prd, meta: { sampleId: input.sampleId, fileName: prd.fileName, format: prd.format, recommendations: [], usage: { requests: 0, promptTokens: 0, completionTokens: 0, cachedRequests: 0 } } };
    this.requireLlm();
    this.repo.createProject(project);
    const job = this.newJob(project.id, 'generate', GENERATION_STAGES);
    this.runGeneration(job);
    return { project, job };
  }

  resumeGeneration(projectId: string): Job {
    const p = this.mustProject(projectId);
    if (p.currentVersion > 0) throw new HarnessError('This project already has a design.', 409, 'conflict');
    if (this.repo.activeJob(projectId)) throw new HarnessError('Generation is already running.', 409, 'busy');
    this.requireLlm();
    const prev = this.repo.latestJob(projectId, 'generate');
    const job = this.newJob(projectId, 'generate', GENERATION_STAGES, undefined, prev?.checkpoint ?? {});
    this.repo.updateProject(projectId, { status: 'generating' });
    this.runGeneration(job);
    return job;
  }

  private runGeneration(job: Job) {
    const stage = this.stageFn(job);
    this.launch(job, async (signal) => {
      const p = this.mustProject(job.projectId);
      const stats = newStats();
      const cp = job.checkpoint ?? (job.checkpoint = {});
      try {
        const state = await generateDesign({
          llm: this.requireLlm(),
          prd: p.prd,
          projectId: p.id,
          signal,
          stats,
          progress: { stage },
          checkpoint: {
            get: <T>(k: string) => cp[k] as T | undefined,
            set: (k, v) => {
              cp[k] = v;
              job.usage = { requests: stats.requests, tokens: stats.tokens, cached: stats.cached };
              this.saveJob(job);
            },
          },
        });
        const rec: VersionRecord = { projectId: p.id, version: 1, parentVersion: null, createdAt: now(), kind: 'initial', request: 'Initial design generated from the PRD', summary: `Initial architecture: ${state.architecture.style} on ${state.architecture.platform.provider}`, changes: null, state, mode: 'ai' };
        if (!this.repo.commitVersion(rec, 0)) throw new HarnessError('A design version already exists for this project.', 409, 'conflict');
        const fresh = this.mustProject(p.id);
        this.repo.updateProject(p.id, { status: 'ready', title: state.analysis.productName || p.title });
        this.addUsage(fresh, stats);
        this.repo.addMessage({ id: uid('msg'), projectId: p.id, role: 'assistant', at: now(), kind: 'answer', version: 1, createdVersion: 1, text: introMessage(state), meta: { model: this.llm()?.model, requests: stats.requests, tokens: stats.tokens, latencyMs: stats.latencyMs, tools: ['generation-pipeline'] } });
        job.status = 'succeeded';
        job.result = { version: 1 };
        job.usage = { requests: stats.requests, tokens: stats.tokens, cached: stats.cached };
        job.detail = undefined;
        this.saveJob(job);
      } catch (e) {
        const err = friendlyError(e);
        const cancelled = err.code === 'cancelled';
        if (err.code === 'quota-exhausted') err.message += ' Completed stages are saved — use “Resume generation” once the allowance refills.';
        job.status = cancelled ? 'cancelled' : err.code === 'quota-exhausted' ? 'interrupted' : 'failed';
        job.error = err;
        job.usage = { requests: stats.requests, tokens: stats.tokens, cached: stats.cached };
        for (const s of job.stages) if (s.status === 'running') s.status = 'failed';
        this.saveJob(job);
        this.repo.updateProject(p.id, { status: cancelled || err.code === 'quota-exhausted' ? 'interrupted' : 'failed' });
        this.addUsage(this.mustProject(p.id), stats);
      }
    });
  }

  // ───────────── studio turns ─────────────

  /**
   * Accepts a user message. Idempotent per clientId: a repeated submission (double click, network retry) returns the
   * original message and job instead of creating another turn.
   */
  chat(projectId: string, text: string, context: ChatTurn['context'] = {}, baseVersion?: number, opts: { clientId?: string; apply?: string } = {}): { job: Job; message: ChatTurn; duplicate?: boolean } {
    const p = this.mustProject(projectId);
    const t = String(text ?? '').trim();
    if (!t) throw new HarnessError('Empty message.');
    const clientId = opts.clientId ? String(opts.clientId).slice(0, 80) : undefined;
    if (clientId) {
      const prior = this.repo.listMessages(projectId, 400).find((m) => m.role === 'user' && m.clientId === clientId);
      const priorJob = prior?.jobId ? this.repo.getJob(prior.jobId) : null;
      if (prior && priorJob) return { job: priorJob, message: prior, duplicate: true };
    }
    if (p.currentVersion < 1) throw new HarnessError('The design is not ready yet.', 409, 'not-ready');
    if (this.repo.activeJob(projectId)) throw new HarnessError('The AI Architect is still working on the previous request.', 409, 'busy');
    if (baseVersion && baseVersion !== p.currentVersion) throw new HarnessError(`The design moved to v${p.currentVersion} while you were viewing v${baseVersion}. Reload to continue.`, 409, 'stale');
    let apply: string | undefined;
    if (opts.apply) {
      const rec = p.meta.recommendations.find((r) => r.id === String(opts.apply));
      if (!rec) throw new HarnessError('That recommendation does not exist in this project.', 404, 'not-found');
      if (rec.status !== 'pending') throw new HarnessError(rec.status === 'applied' || rec.status === 'executing' ? 'That recommendation has already been applied.' : `That recommendation is no longer pending (${rec.status}).`, 409, rec.status === 'applied' || rec.status === 'executing' ? 'duplicate' : 'stale');
      apply = rec.id;
    }
    this.requireLlm();
    const ctx = { sectionId: context?.sectionId?.slice(0, 80), selection: context?.selection?.slice(0, 2000) };
    const message: ChatTurn = { id: uid('msg'), projectId, role: 'user', at: now(), text: t.slice(0, 4000), version: p.currentVersion, context: ctx, clientId, meta: apply ? { apply } : undefined };
    const job = this.newJob(projectId, 'chat', [{ id: 'think', label: 'Reviewing your architecture' }], { text: message.text, context: ctx, baseVersion: p.currentVersion, messageId: message.id });
    message.jobId = job.id;
    this.repo.addMessage(message);
    this.runChat(job, message);
    return { job, message };
  }

  /**
   * Re-runs the latest user message after a failed reply, without adding another user message. Authorization is
   * re-derived from that message exactly as before; a retry never grants anything the message did not.
   */
  retry(projectId: string, messageId: string): { job: Job; message: ChatTurn } {
    const p = this.mustProject(projectId);
    const msgs = this.repo.listMessages(projectId, 400);
    const i = msgs.findIndex((m) => m.id === messageId && m.role === 'user');
    if (i < 0) throw new HarnessError('Message not found.', 404, 'not-found');
    if (this.repo.activeJob(projectId)) throw new HarnessError('The AI Architect is still working on the previous request.', 409, 'busy');
    const after = msgs.slice(i + 1);
    if (after.some((m) => m.role === 'user')) throw new HarnessError('Only the most recent message can be retried.', 409, 'not-retryable');
    const last = after[after.length - 1];
    if (!last || last.kind !== 'error') throw new HarnessError('This message already has a reply.', 409, 'not-retryable');
    if (last.meta?.retryable === false) throw new HarnessError('This failure cannot be fixed by retrying (see the message).', 409, 'not-retryable');
    const msg = msgs[i];
    if (msg.version !== p.currentVersion) throw new HarnessError(`The design moved to v${p.currentVersion} since this message; send it again to continue.`, 409, 'stale');
    this.requireLlm();
    const job = this.newJob(projectId, 'chat', [{ id: 'think', label: 'Reviewing your architecture' }], { text: msg.text, context: msg.context, baseVersion: p.currentVersion, messageId: msg.id, retry: true });
    this.runChat(job, msg);
    return { job, message: msg };
  }

  /** Atomically claims a pending recommendation for one user message (single-threaded: no await between read and write). */
  private claimRecommendation(projectId: string, recId: string, messageId: string): boolean {
    const p = this.mustProject(projectId);
    const rec = p.meta.recommendations.find((r) => r.id === recId);
    if (!rec || rec.status !== 'pending') return false;
    this.repo.updateProject(projectId, { meta: { ...p.meta, recommendations: p.meta.recommendations.map((r) => (r.id === recId ? { ...r, status: 'executing' as const, consumedBy: messageId } : r)) } });
    return true;
  }

  private setRecommendations(projectId: string, fn: (r: Recommendation) => Recommendation) {
    const p = this.mustProject(projectId);
    this.repo.updateProject(projectId, { meta: { ...p.meta, recommendations: p.meta.recommendations.map(fn) } });
  }

  private storeProposals(projectId: string, proposals: Proposal[], o: { version: number; messageId: string; sourceMessageId: string; objective: string; origin: 'ai' | 'user'; constraints: string[] }): string[] {
    if (!proposals.length) return [];
    const p = this.mustProject(projectId);
    const n = p.meta.recommendations.length;
    const recs: Recommendation[] = proposals.map((x, i) => ({ id: `REC-${n + i + 1}`, summary: x.summary, instruction: x.instruction, version: o.version, at: now(), status: 'pending', messageId: o.messageId, sourceMessageId: o.sourceMessageId, objective: o.objective.slice(0, 240), group: `G-${o.messageId}`, option: proposals.length > 1 ? i + 1 : undefined, origin: o.origin, constraints: o.constraints }));
    this.repo.updateProject(projectId, { meta: { ...p.meta, recommendations: [...p.meta.recommendations.map((r) => (r.status === 'pending' ? { ...r, status: 'superseded' as const } : r)), ...recs] } });
    return recs.map((r) => r.id);
  }

  private runChat(job: Job, userMsg: ChatTurn) {
    const stage = this.stageFn(job);
    this.launch(job, async (signal) => {
      const p = this.mustProject(job.projectId);
      const cur = this.repo.getVersion(p.id, p.currentVersion)!;
      const stats = newStats();
      let access: 'read' | 'write' = 'read';
      let intentName = 'QUESTION';
      let claimed: string | null = null;
      const replyId = uid('msg');
      const reply = (r: Omit<ChatTurn, 'id' | 'projectId' | 'role' | 'at'>) => {
        const m: ChatTurn = { id: replyId, projectId: p.id, role: 'assistant', at: now(), replyTo: userMsg.id, ...r, meta: { model: this.llm()?.model, requests: stats.requests, tokens: stats.tokens, latencyMs: stats.latencyMs, intent: intentName, access, ...r.meta } };
        this.repo.addMessage(m);
        return m;
      };
      const constraints = cur.state.constraints.map((c) => `${c.category}: ${c.value}`);
      try {
        // Conversation before this message (a retry ignores its own earlier failed replies).
        const all = this.repo.listMessages(p.id, 60);
        const idx = all.findIndex((m) => m.id === userMsg.id);
        const history = (idx >= 0 ? all.slice(0, idx) : all.filter((m) => m.id !== userMsg.id)).filter((m) => m.kind !== 'error');
        const lastAssistant = [...history].reverse().find((m) => m.role === 'assistant');
        const pending = p.meta.recommendations.filter((r) => r.status === 'pending');
        const route: IntentResult = userMsg.meta?.apply ? { intent: 'APPROVED_RECOMMENDATION', access: 'approve', reason: 'apply-action' } : classifyIntent(userMsg.text, { hasPending: pending.length > 0 });
        intentName = route.intent;
        this.opts.onIntent?.({ projectId: p.id, messageId: userMsg.id, intent: route.intent, access: route.access, reason: route.reason, retry: !!job.input?.retry });
        const base = { llm: this.requireLlm(), projectId: p.id, projectTitle: p.title, prd: p.prd, state: cur.state, version: cur.version, approvedVersion: p.approvedVersion, history, recommendations: p.meta.recommendations, text: userMsg.text, context: userMsg.context, signal, stats };
        const done = (m: ChatTurn) => {
          job.status = 'succeeded';
          job.result = { messageId: m.id, version: m.createdVersion };
        };
        const clarify = (text: string, recommendationIds: string[] = []) => {
          stage('think', 'done', 'Asked a clarifying question');
          done(reply({ text, kind: 'clarify', version: cur.version, meta: { tools: [], recommendationIds } }));
        };

        // ── READ-ONLY: no write capability exists on this path. ──
        if (route.access === 'read') {
          if (route.declines) {
            const anchored = new Set(lastAssistant?.meta?.recommendationIds ?? []);
            this.setRecommendations(p.id, (r) => (r.status === 'pending' && anchored.has(r.id) ? { ...r, status: 'declined' } : r));
          }
          stage('think', 'running', READ_STATUS[route.intent] ?? READ_STATUS.QUESTION);
          const outcome = await runReadOnlyTurn({ ...base, recommendations: this.mustProject(p.id).meta.recommendations, intent: route.intent as ReadIntent, onRetry: () => stage('think', 'running', 'Retrying the response…') });
          const ids = this.storeProposals(p.id, outcome.proposals, { version: cur.version, messageId: replyId, sourceMessageId: userMsg.id, objective: userMsg.text, origin: 'ai', constraints });
          stage('think', 'done', 'Answered · no changes made');
          done(reply({ text: outcome.markdown, kind: 'answer', version: cur.version, meta: { tools: outcome.tools, recommendationIds: ids, recommendationId: ids[0] } }));
          return;
        }

        // ── CLARIFY: deterministic, no model call. ──
        if (route.access === 'clarify') {
          if (route.reason === 'statement-needs-confirmation') {
            const ids = this.storeProposals(p.id, [{ summary: trunc(userMsg.text, 140), instruction: userMsg.text }], { version: cur.version, messageId: replyId, sourceMessageId: userMsg.id, objective: userMsg.text, origin: 'user', constraints });
            return clarify(`Noted. Do you want me to update the design (v${cur.version}) to reflect this now? That re-plans the affected components, decisions, sections and diagrams and saves a new version. Reply **“Yes, go ahead”** to apply it, or tell me more first.`, ids);
          }
          return clarify("There's no pending recommendation for me to apply right now, so I haven't changed anything. Tell me what you'd like to change, or ask a question first.");
        }

        // ── APPROVAL of a pending proposal: resolve exactly one current, relevant proposal. ──
        let grant: WriteGrant | null = null;
        let approved: Recommendation | null = null;
        if (route.access === 'approve') {
          const fresh = this.mustProject(p.id).meta.recommendations;
          let candidates: Recommendation[];
          if (userMsg.meta?.apply) candidates = fresh.filter((r) => r.id === userMsg.meta!.apply);
          else {
            const anchored = new Set(lastAssistant?.meta?.recommendationIds ?? []);
            candidates = fresh.filter((r) => r.status === 'pending' && anchored.has(r.id));
            const open = fresh.filter((r) => r.status === 'pending');
            if (!candidates.length && open.length) {
              // The proposal is not in the immediately preceding reply: confirm which one is meant instead of guessing.
              const latest = open[open.length - 1];
              const group = open.filter((r) => r.group === latest.group);
              return clarify(group.length > 1 ? `Which earlier recommendation should I apply?\n\n${group.map((r, i) => `${r.option ?? i + 1}. ${r.summary}`).join('\n')}\n\nReply with the option, e.g. “Apply option 1”.` : `Just to confirm — do you want me to apply the earlier recommendation **“${latest.summary}”** (proposed for v${latest.version})? Reply “Yes, go ahead” to apply it.`, group.map((r) => r.id));
            }
            if (!candidates.length) {
              if (!route.refersToRecommendation) return clarify("There's no pending recommendation for me to apply right now, so I haven't changed anything. Tell me what you'd like to change.");
              candidates = [];
            }
          }
          if (candidates.length > 1 && !route.option) return clarify(`There are ${candidates.length} options — which one should I apply?\n\n${candidates.map((r, i) => `${r.option ?? i + 1}. ${r.summary}`).join('\n')}\n\nReply with the option, e.g. “Apply option 2”.`, candidates.map((r) => r.id));
          if (candidates.length) {
            const pick = route.option ? candidates.find((r, i) => (r.option ?? i + 1) === route.option) : candidates[0];
            if (!pick) return clarify(`I proposed ${candidates.length} option(s); which one did you mean?\n\n${candidates.map((r, i) => `${r.option ?? i + 1}. ${r.summary}`).join('\n')}`, candidates.map((r) => r.id));
            if (pick.status !== 'pending') {
              stage('think', 'done', 'Nothing to apply');
              return done(reply({ text: pick.status === 'applied' || pick.status === 'executing' ? `That recommendation has already been applied${pick.status === 'applied' ? '' : ' (in progress)'} — I won't apply it twice. The design is v${cur.version}.` : `That recommendation is no longer pending (${pick.status}), so nothing was changed. The design is still v${cur.version}.`, kind: 'answer', version: cur.version, meta: { tools: [] } }));
            }
            if (pick.version !== cur.version) {
              this.setRecommendations(p.id, (r) => (r.id === pick.id ? { ...r, status: 'stale' } : r));
              return clarify(`That recommendation was made for **v${pick.version}**, but the design is now **v${cur.version}**, so I won't apply it without re-checking it against the current design. Ask me to re-assess it for v${cur.version} if you still want it.`);
            }
            if (!this.claimRecommendation(p.id, pick.id, userMsg.id)) {
              stage('think', 'done', 'Nothing to apply');
              return done(reply({ text: `That recommendation is already being applied or was applied — I won't apply it twice. The design is v${this.mustProject(p.id).currentVersion}.`, kind: 'answer', version: cur.version, meta: { tools: [] } }));
            }
            claimed = pick.id;
            approved = pick;
            grant = this.gate.issue(route, { projectId: p.id, messageId: userMsg.id, baseVersion: cur.version }, pick.id);
          } else {
            // "Implement your previous recommendation" with no structured proposal on record: an explicit instruction;
            // the model resolves it from the conversation on the write path.
            grant = this.gate.issue({ access: 'write' }, { projectId: p.id, messageId: userMsg.id, baseVersion: cur.version });
          }
        } else {
          grant = this.gate.issue(route, { projectId: p.id, messageId: userMsg.id, baseVersion: cur.version });
        }
        if (!grant) throw new HarnessError('This request was not authorized to change the design.', 403, 'unauthorized');
        access = 'write';

        let outcome: StudioOutcome;
        if (approved && approved.origin !== 'user') {
          // An approved AI recommendation already carries a complete instruction: no extra model call to re-plan intent.
          stage('think', 'done', `Applying: ${trunc(approved.summary, 80)}`);
          outcome = { kind: 'change', input: { instruction: approved.instruction, userMessage: `${approved.summary} (approved: “${trunc(userMsg.text, 120)}”)`, assumptionUpdates: [], constraintUpdates: [], explain: !!route.explain }, tools: ['approved-recommendation'] };
        } else {
          stage('think', 'running', 'Planning the change');
          const text = approved ? `${approved.instruction}\n\n(The user confirmed: apply this to the design now.)` : userMsg.text;
          outcome = await runStudioTurn({ ...base, text, recommendations: this.mustProject(p.id).meta.recommendations, onTool: (n) => stage('think', 'running', `Using ${n.replace(/_/g, ' ')}`), onRetry: () => stage('think', 'running', 'Retrying the response…') });
          stage('think', 'done', outcome.kind === 'change' ? 'Modification planned' : outcome.kind === 'answer' ? 'Answered' : outcome.kind);
        }
        let msg: ChatTurn;
        if (outcome.kind === 'answer') {
          access = 'read';
          const ids = this.storeProposals(p.id, outcome.proposals, { version: cur.version, messageId: replyId, sourceMessageId: userMsg.id, objective: userMsg.text, origin: 'ai', constraints });
          msg = reply({ text: outcome.markdown, kind: 'answer', version: cur.version, meta: { tools: outcome.tools, recommendationIds: ids, recommendationId: ids[0] } });
        } else if (outcome.kind === 'clarify') {
          access = 'read';
          msg = reply({ text: outcome.question, kind: 'clarify', version: cur.version, meta: { tools: outcome.tools } });
        } else if (outcome.kind === 'restore') {
          this.gate.check(grant, { projectId: p.id, messageId: userMsg.id, baseVersion: this.mustProject(p.id).currentVersion });
          if (!this.gate.consume(grant)) throw new AuthorizationError('This request was already applied.', 'duplicate');
          const v = this.restoreInternal(p.id, outcome.version, 'restore', userMsg.text, userMsg.id);
          msg = reply({ text: `Restored the design from **v${outcome.version}** as **v${v.version}**. Nothing was deleted; v${cur.version} remains in the history.`, kind: 'restore', version: cur.version, createdVersion: v.version, meta: { tools: outcome.tools } });
        } else {
          job.stages.push(...CHANGE_STAGES.map((s) => ({ ...s, status: 'pending' as const })));
          this.saveJob(job);
          msg = await this.executeChange(job, p, cur, outcome.input, stats, signal, outcome.tools, reply, grant, userMsg.id);
        }
        if (claimed) {
          const applied = msg.kind === 'change' && !!msg.createdVersion;
          this.setRecommendations(p.id, (r) => (r.id === claimed ? { ...r, status: applied ? 'applied' : 'pending', consumedBy: applied ? userMsg.id : undefined } : r));
          claimed = null;
        }
        done(msg);
      } catch (e) {
        if (claimed) this.setRecommendations(p.id, (r) => (r.id === claimed && r.status === 'executing' && r.consumedBy === userMsg.id ? { ...r, status: 'pending', consumedBy: undefined } : r));
        const err = e instanceof AuthorizationError ? { code: e.code, message: e.message } : friendlyError(e);
        const retryable = !NOT_RETRYABLE.has(err.code);
        reply({ text: failureText(err, access, cur.version), kind: 'error', version: cur.version, meta: { errorCode: err.code, retryable } });
        job.status = err.code === 'cancelled' ? 'cancelled' : 'failed';
        job.error = err;
        for (const s of job.stages) if (s.status === 'running') s.status = 'failed';
      } finally {
        job.usage = { requests: stats.requests, tokens: stats.tokens, cached: stats.cached };
        job.detail = undefined;
        this.saveJob(job);
        this.addUsage(this.mustProject(p.id), stats);
      }
    });
  }

  private async executeChange(job: Job, p: Project, cur: VersionRecord, input: ChangeInput, stats: CallStats, signal: AbortSignal, tools: string[], reply: (r: Omit<ChatTurn, 'id' | 'projectId' | 'role' | 'at'>) => ChatTurn, grant: WriteGrant, messageId: string): Promise<ChatTurn> {
    // Authorization boundary 1: before any change work starts.
    this.gate.check(grant, { projectId: p.id, messageId, baseVersion: cur.version });
    const stage = this.stageFn(job);
    const outcome = await applyChange({ llm: this.requireLlm(), projectId: p.id, signal, stats, progress: stage }, cur.state, cur.version + 1, input);
    if (outcome.kind === 'conflict') {
      stage('save', 'skipped', 'Not applied');
      const text = [`**Not applied — conflicts with a mandatory requirement.** ${outcome.explanation}`, outcome.requirementIds.length ? `Requirements: ${outcome.requirementIds.join(', ')}` : '', outcome.alternatives.length ? `**Viable alternatives**\n${outcome.alternatives.map((a) => `- ${a}`).join('\n')}` : '', `The design is unchanged (v${cur.version}).`].filter(Boolean).join('\n\n');
      return reply({ text, kind: 'conflict', version: cur.version, meta: { tools } });
    }
    if (outcome.kind === 'noop') {
      stage('save', 'skipped', 'No changes needed');
      return reply({ text: `${outcome.message}\n\nNo new version was created (still v${cur.version}).`, kind: 'answer', version: cur.version, meta: { tools } });
    }
    stage('save', 'running');
    if (signal.aborted) throw new LlmError('cancelled', 'The request was cancelled.');
    // Authorization boundary 2: at persistence. Re-check, refuse a second version for the same message (also across
    // restarts, via the stored source message id), then consume the grant and commit atomically.
    this.gate.check(grant, { projectId: p.id, messageId, baseVersion: this.mustProject(p.id).currentVersion });
    if (this.repo.listVersions(p.id).some((v) => v.changes?.sourceMessageId === messageId)) throw new AuthorizationError('This request was already applied; it cannot be applied twice.', 'duplicate');
    if (!this.gate.consume(grant)) throw new AuthorizationError('This request was already applied; it cannot be applied twice.', 'duplicate');
    const changes = { ...outcome.changes, sourceMessageId: messageId };
    const rec: VersionRecord = { projectId: p.id, version: cur.version + 1, parentVersion: cur.version, createdAt: now(), kind: 'modification', request: input.userMessage, summary: changes.summary, changes, state: outcome.state, mode: 'ai' };
    if (!this.repo.commitVersion(rec, cur.version)) throw new HarnessError(`The design changed while this request was running, so nothing was applied. Please repeat the request against the latest version.`, 409, 'stale');
    stage('save', 'done', `Saved as v${rec.version}`);
    // Other proposals were made against the previous version; they are superseded by the new one.
    this.setRecommendations(p.id, (r) => (r.status === 'pending' ? { ...r, status: 'superseded' } : r));
    return reply({ text: changeMessage(rec.version, changes, outcome.state, input.explain), kind: 'change', version: cur.version, createdVersion: rec.version, meta: { tools } });
  }

  // ───────────── versions (deterministic, no model calls) ─────────────

  private restoreInternal(projectId: string, version: number, kind: 'restore' | 'undo', request: string, sourceMessageId?: string): VersionRecord {
    const p = this.mustProject(projectId);
    const target = this.repo.getVersion(projectId, version);
    if (!target) throw new HarnessError(`Version ${version} does not exist.`, 404, 'not-found');
    const cur = this.repo.getVersion(projectId, p.currentVersion)!;
    if (JSON.stringify(target.state) === JSON.stringify(cur.state)) throw new HarnessError(`The current design is already identical to v${version}.`, 409, 'noop');
    const rec: VersionRecord = { projectId, version: p.currentVersion + 1, parentVersion: p.currentVersion, createdAt: now(), kind, request, summary: `${kind === 'undo' ? 'Undo' : 'Restore'}: content of v${version}`, changes: { request, summary: `Restored content of v${version}`, componentsChanged: [], decisionsChanged: [], sectionsChanged: [], assumptionsChanged: [], constraintsChanged: [], reasons: [], validationWarnings: target.state.validation.warnings, sourceMessageId }, state: target.state, mode: 'restore' };
    if (!this.repo.commitVersion(rec, p.currentVersion)) throw new HarnessError('The design changed concurrently; please retry.', 409, 'stale');
    return rec;
  }

  restore(projectId: string, version: number): VersionRecord {
    if (this.repo.activeJob(projectId)) throw new HarnessError('Wait for the current AI request to finish.', 409, 'busy');
    const rec = this.restoreInternal(projectId, version, 'restore', `Restore v${version}`);
    this.repo.addMessage({ id: uid('msg'), projectId, role: 'assistant', at: now(), kind: 'restore', version: rec.version - 1, createdVersion: rec.version, text: `Restored the design from **v${version}** as **v${rec.version}**. History is kept.` });
    return rec;
  }

  undo(projectId: string): VersionRecord {
    const p = this.mustProject(projectId);
    if (this.repo.activeJob(projectId)) throw new HarnessError('Wait for the current AI request to finish.', 409, 'busy');
    const cur = this.repo.getVersion(projectId, p.currentVersion);
    if (!cur || cur.parentVersion === null) throw new HarnessError('There is no earlier version to undo to.', 409, 'noop');
    const rec = this.restoreInternal(projectId, cur.parentVersion, 'undo', `Undo v${cur.version}`);
    this.repo.addMessage({ id: uid('msg'), projectId, role: 'assistant', at: now(), kind: 'restore', version: cur.version, createdVersion: rec.version, text: `Undid v${cur.version}: the design is back to the content of v${cur.parentVersion}, saved as **v${rec.version}**.` });
    return rec;
  }

  approve(projectId: string, version: number): Approval {
    const p = this.mustProject(projectId);
    const v = this.repo.getVersion(projectId, version);
    if (!v) throw new HarnessError(`Version ${version} does not exist.`, 404, 'not-found');
    if (this.repo.activeJob(projectId)) throw new HarnessError('Wait for the current AI request to finish before approving.', 409, 'busy');
    const existing = this.repo.approvals(projectId).find((a) => a.version === version);
    if (existing) return existing;
    const a: Approval = { projectId, version, approvedAt: now(), fingerprint: this.opts.hash(JSON.stringify(v.state)) };
    this.repo.approve(a);
    this.repo.addMessage({ id: uid('msg'), projectId, role: 'assistant', at: now(), kind: 'restore', version, text: `**v${version} approved.** The approved snapshot is immutable (fingerprint \`${a.fingerprint.slice(0, 12)}\`). You can keep editing: further changes create new draft versions without altering it.` });
    void p;
    return a;
  }

  // ───────────── views ─────────────

  private mustProject(id: string): Project {
    const p = this.repo.getProject(id);
    if (!p) throw new HarnessError('Project not found.', 404, 'not-found');
    return p;
  }

  view(projectId: string, version?: number): ProjectView {
    const p = this.mustProject(projectId);
    const v = version ?? p.currentVersion;
    const rec = v > 0 ? this.repo.getVersion(projectId, v) : null;
    if (version && !rec) throw new HarnessError(`Version ${version} does not exist.`, 404, 'not-found');
    const { prd, ...rest } = p;
    return {
      project: { ...rest, prd: { title: prd.title, fileName: prd.fileName, format: prd.format, charCount: prd.charCount, sections: prd.sections.length, paragraphs: prd.sections.reduce((n, s) => n + s.paragraphs.length, 0) } },
      version: rec,
      versions: this.repo.listVersions(projectId),
      messages: this.repo.listMessages(projectId, 200),
      job: this.repo.activeJob(projectId),
      lastJob: this.repo.latestJob(projectId),
      approvals: this.repo.approvals(projectId),
    };
  }

  getVersion(projectId: string, version: number): VersionRecord {
    this.mustProject(projectId);
    const v = this.repo.getVersion(projectId, version);
    if (!v) throw new HarnessError(`Version ${version} does not exist.`, 404, 'not-found');
    return v;
  }
}

function introMessage(s: DesignState): string {
  const low = s.assumptions.filter((a) => a.basis === 'assumption');
  return [
    `I analysed **${s.analysis.productName}** and drafted **v1**: ${s.architecture.style} on ${s.architecture.platform.provider}, ${s.architecture.components.length} components and ${s.decisions.length} architecture decisions, from ${s.requirements.length} cited requirements.`,
    low.length ? `The PRD does not state ${low.slice(0, 4).map((a) => a.label.toLowerCase()).join(', ')}${low.length > 4 ? ' and other figures' : ''}, so I assumed them (see section 6). Tell me real numbers and I will recalculate.` : '',
    s.validation.warnings.length ? `Validation raised ${s.validation.warnings.length} warning(s); they are listed in the version details.` : '',
    'Ask me why anything was chosen, explore what-ifs, or tell me what to change — changes are applied as new versions you can undo.',
  ].filter(Boolean).join('\n\n');
}

export function changeMessage(version: number, c: VersionChange, s: DesignState, explain: boolean): string {
  const reasonFor = (name: string, tech?: string) => c.reasons.find((r) => r.subject.toLowerCase().includes(name.toLowerCase()) || (tech && r.to.toLowerCase().includes(tech.toLowerCase())));
  const lines: string[] = [`**Applied as v${version}** — ${c.summary}`];
  if (c.constraintsChanged.length) lines.push(`**Organizational constraints:** ${c.constraintsChanged.map((x) => `${x.category}: ${x.to ?? 'removed'}`).join('; ')}`);
  if (c.assumptionsChanged.length) lines.push(`**Assumptions:** ${c.assumptionsChanged.map((a) => `\`${a.key}\` ${a.from ?? '—'} → ${a.to}`).join('; ')} — capacity recalculated.`);
  if (c.componentsChanged.length) {
    lines.push(
      `**Components (${c.componentsChanged.length})**\n${c.componentsChanged
        .slice(0, 16)
        .map((x) => {
          const why = explain ? reasonFor(x.name, x.to) : undefined;
          const what = x.action === 'added' ? `added — ${x.to}` : x.action === 'removed' ? `removed (was ${x.from})` : x.from !== x.to ? `${x.from} → ${x.to}` : 'updated';
          return `- ${x.name}: ${what}${why ? ` — ${why.reason}` : ''}`;
        })
        .join('\n')}`,
    );
  }
  if (c.decisionsChanged.length) lines.push(`**Decisions:** ${c.decisionsChanged.map((d) => `${d.id} ${d.title}${d.from && d.from !== d.to ? ` (${d.from} → ${d.to})` : ''}`).join('; ')}`);
  if (explain && c.reasons.length) lines.push(`**Why**\n${c.reasons.map((r) => `- **${r.subject}** (${r.from} → ${r.to}): ${r.reason}`).join('\n')}`);
  if (c.sectionsChanged.length) lines.push(`**Sections updated (${c.sectionsChanged.length}):** ${c.sectionsChanged.map((x) => x.title).join(', ')}`);
  lines.push(`**Diagrams:** ${s.diagrams.length} regenerated from the revised model.`);
  lines.push(c.validationWarnings.length ? `**Validation warnings:**\n${c.validationWarnings.slice(0, 6).map((w) => `- ${w}`).join('\n')}` : '**Validation:** passed — references are consistent and no retired technology remains in the active design.');
  return lines.join('\n\n');
}
