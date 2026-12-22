import Resolver from '@forge/resolver';
import api, { assumeTrustedRoute } from '@forge/api';
import { Queue } from '@forge/events';
import { ServiceError, TraceForgeService } from '../../app/service';
import { ForgeJira, KvsStore } from '../platform';
import { ForgeLlm, confluencePage, confluenceSearch } from './platform';
import { confluenceStorageToText } from '../../core/parse';
import { deterministicAnswer } from '../../core/conversation';
import type { PrdFormat } from '../../core/types';
import { getLarge } from '../../app/store';

/**
 * Entry points of the first, deterministic app version (kept for reference and its tests; not deployed).
 * The deployed entry points are in src/forge/index.ts.
 *  - handler: Custom UI resolvers (jira:globalPage). Every call runs as the signed-in user for Jira/Confluence.
 *  - consumer: async queue consumer for the optional AI requirements review (longer timeout).
 *  - Rovo actions: read-only answers about published plans.
 * Errors are returned as { error } objects; raw PRD content is never logged.
 */

const store = new KvsStore();
const aiQueue = new Queue({ key: 'traceforge-ai' });

async function service(accountId: string, llmTimeoutMs = 20_000) {
  if (!accountId) throw new ServiceError('No signed-in user.', 'forbidden');
  const { llm, status } = await ForgeLlm.create(llmTimeoutMs);
  return new TraceForgeService({ store, llm, jira: () => new ForgeJira(), user: { accountId }, aiStatus: status });
}

type Ctx = { accountId?: string };
type Handler = (svc: TraceForgeService, payload: any, ctx: Ctx) => Promise<unknown>;

const resolver = new Resolver();

function define(key: string, fn: Handler) {
  resolver.define(key, async ({ payload, context }) => {
    const ctx = context as Ctx;
    try {
      const svc = await service(ctx.accountId ?? '');
      return { ok: true, data: await fn(svc, payload ?? {}, ctx) };
    } catch (e) {
      if (e instanceof ServiceError) return { ok: false, error: e.message, code: e.code, detail: e.detail };
      console.error(`[traceforge] ${key} failed: ${(e as Error).name}: ${String((e as Error).message).slice(0, 200)}`);
      return { ok: false, error: 'Something went wrong on the server. Your work is saved; please try again.', code: 'internal' };
    }
  });
}

const str = (v: unknown, max = 200) => String(v ?? '').slice(0, max);
const num = (v: unknown) => {
  const n = Number(v);
  if (!Number.isInteger(n) || n < 1) throw new ServiceError('Invalid version.');
  return n;
};
const FORMATS: PrdFormat[] = ['pdf', 'docx', 'md', 'txt', 'confluence'];

define('bootstrap', async (svc, _p, ctx) => ({ runs: await svc.listRuns(), ai: svc.aiAvailable, simulatedJira: false, accountId: ctx.accountId }));
define('listRuns', (svc) => svc.listRuns());
define('createRun', async (svc, p, ctx) => {
  const format = FORMATS.includes(p.format) ? p.format : 'txt';
  const res = await svc.createRun({ text: String(p.text ?? ''), fileName: str(p.fileName), format, title: p.title ? str(p.title) : undefined, sampleId: p.sampleId ? str(p.sampleId, 40) : undefined, file: p.file?.b64 ? { b64: String(p.file.b64), mime: str(p.file.mime, 100) } : undefined });
  if (svc.aiAvailable) await aiQueue.push({ body: { runId: res.runId, accountId: ctx.accountId ?? '' } });
  return res;
});
define('importConfluence', async (svc, p, ctx) => {
  const page = await confluencePage(str(p.pageId, 30));
  const text = confluenceStorageToText(page.storage);
  const res = await svc.createRun({ text, fileName: `${page.title}.confluence`, format: 'confluence', title: page.title, confluencePageId: page.id });
  if (svc.aiAvailable) await aiQueue.push({ body: { runId: res.runId, accountId: ctx.accountId ?? '' } });
  return res;
});
define('searchConfluence', (_svc, p) => confluenceSearch(str(p.query, 100)));
define('getRun', (svc, p) => svc.getRun(str(p.runId, 64)));
define('versionView', (svc, p) => svc.versionView(str(p.runId, 64), num(p.version)));
define('chat', (svc, p) => svc.chat(str(p.runId, 64), str(p.text, 4000), { sectionId: p.context?.sectionId ? str(p.context.sectionId, 80) : undefined, selection: p.context?.selection ? str(p.context.selection, 2000) : undefined }));
define('undo', (svc, p) => svc.undo(str(p.runId, 64)));
define('restore', (svc, p) => svc.restore(str(p.runId, 64), num(p.version)));
define('compare', (svc, p) => svc.compare(str(p.runId, 64), num(p.a), num(p.b)));
define('editSection', (svc, p) => svc.editSection(str(p.runId, 64), str(p.sectionId, 80), p.text === null ? null : str(p.text, 20000)));
define('approvalSummary', (svc, p) => svc.approvalSummary(str(p.runId, 64)));
define('projects', (svc) => svc.projects());
define('checkProject', (svc, p) => svc.checkProject(str(p.projectKey, 20)));
define('approve', (svc, p) => svc.approve(str(p.runId, 64), { version: num(p.version), projectKey: str(p.projectKey, 20) }));
define('reject', (svc, p) => svc.reject(str(p.runId, 64), str(p.reason, 500)));
define('reopen', (svc, p) => svc.reopen(str(p.runId, 64)));
define('publishStep', (svc, p) => svc.publishStep(str(p.runId, 64)));
define('retryPublish', (svc, p) => svc.retryPublish(str(p.runId, 64)));
define('gapTest', (svc, p) => svc.gapTest(str(p.runId, 64), p.obligationId ? str(p.obligationId, 80) : undefined));
define('correctGap', (svc, p) => svc.correctGap(str(p.runId, 64)));
define('endGapTest', (svc, p) => svc.endGapTest(str(p.runId, 64)));
define('download', (svc, p) => svc.download(str(p.runId, 64), p.format === 'md' ? 'md' : 'pdf', p.version ? num(p.version) : undefined));
define('graph', (svc, p) => svc.graph(str(p.runId, 64)));
define('deleteRun', (svc, p) => svc.deleteRun(str(p.runId, 64)));
define('aiStatus', async (svc, p) => (await svc.getRun(str(p.runId, 64))).ai);

