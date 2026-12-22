import type { ProjectView } from '@agent/harness';
import type { Approval, Job } from '@agent/repo';
import type { Project, VersionChange, VersionRecord } from '@agent/schemas';
import type { PlanView } from '@agent/plan/service';
import type { PlanApproval, PlanRecord } from '@agent/plan/types';

import type { PublicationView, PublishPreview, PublicationInfo } from './publish/types';
import { HOSTED, hostedRequest, saveBlob } from './transport';

export type { PlanView };

/** Browser client for the backend (local server or Forge resolver). The browser never sees provider credentials. */

export interface Health {
  server: 'ok';
  ai: {
    provider: string;
    model: string;
    state: string;
    message: string;
    label: string;
    tone: 'ok' | 'warn' | 'bad' | 'info';
    available: boolean;
    checkedAt: string | null;
    lastSuccessAt: string | null;
    scheduler: { phase: string; waitingReason?: string; waitUntil?: number; queued: number; daily: { day: string; requests: number; tokens: number }; limits: { rpm: number; rpd: number; tpm: number; tpd: number; reserveRequests: number }; providerRemaining?: { requests?: number; tokens?: number; at: number } };
  };
  pdf: { available: boolean };
  interruptedJobsAtStartup: number;
  /** Only in the Forge app. */
  hosted?: { development: boolean; samples: { id: string; title: string; description: string }[] };
}

export type JobView = Job & { waiting: { reason?: string; seconds: number } | null };
export type ProjectSummary = Omit<Project, 'prd'> & { sample?: { id: string; label: string } };
export interface CompareView extends Pick<VersionChange, 'componentsChanged' | 'decisionsChanged' | 'sectionsChanged' | 'assumptionsChanged' | 'constraintsChanged'> {
  a: number;
  b: number;
  summaryA: string;
  summaryB: string;
  platform: { from: string; to: string };
  style: { from: string; to: string };
}

export class LocalApiError extends Error {
  constructor(message: string, public readonly code?: string, public readonly status?: number) {
    super(message);
  }
}

async function req<T>(method: 'GET' | 'POST', path: string, body?: unknown): Promise<T> {
  if (HOSTED) {
    const r = await hostedRequest(method, path, body).catch(() => null);
    if (!r) throw new LocalApiError('TraceForge could not be reached. Check your connection and try again.', 'network');
    if (r.status >= 400) throw new LocalApiError(r.body?.error ?? 'The request failed.', r.body?.code, r.status);
    return r.body as T;
  }
  let r: Response;
  try {
    r = await fetch(path, { method, headers: method === 'POST' ? { 'Content-Type': 'application/json' } : undefined, body: method === 'POST' ? JSON.stringify(body ?? {}) : undefined });
  } catch {
    throw new LocalApiError('Cannot reach the local TraceForge server. Is `npm run dev` still running?', 'network');
  }
  const j = await r.json().catch(() => ({}));
  if (!r.ok) throw new LocalApiError(j.error ?? `Request failed (HTTP ${r.status}).`, j.code, r.status);
  return j as T;
}

