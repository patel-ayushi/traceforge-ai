import type { ChatMessage, DesignSection, EngineMode, EngineeringPlan, PrdDocument, PrdFormat, PublishState, Revision, RunStage, RunSummary } from '../core/types';
import { MAX_PRD_CHARS, parsePrd } from '../core/parse';
import { analyzePrd } from '../core/requirements';
import { PatchError, applyChange, buildRevision, compareVersions, initialInputs, manualEdit, restoreVersion, sectionsFor } from '../core/studio';
import { suggestQuestions } from '../core/conversation';
import { buildPlan, recompute, traceGraph, withoutCoveringItems, correctiveItem } from '../core/coverage';
import { sectionsToMarkdown } from '../core/document';
import { describeStack } from '../core/architect';
import { hash, nowIso, stableHash, uid } from '../core/util';
import type { LlmClient } from '../core/ai';
import { aiExtractRequirements, answerQuestion, interpret } from '../core/ai';
import type { Store } from './store';
import { deleteLarge, getLarge, putLarge } from './store';
import type { JiraApi } from './jira';
import { PublishBlocked, detectHierarchy, listProjects, newPublishState, publishStep, retryFailed } from './jira';
import { designPdf } from './pdf';

/**
 * Application service: every user-facing operation, independent of the hosting platform.
 * Forge resolvers call it with a KVS-backed store, the Forge LLM and an asUser() Jira client.
 * The local preview calls it with an in-memory store and the simulated Jira (clearly labelled in the UI).
 */

export interface User {
  accountId: string;
  displayName?: string;
}

export interface Deps {
  store: Store;
  llm: LlmClient | null;
  jira: () => JiraApi;
  user: User;
  /** Text describing why AI is off, shown to users (honest fallback labelling). */
  aiStatus?: string;
}

export interface RevisionInfo {
  version: number;
  createdAt: string;
  author: Revision['author'];
  summary: string;
  mode: EngineMode;
  request?: string;
  changedSections: { id: string; title: string }[];
  conflicts: string[];
}

export interface Approval {
  version: number;
  approvedAt: string;
  approvedBy: string;
  contentHash: string;
  projectKey: string;
}

export interface GapTest {
  obligationId: string;
  statement: string;
  removed: { id: string; title: string; jiraKey?: string }[];
  removedItems: EngineeringPlan['items'];
  beforePercent: number;
  afterPercent: number;
  correctiveId?: string;
  correctedPercent?: number;
  at: string;
}

export interface AiJob {
  status: 'queued' | 'running' | 'done' | 'failed' | 'skipped';
  added?: number;
  rejected?: number;
  message?: string;
  at: string;
}

export interface RunView {
  summary: RunSummary;
  prd: PrdDocument;
  revision: Revision;
  sections: DesignSection[];
  history: RevisionInfo[];
  chat: ChatMessage[];
  suggestions: string[];
  plan: EngineeringPlan | null;
  publish: PublishState | null;
  approval: Approval | null;
  gapTest: GapTest | null;
  ai: AiJob | null;
  aiAvailable: boolean;
  aiStatus: string;
  simulatedJira: boolean;
}

const K = {
  summary: (owner: string, id: string) => `runs:${hash(owner)}:${id}`,
  prd: (id: string) => `run:${id}:prd`,
  rev: (id: string, v: number) => `run:${id}:rev:${v}`,
  revLock: (id: string, v: number) => `run:${id}:revlock:${v}`,
  history: (id: string) => `run:${id}:history`,
  chat: (id: string) => `run:${id}:chat`,
  plan: (id: string) => `run:${id}:plan`,
  publish: (id: string) => `run:${id}:publish`,
  approval: (id: string) => `run:${id}:approval`,
  approveLock: (id: string) => `run:${id}:approvelock`,
  file: (id: string) => `run:${id}:file`,
  gap: (id: string) => `run:${id}:gaptest`,
  ai: (id: string) => `run:${id}:ai`,
  issue: (key: string) => `issue:${key}`,
};

export class ServiceError extends Error {
  constructor(message: string, public readonly code: 'not-found' | 'forbidden' | 'invalid' | 'conflict' | 'blocked' = 'invalid', public readonly detail: string[] = []) {
    super(message);
  }
}

const MAX_FILE_B64 = 5_500_000; // ~4 MB original file
const MAX_CHAT = 300;

export function bytesToB64(bytes: Uint8Array): string {
  let s = '';
  for (let i = 0; i < bytes.length; i += 0x8000) s += String.fromCharCode(...bytes.subarray(i, i + 0x8000));
  return btoa(s);
}

export function b64ToBytes(b64: string): Uint8Array {
  const s = atob(b64);
  const out = new Uint8Array(s.length);
  for (let i = 0; i < s.length; i++) out[i] = s.charCodeAt(i);
  return out;
}

export class TraceForgeService {
  constructor(private readonly d: Deps) {}

  get aiAvailable(): boolean {
    return !!this.d.llm;
  }

  // ───────────── runs ─────────────

  async listRuns(): Promise<RunSummary[]> {
    const rows = await this.d.store.list<RunSummary>(`runs:${hash(this.d.user.accountId)}:`, 200);
    return rows.map((r) => r.value).filter((r) => r.owner === this.d.user.accountId).sort((a, b) => (a.updatedAt < b.updatedAt ? 1 : -1));
  }