export const handler = resolver.getDefinitions();

// ───────────────────────── Async consumer (AI requirements review) ─────────────────────────

const consumerResolver = new Resolver();
consumerResolver.define('enrich', async ({ payload }) => {
  const { runId, accountId } = (payload ?? {}) as { runId?: string; accountId?: string };
  if (!runId || !accountId) return;
  try {
    const svc = await service(accountId, 120_000);
    await svc.enrich(runId);
  } catch (e) {
    console.error(`[traceforge] enrich failed: ${(e as Error).name}`);
  }
});
export const consumer = consumerResolver.getDefinitions();

// ───────────────────────── Rovo agent actions (read-only) ─────────────────────────

async function userCanSee(issueKey: string): Promise<boolean> {
  if (!/^[A-Z][A-Z0-9_]*-\d+$/.test(issueKey)) return false;
  const res = await api.asUser().requestJira(assumeTrustedRoute(`/rest/api/3/issue/${issueKey}?fields=summary`), { headers: { Accept: 'application/json' } });
  return res.status === 200;
}

function issueKeyFrom(payload: any): string {
  return String(payload?.issueKey ?? payload?.context?.jira?.issueKey ?? '').toUpperCase().trim();
}

export async function traceWorkItem(payload: any) {
  const key = issueKeyFrom(payload);
  if (!key) return 'Please give me a Jira work item key, for example TF-12.';
  if (!(await userCanSee(key))) return `I could not find ${key}, or you do not have permission to view it.`;
  const svc = new TraceForgeService({ store, llm: null, jira: () => new ForgeJira(), user: { accountId: 'rovo' } });
  const t = await svc.issueTrace(key);
  if (!t) return `${key} was not created by TraceForge AI, so I have no design traceability for it.`;
  return JSON.stringify(t);
}

export async function coverageSummary(payload: any) {
  const key = issueKeyFrom(payload);
  if (!key) return 'Please give me the key of a TraceForge initiative or any work item it created.';
  if (!(await userCanSee(key))) return `I could not find ${key}, or you do not have permission to view it.`;
  const svc = new TraceForgeService({ store, llm: null, jira: () => new ForgeJira(), user: { accountId: 'rovo' } });
  const t = await svc.issueTrace(key);
  if (!t) return `${key} was not created by TraceForge AI.`;
  return JSON.stringify({ systemName: t.systemName, designVersion: t.designVersion, coverage: t.coverage, note: 'Coverage = fully covered applicable obligations / applicable obligations in TraceForge’s obligation inventory for this design. It is not a claim of universal completeness.' });
}

export async function explainDecision(payload: any) {
  const key = issueKeyFrom(payload);
  const question = String(payload?.question ?? '').slice(0, 1000);
  if (!key || !question) return 'Please give me a work item key created by TraceForge and your question.';
  if (!(await userCanSee(key))) return `I could not find ${key}, or you do not have permission to view it.`;
  const idx = await store.get<{ runId: string }>(`issue:${key}`);
  if (!idx) return `${key} was not created by TraceForge AI.`;
  const plan = await getLarge<{ designVersion: number }>(store, `run:${idx.runId}:plan`);
  const rev = plan && (await getLarge<any>(store, `run:${idx.runId}:rev:${plan.designVersion}`));
  if (!rev) return 'The design for this work item is no longer stored.';
  const a = deterministicAnswer(question, rev);
  return `${a.text}\n\n(Answered from approved design v${plan!.designVersion}; references: ${(a.refs ?? []).join(', ') || 'none'})`;
}