export const local = {
  health: () => req<Health>('GET', '/api/health'),
  verify: () => req<Health>('POST', '/api/ai/verify'),
  projects: () => req<ProjectSummary[]>('GET', '/api/projects'),
  create: (p: { text: string; fileName: string; format: string; sampleId?: string; title?: string; fileKey?: string; fileSize?: number }) => req<{ projectId: string; jobId: string }>('POST', '/api/projects', p),
  project: (id: string) => req<ProjectView>('GET', `/api/projects/${id}`),
  version: (id: string, v: number) => req<VersionRecord>('GET', `/api/projects/${id}/versions/${v}`),
  compare: (id: string, a: number, b: number) => req<CompareView>('GET', `/api/projects/${id}/compare?a=${a}&b=${b}`),
  chat: (id: string, text: string, context: { sectionId?: string; selection?: string }, baseVersion: number, extra: { clientId?: string; apply?: string } = {}) => req<{ jobId: string; messageId: string; duplicate?: boolean }>('POST', `/api/projects/${id}/chat`, { text, context, baseVersion, ...extra }),
  retry: (id: string, messageId: string) => req<{ jobId: string; messageId: string }>('POST', `/api/projects/${id}/messages/${messageId}/retry`),
  undo: (id: string) => req<{ version: number }>('POST', `/api/projects/${id}/undo`),
  restore: (id: string, version: number) => req<{ version: number }>('POST', `/api/projects/${id}/restore`, { version }),
  approve: (id: string, version: number) => req<Approval>('POST', `/api/projects/${id}/approve`, { version }),
  resume: (id: string) => req<{ jobId: string }>('POST', `/api/projects/${id}/resume`),
  job: (id: string) => req<JobView>('GET', `/api/jobs/${id}`),
  cancel: (id: string) => req<{ cancelled: boolean }>('POST', `/api/jobs/${id}/cancel`),
  // ── Engineering plan (read-only JSON; changes only through the AI Architect) ──
  plan: (id: string) => req<PlanView>('GET', `/api/projects/${id}/plan`),
  planVersion: (id: string, v: number) => req<PlanRecord>('GET', `/api/projects/${id}/plan/versions/${v}`),
  planGenerate: (id: string, regenerate = false) => req<{ jobId: string }>('POST', `/api/projects/${id}/plan/generate`, { regenerate }),
  planResume: (id: string) => req<{ jobId: string }>('POST', `/api/projects/${id}/plan/resume`),
  planChat: (id: string, text: string, basePlanVersion: number, clientId: string) => req<{ jobId: string; messageId: string; duplicate?: boolean }>('POST', `/api/projects/${id}/plan/chat`, { text, basePlanVersion, clientId }),
  planRetry: (id: string, messageId: string) => req<{ jobId: string; messageId: string }>('POST', `/api/projects/${id}/plan/messages/${messageId}/retry`),
  planApprove: (id: string, version: number, acknowledgeGaps = false) => req<PlanApproval>('POST', `/api/projects/${id}/plan/approve`, { version, acknowledgeGaps }),
  planRepair: (id: string) => req<{ jobId: string }>('POST', `/api/projects/${id}/plan/repair`),
  planDownload: (id: string, version: number) => local.saveFile(`/api/projects/${id}/plan/export.json?version=${version}`, `engineering-plan-v${version}.json`),
  // ── Hosted app: bundled example and Jira publishing ──
  loadSample: (id: string) => req<{ projectId: string }>('POST', `/api/samples/${id}`),
  selfTest: () => req<{ ok: boolean; reply?: string; message?: string; model?: string; latencyMs?: number; usage?: { promptTokens: number; completionTokens: number; totalTokens: number } }>('POST', '/api/ai/selftest'),
  publications: (id: string) => req<{ publications: PublicationInfo[] }>('GET', `/api/projects/${id}/publish`),
  jiraProjects: (id: string, q: string) => req<{ projects: { id: string; key: string; name: string; type: string; managed: string }[]; total: number }>('GET', `/api/projects/${id}/publish/projects?q=${encodeURIComponent(q)}`),
  publishPreview: (id: string, projectKey: string, choices: unknown) => req<PublishPreview>('POST', `/api/projects/${id}/publish/preflight`, { projectKey, choices }),
  publishStart: (id: string, p: { projectKey: string; choices: unknown; planVersion: number; designPdf?: { key: string; size: number }; acknowledgeEarlier?: boolean }) => req<PublicationView>('POST', `/api/projects/${id}/publish/start`, p),
  publication: (id: string, pub: string) => req<PublicationView>('GET', `/api/projects/${id}/publish/${pub}`),
  publishStep: (id: string, pub: string) => req<PublicationView>('POST', `/api/projects/${id}/publish/${pub}/step`),
  publishResume: (id: string, pub: string, designPdf?: { key: string; size: number }) => req<PublicationView>('POST', `/api/projects/${id}/publish/${pub}/resume`, { designPdf }),
  async saveFile(path: string, fallback: string) {
    if (HOSTED) {
      const f = await req<{ fileName: string; text: string }>('GET', path);
      saveBlob(new Blob([f.text], { type: 'text/plain;charset=utf-8' }), f.fileName);
      return f.fileName;
    }
    const r = await fetch(path);
    if (!r.ok) {
      const j = await r.json().catch(() => ({}));
      throw new LocalApiError(j.error ?? `Export failed (HTTP ${r.status}).`);
    }
    const name = /filename="([^"]+)"/.exec(r.headers.get('Content-Disposition') ?? '')?.[1] ?? fallback;
    const url = URL.createObjectURL(await r.blob());
    const a = document.createElement('a');
    a.href = url;
    a.download = name;
    a.click();
    setTimeout(() => URL.revokeObjectURL(url), 5000);
    return name;
  },
  async download(id: string, version: number, kind: 'pdf' | 'md') {
    if (HOSTED && kind === 'md') return local.saveFile(`/api/projects/${id}/export.md?version=${version}`, `design-v${version}.md`);
    if (HOSTED) {
      const [view, rec] = await Promise.all([local.project(id), local.version(id, version)]);
      const { designPdf } = await import('./designDocument');
      const f = await designPdf({ title: view.project.title, prdFileName: view.project.prd.fileName, version: rec, approval: view.approvals.find((a) => a.version === version) ?? null, model: 'GroqCloud openai/gpt-oss-120b' });
      saveBlob(f.blob, f.name);
      return f.name;
    }
    const r = await fetch(`/api/projects/${id}/export.${kind}?version=${version}`);
    if (!r.ok) {
      const j = await r.json().catch(() => ({}));
      throw new LocalApiError(j.error ?? `Export failed (HTTP ${r.status}).`);
    }
    const name = /filename="([^"]+)"/.exec(r.headers.get('Content-Disposition') ?? '')?.[1] ?? `design-v${version}.${kind}`;
    const url = URL.createObjectURL(await r.blob());
    const a = document.createElement('a');
    a.href = url;
    a.download = name;
    a.click();
    setTimeout(() => URL.revokeObjectURL(url), 5000);
    return name;
  },
};

export const WAIT_REASON: Record<string, string> = {
  'requests-per-minute': 'the per-minute request limit',
  'tokens-per-minute': 'the per-minute token limit',
  'provider-retry-after': 'GroqCloud asked us to retry later (HTTP 429)',
  'provider-backoff': 'a temporary provider error (retrying)',
};