  private async summary(runId: string): Promise<RunSummary> {
    if (!/^[A-Za-z0-9_-]{4,64}$/.test(runId)) throw new ServiceError('Invalid run id.');
    const s = await this.d.store.get<RunSummary>(K.summary(this.d.user.accountId, runId));
    if (!s) throw new ServiceError('This design run no longer exists.', 'not-found');
    if (s.owner !== this.d.user.accountId) throw new ServiceError('This design run belongs to another user.', 'forbidden');
    return s;
  }

  private async touch(s: RunSummary, patch: Partial<RunSummary>): Promise<RunSummary> {
    const next = { ...s, ...patch, updatedAt: nowIso() };
    await this.d.store.set(K.summary(s.owner, s.id), next);
    return next;
  }

  async createRun(input: { text: string; fileName: string; format: PrdFormat; title?: string; sampleId?: string; confluencePageId?: string; file?: { b64: string; mime: string } }): Promise<{ runId: string }> {
    const text = String(input.text ?? '');
    if (text.trim().length < 200) throw new ServiceError('The document has too little text to analyse (minimum 200 characters). Scanned PDFs without a text layer are not supported.');
    if (text.length > MAX_PRD_CHARS) throw new ServiceError(`The document is too large (${text.length.toLocaleString('en-US')} characters; limit ${MAX_PRD_CHARS.toLocaleString('en-US')}).`);
    if (input.file && input.file.b64.length > MAX_FILE_B64) input.file = undefined; // keep extracted text only; noted at attachment time
    const prd = parsePrd(text, { fileName: String(input.fileName || 'prd.md').slice(0, 200), format: input.format, title: input.title?.slice(0, 200), sampleId: input.sampleId, confluencePageId: input.confluencePageId });
    const analysis = analyzePrd(prd);
    const runId = uid('r').replace(/[^A-Za-z0-9_-]/g, '');
    const inputs = initialInputs(analysis.requirements, analysis.issues);
    const { revision } = buildRevision(prd, inputs, 1, 'system', 'Initial design generated from the PRD', null, 'deterministic');
    const at = nowIso();
    const summary: RunSummary = { id: runId, title: prd.title, createdAt: at, updatedAt: at, stage: 'designing', currentVersion: 1, owner: this.d.user.accountId, mode: 'deterministic' };
    await putLarge(this.d.store, K.prd(runId), prd);
    await this.saveRevision(runId, revision);
    if (input.file) await putLarge(this.d.store, K.file(runId), { name: prd.fileName, mime: input.file.mime, b64: input.file.b64 });
    await this.d.store.set(K.ai(runId), { status: this.d.llm ? 'queued' : 'skipped', message: this.d.llm ? undefined : this.d.aiStatus ?? 'AI is not available; deterministic analysis only.', at } satisfies AiJob);
    await putLarge(this.d.store, K.chat(runId), [
      { id: uid('m'), role: 'assistant', at, kind: 'answer', version: 1, mode: 'deterministic', text: `I analysed “${prd.title}” and drafted design v1: ${analysis.requirements.length} requirements, ${analysis.issues.length} issue${analysis.issues.length === 1 ? '' : 's'} to review, ${revision.model.decisions.length} architecture decisions. Ask me why anything was chosen, or tell me what to change — changes apply directly and every one is a new version you can undo.` },
    ] satisfies ChatMessage[]);
    await this.d.store.set(K.summary(this.d.user.accountId, runId), summary);
    return { runId };
  }

  async deleteRun(runId: string): Promise<void> {
    const s = await this.summary(runId);
    for (let v = 1; v <= s.currentVersion; v++) {
      await deleteLarge(this.d.store, K.rev(runId, v));
      await this.d.store.delete(K.revLock(runId, v));
    }
    for (const k of [K.prd, K.chat, K.plan, K.publish, K.file, K.gap, K.history]) await deleteLarge(this.d.store, k(runId));
    for (const k of [K.approval, K.approveLock, K.ai]) await this.d.store.delete(k(runId));
    await this.d.store.delete(K.summary(this.d.user.accountId, runId));
  }

  private async saveRevision(runId: string, rev: Revision): Promise<void> {
    if (!(await this.d.store.setIfAbsent(K.revLock(runId, rev.version), nowIso()))) throw new ServiceError('The design was changed in another window. Reload to see the latest version.', 'conflict');
    await putLarge(this.d.store, K.rev(runId, rev.version), rev);
    const history = (await getLarge<RevisionInfo[]>(this.d.store, K.history(runId))) ?? [];
    history.push({ version: rev.version, createdAt: rev.createdAt, author: rev.author, summary: rev.summary, mode: rev.mode, request: rev.changes?.request, changedSections: rev.changes?.changedSections ?? [], conflicts: rev.changes?.conflicts ?? [] });
    await putLarge(this.d.store, K.history(runId), history);
  }

  async revision(runId: string, version?: number): Promise<Revision> {
    const s = await this.summary(runId);
    const v = version ?? s.currentVersion;
    const r = await getLarge<Revision>(this.d.store, K.rev(runId, v));
    if (!r) throw new ServiceError(`Version ${v} not found.`, 'not-found');
    return r;
  }

