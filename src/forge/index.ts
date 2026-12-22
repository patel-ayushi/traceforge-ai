import crypto from 'node:crypto';
import Resolver from '@forge/resolver';
import { fetch as forgeFetch } from '@forge/api';
import { Queue, type AsyncEvent } from '@forge/events';
import { objectStore } from '@forge/object-store';
import { GroqProvider } from '../agent/groq';
import type { LimitConfig } from '../agent/scheduler';
import { handleApi, uploadKey, type ApiDeps, type ApiRequest } from './api';
import { DeferringGate, loadLimits } from './gate';
import { ForgeJira, KvsStore } from './platform';
import { runQueued, type QueueEvent } from './worker';

/**
 * Forge entry points of TraceForge AI.
 *  - handler:  resolver of the full-page Jira app. One `api` function mirrors the local server's HTTP paths; all Jira
 *              calls run as the signed-in user, so Jira enforces that person's own permissions.
 *  - consumer: queue worker for AI work (design, planning, conversation), one bounded run per event.
 * The Groq credential is an encrypted Forge environment variable, read only here on the backend. Documents, prompts,
 * model output and credentials are never logged.
 */

const store = new KvsStore();
const queue = new Queue({ key: 'traceforge-jobs' });
const hash = (s: string) => crypto.createHash('sha256').update(s).digest('hex');
const num = (k: string, d: number) => (Number(process.env[k]) > 0 ? Number(process.env[k]) : d);
const MODEL = process.env.GROQ_MODEL || 'openai/gpt-oss-120b';
// Free-tier limits of the shared Groq account; the daily values are per installation.
const limits: LimitConfig = { rpm: num('GROQ_RPM', 10), rpd: num('GROQ_RPD', 200), tpm: num('GROQ_TPM', 8000), tpd: num('GROQ_TPD', 150_000), reserveRequests: 10 };
const apiKey = () => process.env.GROQ_API_KEY?.trim() || null;

const log: ApiDeps['log'] = (level, event, fields = {}) => {
  const line = JSON.stringify({ level, event, ...fields }).replace(/gsk_[A-Za-z0-9]+/g, '[redacted-key]');
  (level === 'error' ? console.error : level === 'warn' ? console.warn : console.log)(line);
};

const groq = (gate: ConstructorParameters<typeof GroqProvider>[1], onStatus?: (ok: boolean, code?: string, message?: string) => void) =>
  new GroqProvider({ apiKey: apiKey(), model: MODEL, baseUrl: 'https://api.groq.com/openai/v1', reasoningEffort: 'low' }, gate, {
    fetch: forgeFetch as unknown as typeof fetch,
    onStatus,
    log: (level, event, f = {}) => { if (level !== 'info') log(level, event, { purpose: f.purpose, status: f.status, code: f.code ?? f.errorCode, waitMs: f.waitMs, attempt: f.attempt }); },
  });

function deps(ctx: { environmentType?: string } = {}): ApiDeps {
  return {
    store,
    hash,
    limits,
    log,
    model: MODEL,
    configured: !!apiKey(),
    development: ctx.environmentType === 'DEVELOPMENT',
    push: async (body: QueueEvent, delayInSeconds: number) => {
      // One AI job at a time per installation: they share the same per-minute token window.
      await queue.push({ body: { ...body }, delayInSeconds, concurrency: { key: 'groq', limit: 1 } });
    },
    llm: (gate, state) =>
      apiKey()
        ? groq(gate, (ok, code, message) => {
            const t = new Date().toISOString();
            const map: Record<string, typeof state.status.state> = { auth: 'auth-failed', 'model-unavailable': 'model-unavailable', 'quota-exhausted': 'quota-exhausted', network: 'unreachable', 'provider-unavailable': 'unreachable' };
            if (ok && !code) state.status = { state: 'connected', message: 'The last AI request succeeded.', checkedAt: t, lastSuccessAt: t };
            else if (code && map[code]) state.status = { ...state.status, state: map[code], message: message ?? 'The AI provider reported a problem.', checkedAt: t };
          })
        : null,
    jira: () => new ForgeJira(),
    files: {
      read: async (key) => {
        const u = await objectStore.createDownloadUrl(key);
        if (!u?.url) return null;
        const r = await fetch(u.url);
        return r.ok ? new Uint8Array(await r.arrayBuffer()) : null;
      },
    },
    verify: async () => {
      const state = await loadLimits(store, limits);
      return groq(new DeferringGate({ store, cfg: limits, state, deadline: 0, mayDefer: false, isCancelled: async () => false, onDefer: () => undefined })).verify();
    },
  };
}

const resolver = new Resolver();

resolver.define('api', async ({ payload, context }) => handleApi(deps(context as { environmentType?: string }), { accountId: String((context as { accountId?: string }).accountId ?? '') }, (payload ?? {}) as ApiRequest));

/** Upload permission for one file at a time (original PRDs and the approved design PDF), under the user's own prefix. */
const MAX_FILE = 15 * 1024 * 1024;
resolver.define('uploadUrls', async ({ payload, context }) => {
  const accountId = String((context as { accountId?: string }).accountId ?? '');
  const list = (payload as { allObjectMetadata?: any[]; objectMetadata?: any[] })?.allObjectMetadata ?? (payload as { objectMetadata?: any[] })?.objectMetadata ?? [];
  const out: Record<string, unknown> = {};
  if (!accountId || !Array.isArray(list)) return out;
  for (const m of list.slice(0, 3)) {
    const length = Number(m?.length);
    if (!(length > 0 && length <= MAX_FILE)) continue;
    const meta = { key: uploadKey(hash, accountId), length, checksum: String(m.checksum), checksumType: 'SHA256' as const, overwrite: false };
    const r = await objectStore.createUploadUrl(meta);
    if (r?.url) out[r.url] = meta;
  }
  return out;
});

export const handler = resolver.getDefinitions();

export async function consumer(event: AsyncEvent): Promise<void> {
  const b = (event.body ?? {}) as Partial<QueueEvent>;
  const r = await runQueued(deps(), { jobId: String(b.jobId ?? ''), seq: Number(b.seq) });
  if (r === 'ignored') log('info', 'job.event_ignored', { jobId: b.jobId, seq: b.seq });
}