  private async prd(runId: string): Promise<PrdDocument> {
    const p = await getLarge<PrdDocument>(this.d.store, K.prd(runId));
    if (!p) throw new ServiceError('PRD missing for this run.', 'not-found');
    return p;
  }

  async getRun(runId: string): Promise<RunView> {
    const summary = await this.summary(runId);
    const [prd, revision, history, chat, plan, publish, approval, gapTest, ai] = await Promise.all([
      this.prd(runId),
      getLarge<Revision>(this.d.store, K.rev(runId, summary.currentVersion)),
      getLarge<RevisionInfo[]>(this.d.store, K.history(runId)),
      getLarge<ChatMessage[]>(this.d.store, K.chat(runId)),
      getLarge<EngineeringPlan>(this.d.store, K.plan(runId)),
      getLarge<PublishState>(this.d.store, K.publish(runId)),
      this.d.store.get<Approval>(K.approval(runId)),
      getLarge<GapTest>(this.d.store, K.gap(runId)),
      this.d.store.get<AiJob>(K.ai(runId)),
    ]);
    if (!revision) throw new ServiceError('Current version missing.', 'not-found');
    return {
      summary, prd, revision, sections: sectionsFor(prd, revision), history: history ?? [], chat: chat ?? [], suggestions: suggestQuestions(revision),
      plan: plan ?? null, publish: publish ?? null, approval: approval ?? null, gapTest: gapTest ?? null, ai: ai ?? null,
      aiAvailable: !!this.d.llm, aiStatus: this.d.llm ? `AI: ${this.d.llm.name}` : this.d.aiStatus ?? 'Deterministic engine (AI unavailable)', simulatedJira: this.d.jira().simulated,
    };
  }

  async versionView(runId: string, version: number): Promise<{ revision: Revision; sections: DesignSection[] }> {
    await this.summary(runId);
    const prd = await this.prd(runId);
    const revision = await this.revision(runId, version);
    return { revision, sections: sectionsFor(prd, revision) };
  }

  // ───────────── AI enrichment (runs in the async queue consumer on Forge) ─────────────

  async enrich(runId: string): Promise<AiJob> {
    const s = await this.summary(runId);
    if (!this.d.llm) {
      const job: AiJob = { status: 'skipped', message: this.d.aiStatus ?? 'AI unavailable', at: nowIso() };
      await this.d.store.set(K.ai(runId), job);
      return job;
    }
    await this.d.store.set(K.ai(runId), { status: 'running', at: nowIso() } satisfies AiJob);
    try {
      const prd = await this.prd(runId);
      const cur = await this.revision(runId);
      const res = await aiExtractRequirements(this.d.llm, prd, cur.inputs.requirements);
      if (res.added > 0 && s.stage === 'designing') {
        const latest = await this.summary(runId);
        const base = await this.revision(runId, latest.currentVersion);
        const known = new Set(base.inputs.requirements.map((r) => r.id));
        const additions = res.requirements.filter((r) => !known.has(r.id) && r.provenance === 'inferred');
        const inputs = { ...structuredClone(base.inputs), requirements: [...base.inputs.requirements, ...additions] };
        const built = buildRevision(prd, inputs, base.version + 1, 'ai', '', null, 'ai');
        built.revision.changes = { request: 'AI requirements review', operations: [], changedSections: built.sections.filter((x) => base.sectionHashes[x.id] !== x.hash).map((x) => ({ id: x.id, title: x.title })), decisionChanges: [], capacityChanges: [], conflicts: [], notes: additions.map((a) => `${a.id} (AI-inferred, cites ${a.sources.map((x) => x.paragraphId).join(', ')}): ${a.statement}`) };
        built.revision.summary = `AI review added ${additions.length} cited requirement${additions.length === 1 ? '' : 's'} (labelled AI-inferred)`;
        await this.saveRevision(runId, built.revision);
        await this.touch(latest, { currentVersion: built.revision.version, mode: 'ai' });
        await this.appendChat(runId, [{ id: uid('m'), role: 'assistant', at: nowIso(), kind: 'change', version: built.revision.version, mode: 'ai', text: `${built.revision.summary}. Each cites the PRD paragraph it came from; ${res.rejected} uncited suggestion${res.rejected === 1 ? ' was' : 's were'} discarded.`, refs: additions.map((a) => a.id) }]);
      }
      const job: AiJob = { status: 'done', added: res.added, rejected: res.rejected, at: nowIso() };
      await this.d.store.set(K.ai(runId), job);
      return job;
    } catch (e) {
      const job: AiJob = { status: 'failed', message: `AI review unavailable (${(e as Error).message.slice(0, 160)}); the deterministic analysis stands.`, at: nowIso() };
      await this.d.store.set(K.ai(runId), job);
      return job;
    }
  }

  // ───────────── conversation ─────────────

  private async appendChat(runId: string, msgs: ChatMessage[]): Promise<ChatMessage[]> {
    const chat = (await getLarge<ChatMessage[]>(this.d.store, K.chat(runId))) ?? [];
    chat.push(...msgs);
    const trimmed = chat.slice(-MAX_CHAT);
    await putLarge(this.d.store, K.chat(runId), trimmed);
    return trimmed;
  }

  async chat(runId: string, text: string, context: ChatMessage['context'] = {}): Promise<{ messages: ChatMessage[]; changedVersion?: number }> {
    const s = await this.summary(runId);
    const t = String(text ?? '').trim().slice(0, 4000);
    if (!t) throw new ServiceError('Empty message.');
    const ctx = { sectionId: context?.sectionId?.slice(0, 80), selection: context?.selection?.slice(0, 2000) };
    const userMsg: ChatMessage = { id: uid('m'), role: 'user', text: t, at: nowIso(), context: ctx, version: s.currentVersion };
    const current = await this.revision(runId, s.currentVersion);
    const intent = await interpret(this.d.llm, t, current);
    let reply: ChatMessage;
    let changedVersion: number | undefined;
    if (intent.kind === 'question') {
      const a = await answerQuestion(this.d.llm, t, current, ctx);
      reply = { id: uid('m'), role: 'assistant', at: nowIso(), ...a, text: a.fallbackReason ? `${a.text}\n\n_${a.fallbackReason}_` : a.text };
      delete (reply as { fallbackReason?: string }).fallbackReason;
    } else if (intent.kind === 'clarify') {
      reply = { id: uid('m'), role: 'assistant', at: nowIso(), kind: 'clarify', text: intent.question, mode: intent.mode, version: s.currentVersion };
    } else if (s.stage !== 'designing') {
      reply = { id: uid('m'), role: 'assistant', at: nowIso(), kind: 'error', text: `Design v${s.approvedVersion ?? s.currentVersion} is ${s.stage === 'rejected' ? 'rejected' : 'approved and frozen'}, so it can no longer be modified. Questions are still welcome.`, version: s.currentVersion };
    } else {
      try {
        const prd = await this.prd(runId);
        const { revision } = applyChange({ runId, prd, revisions: [current] }, intent.ops, t, intent.mode);
        await this.saveRevision(runId, revision);
        await this.touch(s, { currentVersion: revision.version });
        changedVersion = revision.version;
        const c = revision.changes!;
        const lines = [`Applied as v${revision.version}: ${revision.summary}.`];
        if (c.decisionChanges.length) lines.push(...c.decisionChanges.map((d) => `• ${d.id} ${d.title}: ${d.from} → ${d.to}`));
        if (c.capacityChanges.length) lines.push(...c.capacityChanges.slice(0, 4).map((x) => `• ${x.label}: ${x.from.toLocaleString('en-US')} → ${x.to.toLocaleString('en-US')} ${x.unit}`));
        if (c.conflicts.length) lines.push(...c.conflicts.map((x) => `⚠ Conflict with a mandatory requirement: ${x}`));
        lines.push(...c.notes.slice(0, 6).map((n) => `• ${n}`));
        reply = { id: uid('m'), role: 'assistant', at: nowIso(), kind: 'change', text: lines.join('\n'), version: revision.version, mode: intent.mode, refs: c.changedSections.map((x) => x.id) };
      } catch (e) {
        if (!(e instanceof PatchError)) throw e;
        reply = { id: uid('m'), role: 'assistant', at: nowIso(), kind: e.clarify ? 'clarify' : 'answer', text: e.message, version: s.currentVersion, mode: intent.mode };
      }
    }
    await this.appendChat(runId, [userMsg, reply]);
    return { messages: [userMsg, reply], changedVersion };
  }

  async undo(runId: string): Promise<{ version: number }> {
    const s = await this.summary(runId);
    if (s.currentVersion < 2) throw new ServiceError('There is no earlier version to return to.');
    return this.restore(runId, s.currentVersion - 1, 'Undo last change');
  }

  async restore(runId: string, version: number, reason = `Restore v${version}`): Promise<{ version: number }> {
    const s = await this.summary(runId);
    if (s.stage !== 'designing') throw new ServiceError('The design is frozen.', 'conflict');
    const prd = await this.prd(runId);
    const [target, current] = await Promise.all([this.revision(runId, version), this.revision(runId, s.currentVersion)]);
    const { revision } = restoreVersion({ runId, prd, revisions: [target, current] }, version, current.mode, reason);
    await this.saveRevision(runId, revision);
    await this.touch(s, { currentVersion: revision.version });
    await this.appendChat(runId, [{ id: uid('m'), role: 'assistant', at: nowIso(), kind: 'change', version: revision.version, text: `${reason}: created v${revision.version} with the inputs of v${version} (${revision.changes?.changedSections.length ?? 0} sections changed). Nothing was deleted; every version remains in history.`, refs: revision.changes?.changedSections.map((x) => x.id) }]);
    return { version: revision.version };
  }

  async compare(runId: string, a: number, b: number) {
    await this.summary(runId);
    const prd = await this.prd(runId);
    const [ra, rb] = await Promise.all([this.revision(runId, a), this.revision(runId, b)]);
    return { a, b, sections: compareVersions(prd, ra, rb), decisions: rb.model.decisions.filter((d) => ra.model.decisions.find((x) => x.id === d.id)?.chosen !== d.chosen).map((d) => { const prev = ra.model.decisions.find((x) => x.id === d.id); const lbl = (dec: typeof d | undefined, id?: string) => dec?.alternatives.find((a) => a.option === id)?.label ?? id ?? '—'; return { id: d.id, title: d.title, from: lbl(prev, prev?.chosen), to: lbl(d, d.chosen) }; }) };
  }

  async editSection(runId: string, sectionId: string, text: string | null): Promise<{ version: number }> {
    const s = await this.summary(runId);
    if (s.stage !== 'designing') throw new ServiceError('The design is frozen.', 'conflict');
    const prd = await this.prd(runId);
    const current = await this.revision(runId, s.currentVersion);
    if (!(sectionId in current.sectionHashes)) throw new ServiceError('Unknown section.');
    const { revision } = manualEdit({ runId, prd, revisions: [current] }, sectionId, text, current.mode);
    await this.saveRevision(runId, revision);
    await this.touch(s, { currentVersion: revision.version });
    return { version: revision.version };
  }

  // ───────────── approval ─────────────

  async approvalSummary(runId: string) {
    const s = await this.summary(runId);
    const rev = await this.revision(runId, s.currentVersion);
    const plan = buildPlan(runId, rev.version, rev.model, rev.inputs.requirements);
    const m = rev.model;
    return {
      version: rev.version,
      systemName: m.systemName,
      stack: describeStack(m),
      decisions: m.decisions.length,
      conflicts: m.decisions.filter((d) => d.status === 'conflict').map((d) => `${d.id}: ${d.conflict}`),
      openIssues: rev.inputs.issues.map((i) => ({ id: i.id, severity: i.severity, description: i.description })),
      lowConfidenceAssumptions: m.assumptions.filter((a) => a.confidence === 'low' && a.provenance !== 'user').map((a) => `${a.id} ${a.label}: ${a.value}${a.unit ? (a.unit === '%' ? '%' : ` ${a.unit}`) : ''}`),
      cost: m.cost.reduce((acc, c) => ({ low: acc.low + c.monthlyUsd.low, high: acc.high + c.monthlyUsd.high }), { low: 0, high: 0 }),
      risks: m.risks.filter((r) => r.severity === 'high' || r.severity === 'critical').map((r) => `${r.id}: ${r.title}`),
      manualSections: Object.keys(rev.inputs.manualEdits),
      planPreview: { totals: plan.totals, coverage: plan.coverage.overall, iterations: plan.coverage.iterations, obligations: plan.obligations.length },
      simulatedJira: this.d.jira().simulated,
    };
  }

  async projects() {
    return listProjects(this.d.jira());
  }

  async checkProject(projectKey: string) {
    const key = String(projectKey ?? '').toUpperCase();
    if (!/^[A-Z][A-Z0-9_]{0,19}$/.test(key)) throw new ServiceError('Enter a valid Jira project key.');
    try {
      const det = await detectHierarchy(this.d.jira(), key);
      return { ok: det.hierarchy.unsupportedRequiredFields.length === 0, projectKey: key, projectName: det.projectName, hierarchy: det.hierarchy, permissions: det.permissions };
    } catch (e) {
      if (e instanceof PublishBlocked) return { ok: false, projectKey: key, error: e.message, detail: e.detail };
      throw e;
    }
  }

  /**
   * Approve Design & Create Jira Plan. Idempotent: a second call (double click, retry, another tab) returns the
   * existing approval and never re-freezes, re-plans or re-creates anything.
   */
  async approve(runId: string, input: { version: number; projectKey: string }): Promise<{ approval: Approval; plan: EngineeringPlan; publish: PublishState; alreadyApproved: boolean }> {
    const s = await this.summary(runId);
    const key = String(input.projectKey ?? '').toUpperCase();
    if (!/^[A-Z][A-Z0-9_]{0,19}$/.test(key)) throw new ServiceError('Choose a Jira project.');
    const existing = await this.d.store.get<Approval>(K.approval(runId));
    if (existing) {
      const plan = (await getLarge<EngineeringPlan>(this.d.store, K.plan(runId)))!;
      const publish = (await getLarge<PublishState>(this.d.store, K.publish(runId)))!;
      return { approval: existing, plan, publish, alreadyApproved: true };
    }
    if (s.stage !== 'designing') throw new ServiceError(`This run is ${s.stage}.`, 'conflict');
    if (input.version !== s.currentVersion) throw new ServiceError(`You reviewed v${input.version}, but the current version is v${s.currentVersion}. Review the latest version before approving.`, 'conflict');
    // Pre-flight the Jira project before freezing so a permission problem does not strand an approval.
    let det;
    try {
      det = await detectHierarchy(this.d.jira(), key);
    } catch (e) {
      if (e instanceof PublishBlocked) throw new ServiceError(e.message, 'blocked', e.detail);
      throw e;
    }
    if (det.hierarchy.unsupportedRequiredFields.length) throw new ServiceError(`${key} requires fields TraceForge cannot fill safely. Choose another project or ask an admin to give these fields defaults.`, 'blocked', det.hierarchy.unsupportedRequiredFields.map((f) => `${f.issueType}: ${f.field}`));
    if (!(await this.d.store.setIfAbsent(K.approveLock(runId), { at: nowIso(), by: this.d.user.accountId }))) {
      const again = await this.d.store.get<Approval>(K.approval(runId));
      if (again) return this.approve(runId, input);
      throw new ServiceError('Approval is already in progress for this run.', 'conflict');
    }
    const rev = await this.revision(runId, s.currentVersion);
    const approval: Approval = { version: rev.version, approvedAt: nowIso(), approvedBy: this.d.user.displayName ?? this.d.user.accountId, contentHash: stableHash(rev.sectionHashes), projectKey: key };
    const plan = buildPlan(runId, rev.version, rev.model, rev.inputs.requirements);
    plan.mode = rev.mode;
    const publish = newPublishState(runId, key, rev.version);
    publish.hierarchy = det.hierarchy;
    publish.fields = det.fields;
    publish.permissions = det.permissions;
    publish.linkTypes = det.linkTypes;
    publish.projectId = det.projectId;
    publish.log.push({ at: nowIso(), message: `Approved v${rev.version}; plan generated with ${plan.items.length} items and ${plan.coverage.overall.percent}% obligation coverage.` });
    await putLarge(this.d.store, K.plan(runId), plan);
    await putLarge(this.d.store, K.publish(runId), publish);
    await this.d.store.set(K.approval(runId), approval);
    await this.touch(s, { stage: 'publishing', approvedVersion: rev.version, projectKey: key, coveragePercent: plan.coverage.overall.percent });
    await this.appendChat(runId, [{ id: uid('m'), role: 'assistant', at: nowIso(), kind: 'change', version: rev.version, text: `Design v${rev.version} approved and frozen (fingerprint ${approval.contentHash}). Engineering plan generated from this snapshot: ${plan.items.length} work items, ${plan.coverage.overall.percent}% of ${plan.coverage.overall.applicable} applicable obligations fully covered.` }]);
    return { approval, plan, publish, alreadyApproved: false };
  }

  async reject(runId: string, reason: string): Promise<RunSummary> {
    const s = await this.summary(runId);
    if (s.stage !== 'designing') throw new ServiceError(`This run is ${s.stage}.`, 'conflict');
    await this.appendChat(runId, [{ id: uid('m'), role: 'assistant', at: nowIso(), kind: 'answer', text: `Draft v${s.currentVersion} rejected${reason ? `: ${String(reason).slice(0, 500)}` : ''}. Nothing was created in Jira. You can reopen the draft at any time.` }]);
    return this.touch(s, { stage: 'rejected' });
  }

  async reopen(runId: string): Promise<RunSummary> {
    const s = await this.summary(runId);
    if (s.stage !== 'rejected') throw new ServiceError('Only rejected drafts can be reopened.', 'conflict');
    return this.touch(s, { stage: 'designing' });
  }

  // ───────────── publishing ─────────────

  private async attachments(runId: string, approval: Approval): Promise<{ name: string; bytes: Uint8Array; contentType: string; note?: string }[]> {
    const prd = await this.prd(runId);
    const out: { name: string; bytes: Uint8Array; contentType: string; note?: string }[] = [];
    const file = await getLarge<{ name: string; mime: string; b64: string }>(this.d.store, K.file(runId));
    if (file) out.push({ name: file.name, bytes: b64ToBytes(file.b64), contentType: file.mime });
    else {
      const text = prd.sections.map((s) => `## ${s.title}\n\n${s.paragraphs.map((p) => p.text).join('\n\n')}`).join('\n\n');
      out.push({ name: `${prd.fileName.replace(/\.[a-z0-9]+$/i, '')}-extracted.md`, bytes: new TextEncoder().encode(text), contentType: 'text/markdown', note: 'Original file was not stored (too large or imported from Confluence); extracted text attached.' });
    }
    const pdf = await this.designPdfBytes(runId, approval.version, approval);
    out.push({ name: `${slugName(prd.title)}-design-v${approval.version}.pdf`, bytes: pdf, contentType: 'application/pdf' });
    return out;
  }

  private async designPdfBytes(runId: string, version: number, approval?: Approval | null): Promise<Uint8Array> {
    const prd = await this.prd(runId);
    const rev = await this.revision(runId, version);
    return designPdf(sectionsFor(prd, rev), rev.model, {
      systemName: rev.model.systemName, prdTitle: prd.title, version,
      approvedAt: approval?.approvedAt ?? 'not approved (draft)', approvedBy: approval?.approvedBy ?? '—', contentHash: approval?.contentHash ?? stableHash(rev.sectionHashes),
      simulatedNote: approval ? undefined : 'DRAFT — not approved.',
    });
  }

  async publishStep(runId: string): Promise<{ publish: PublishState; done: boolean }> {
    const s = await this.summary(runId);
    const approval = await this.d.store.get<Approval>(K.approval(runId));
    if (!approval) throw new ServiceError('Approve the design first.', 'conflict');
    const plan = await getLarge<EngineeringPlan>(this.d.store, K.plan(runId));
    let state = await getLarge<PublishState>(this.d.store, K.publish(runId));
    if (!plan || !state) throw new ServiceError('No plan to publish.', 'not-found');
    if (state.phase === 'done') return { publish: state, done: true };
    const prd = await this.prd(runId);
    try {
      state = await publishStep(this.d.jira(), state, plan, { systemName: plan.items.find((i) => i.type === 'Initiative')?.title ?? prd.title, prdTitle: prd.title, attachments: () => this.attachments(runId, approval) }, (st) => putLarge(this.d.store, K.publish(runId), st));
    } catch (e) {
      if (e instanceof PublishBlocked) throw new ServiceError(e.message, 'blocked', e.detail);
      // Unknown failure (network, timeout): state already persisted with inflight markers; next step reconciles.
      state.log.push({ at: nowIso(), message: `Step failed: ${(e as Error).message.slice(0, 200)}. Retrying will reconcile with Jira first.` });
      await putLarge(this.d.store, K.publish(runId), state);
      return { publish: state, done: false };
    }
    await this.indexIssues(runId, state);
    if (state.phase === 'done') {
      const root = plan.items.find((i) => i.type === 'Initiative');
      await this.touch(s, { stage: state.status === 'complete' ? 'published' : 'publishing', initiativeKey: root ? state.mapping[root.id] : undefined });
    }
    return { publish: state, done: state.phase === 'done' };
  }

  /** Index created Jira keys → run so the Rovo agent can answer questions about a work item. */
  private async indexIssues(runId: string, state: PublishState): Promise<void> {
    const done = (await this.d.store.get<number>(`run:${runId}:indexed`)) ?? 0;
    const entries = Object.entries(state.mapping);
    if (entries.length <= done) return;
    for (const [stableId, key] of entries.slice(done)) await this.d.store.set(K.issue(key), { owner: this.d.user.accountId, runId, stableId });
    await this.d.store.set(`run:${runId}:indexed`, entries.length);
  }

  /**
   * Read-only trace of a published Jira work item, used by the Rovo agent. The caller must first verify that the
   * current user can see the issue in Jira (asUser); this method only returns TraceForge's own planning data.
   */
  async issueTrace(issueKey: string) {
    const idx = await this.d.store.get<{ owner: string; runId: string; stableId: string }>(K.issue(issueKey));
    if (!idx) return null;
    const plan = await getLarge<EngineeringPlan>(this.d.store, K.plan(idx.runId));
    const rev = plan && (await getLarge<Revision>(this.d.store, K.rev(idx.runId, plan.designVersion)));
    const publish = await getLarge<PublishState>(this.d.store, K.publish(idx.runId));
    if (!plan || !rev) return null;
    const item = plan.items.find((i) => i.id === idx.stableId);
    const covers = plan.coverage.results.filter((r) => r.itemIds.includes(idx.stableId)).map((r) => ({ id: r.obligationId, status: r.status, statement: plan.obligations.find((o) => o.id === r.obligationId)?.statement ?? '' }));
    const reqs = rev.inputs.requirements.filter((r) => item?.requirementIds.includes(r.id)).map((r) => ({ id: r.id, statement: r.statement, provenance: r.provenance, sources: r.sources.map((x) => x.paragraphId) }));
    const decisions = rev.model.decisions.filter((d) => item?.decisionIds.includes(d.id)).map((d) => ({ id: d.id, title: d.title, chosen: d.chosen }));
    const keyOf = (id: string) => publish?.mapping[id];
    return {
      runId: idx.runId, designVersion: plan.designVersion, systemName: rev.model.systemName, item: item && { id: item.id, type: item.type, title: item.title, discipline: item.discipline, parent: item.parentId ? keyOf(item.parentId) ?? item.parentId : null, dependsOn: item.dependsOn.map((d) => keyOf(d) ?? d) },
      requirements: reqs, decisions, obligations: covers,
      coverage: { overall: plan.coverage.overall, criticalGaps: plan.coverage.criticalGaps, byDiscipline: Object.fromEntries(Object.entries(plan.coverage.byDiscipline).map(([k, v]) => [k, v.percent])) },
    };
  }

  async retryPublish(runId: string): Promise<PublishState> {
    await this.summary(runId);
    const state = await getLarge<PublishState>(this.d.store, K.publish(runId));
    if (!state) throw new ServiceError('Nothing to retry.', 'not-found');
    retryFailed(state);
    await putLarge(this.d.store, K.publish(runId), state);
    return state;
  }

  /** Re-open publishing for newly added (e.g. corrective) items. Existing keys are kept; only unmapped items are created. */
  private async reopenPublish(runId: string): Promise<void> {
    const state = await getLarge<PublishState>(this.d.store, K.publish(runId));
    if (state && state.phase === 'done') {
      state.phase = 'create';
      state.status = 'running';
      state.log.push({ at: nowIso(), message: 'New items added to the plan; publishing will create only the items that do not have a Jira key yet.' });
      await putLarge(this.d.store, K.publish(runId), state);
    }
  }

  // ───────────── coverage: controlled gap test ─────────────

  async gapTest(runId: string, obligationId?: string): Promise<GapTest> {
    await this.summary(runId);
    const plan = await getLarge<EngineeringPlan>(this.d.store, K.plan(runId));
    if (!plan) throw new ServiceError('Approve the design to generate a plan first.', 'conflict');
    if (await getLarge<GapTest>(this.d.store, K.gap(runId))) throw new ServiceError('A gap test is already active; restore it first.', 'conflict');
    const rev = await this.revision(runId, plan.designVersion);
    const publish = await getLarge<PublishState>(this.d.store, K.publish(runId));
    const results = new Map(plan.coverage.results.map((r) => [r.obligationId, r]));
    const candidates = plan.obligations.filter((o) => {
      const r = results.get(o.id);
      return r?.status === 'full' && r.itemIds.every((id) => { const it = plan.items.find((i) => i.id === id); return it && it.type !== 'Epic' && it.type !== 'Initiative'; });
    });
    const preferred = ['OBL-REL-backup-verify', 'OBL-REL-dr', 'OBL-INC-runbooks', 'OBL-OBS-queue-alerts'];
    const o = obligationId ? plan.obligations.find((x) => x.id === obligationId) : candidates.find((c) => preferred.includes(c.id)) ?? candidates.find((c) => c.criticality === 'critical') ?? candidates[0];
    if (!o) throw new ServiceError('No suitable obligation for a gap test.');
    const { items, removed } = withoutCoveringItems(plan, [o.id]);
    const next = recompute(plan, items, rev.inputs.requirements, rev.model);
    const test: GapTest = {
      obligationId: o.id, statement: o.statement, removed: removed.map((r) => ({ id: r.id, title: r.title, jiraKey: publish?.mapping[r.id] })), removedItems: removed,
      beforePercent: plan.coverage.overall.percent, afterPercent: next.coverage.overall.percent, at: nowIso(),
    };
    await putLarge(this.d.store, K.plan(runId), next);
    await putLarge(this.d.store, K.gap(runId), test);
    return test;
  }

  async correctGap(runId: string): Promise<GapTest> {
    await this.summary(runId);
    const plan = await getLarge<EngineeringPlan>(this.d.store, K.plan(runId));
    const test = await getLarge<GapTest>(this.d.store, K.gap(runId));
    if (!plan || !test) throw new ServiceError('No active gap test.', 'conflict');
    const o = plan.obligations.find((x) => x.id === test.obligationId)!;
    const rev = await this.revision(runId, plan.designVersion);
    const item = correctiveItem(o, plan.items, plan.designVersion);
    const next = recompute(plan, plan.items.some((i) => i.id === item.id) ? plan.items : [...plan.items, item], rev.inputs.requirements, rev.model);
    test.correctiveId = item.id;
    test.correctedPercent = next.coverage.overall.percent;
    await putLarge(this.d.store, K.plan(runId), next);
    await putLarge(this.d.store, K.gap(runId), test);
    await this.reopenPublish(runId);
    return test;
  }

  /** End the gap test. The removed items return to the plan; a corrective item stays only if it was already published. */
  async endGapTest(runId: string): Promise<void> {
    await this.summary(runId);
    const plan = await getLarge<EngineeringPlan>(this.d.store, K.plan(runId));
    const test = await getLarge<GapTest>(this.d.store, K.gap(runId));
    if (!plan || !test) return;
    const publish = await getLarge<PublishState>(this.d.store, K.publish(runId));
    const rev = await this.revision(runId, plan.designVersion);
    let items = [...plan.items, ...test.removedItems.filter((r) => !plan.items.some((i) => i.id === r.id))];
    if (test.correctiveId && !publish?.mapping[test.correctiveId]) items = items.filter((i) => i.id !== test.correctiveId);
    await putLarge(this.d.store, K.plan(runId), recompute(plan, items, rev.inputs.requirements, rev.model));
    await deleteLarge(this.d.store, K.gap(runId));
  }

  // ───────────── outputs ─────────────

  async download(runId: string, format: 'pdf' | 'md', version?: number): Promise<{ name: string; mime: string; b64: string }> {
    const s = await this.summary(runId);
    const v = version ?? s.currentVersion;
    const prd = await this.prd(runId);
    const approval = await this.d.store.get<Approval>(K.approval(runId));
    const ap = approval && approval.version === v ? approval : null;
    if (format === 'md') {
      const rev = await this.revision(runId, v);
      const md = `# ${rev.model.systemName} — System Design v${v}\n\n_Source PRD: ${prd.title}. ${ap ? `Approved ${ap.approvedAt} (fingerprint ${ap.contentHash}).` : 'Draft — not approved.'}_\n\n${sectionsToMarkdown(sectionsFor(prd, rev))}\n`;
      return { name: `${slugName(prd.title)}-design-v${v}.md`, mime: 'text/markdown', b64: bytesToB64(new TextEncoder().encode(md)) };
    }
    return { name: `${slugName(prd.title)}-design-v${v}.pdf`, mime: 'application/pdf', b64: bytesToB64(await this.designPdfBytes(runId, v, ap)) };
  }

  async graph(runId: string) {
    const s = await this.summary(runId);
    const plan = await getLarge<EngineeringPlan>(this.d.store, K.plan(runId));
    const publish = await getLarge<PublishState>(this.d.store, K.publish(runId));
    const rev = await this.revision(runId, plan?.designVersion ?? s.currentVersion);
    return traceGraph(rev.model, rev.inputs.requirements, plan ?? null, publish?.mapping ?? {});
  }

  /** Read-only lookups used by the Rovo agent actions. */
  async findRunByIssueKey(issueKey: string): Promise<RunSummary | null> {
    const runs = await this.listRuns();
    for (const r of runs) {
      if (r.initiativeKey === issueKey) return r;
      const p = await getLarge<PublishState>(this.d.store, K.publish(r.id));
      if (p && Object.values(p.mapping).includes(issueKey)) return r;
    }
    return null;
  }

  async plan(runId: string): Promise<EngineeringPlan | null> {
    await this.summary(runId);
    return (await getLarge<EngineeringPlan>(this.d.store, K.plan(runId))) ?? null;
  }

  async publishState(runId: string): Promise<PublishState | null> {
    await this.summary(runId);
    return (await getLarge<PublishState>(this.d.store, K.publish(runId))) ?? null;
  }
}

function slugName(s: string): string {
  return s.toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-|-$/g, '').slice(0, 60) || 'design';
}

export type { RunStage };
