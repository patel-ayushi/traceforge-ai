import crypto from 'node:crypto';
import fs from 'node:fs';
import http from 'node:http';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { diffVersions } from '../src/agent/change';
import { Harness, HarnessError } from '../src/agent/harness';
import type { LlmProvider } from '../src/agent/llm';
import { PlanService } from '../src/agent/plan/service';
import { RequestScheduler } from '../src/agent/scheduler';
import type { PrdFormat } from '../src/core/types';
import { loadConfig, ROOT } from './config';
import { SqliteRepo } from './db';
import { GroqProvider } from './groq';
import { initLog, log, redact, registerSecret } from './log';
import { documentMarkdown, renderPdf } from './pdf';

/**
 * Local TraceForge AI server: one process, one port, loopback only.
 *   /api/*   JSON API (the only component that talks to GroqCloud)
 *   other    the React UI (Vite middleware in development, or the built bundle)
 */

const cfg = loadConfig();
registerSecret(cfg.groqApiKey);
initLog(path.join(cfg.dataDir, 'logs'));
const repo = new SqliteRepo(cfg.dataDir);
const interrupted = repo.interruptRunningJobs();
const scheduler = new RequestScheduler(cfg.limits, { load: () => repo.loadUsage(), save: (u) => repo.saveUsage(u) });

type AiState = 'mock' | 'checking' | 'connected' | 'auth-failed' | 'model-unavailable' | 'unreachable' | 'not-configured' | 'unsupported-provider' | 'quota-exhausted';
const ai: { state: AiState; message: string; checkedAt: string | null; lastSuccessAt: string | null; latencyMs?: number } = { state: 'checking', message: 'Verifying the AI provider…', checkedAt: null, lastSuccessAt: null };

// A daily-allowance stop survives restarts: if the last real call hit it within 24 h, start paused.
// Only a successful inference call clears it (a key/model check costs no tokens and proves nothing about quota).
{
  const last = repo.lastCall();
  if (last && !last.ok && last.errorCode === 'quota-exhausted' && Date.now() - Date.parse(last.at) < 24 * 3600_000)
    Object.assign(ai, { state: 'quota-exhausted', message: `The last AI request (${last.at.slice(11, 16)} UTC) hit the GroqCloud free-tier daily allowance. It refills gradually; the next request will confirm.`, checkedAt: last.at });
}

const groq =
  cfg.llmProvider === 'groq'
    ? new GroqProvider({ apiKey: cfg.groqApiKey, model: cfg.groqModel, baseUrl: cfg.groqBaseUrl, reasoningEffort: cfg.reasoningEffort }, scheduler, {
        cache: { get: (k) => repo.cacheGet(k), set: (k, v) => repo.cacheSet(k, v) },
        onCall: (r) => repo.recordCall(r),
        onStatus: (ok, code, message) => {
          const t = new Date().toISOString();
          if (ok && !code) Object.assign(ai, { state: 'connected', message: 'Inference succeeded.', checkedAt: t, lastSuccessAt: t });
          else if (code === 'auth') Object.assign(ai, { state: 'auth-failed', message: message ?? 'Authentication failed.', checkedAt: t });
          else if (code === 'model-unavailable') Object.assign(ai, { state: 'model-unavailable', message: message ?? 'Model unavailable.', checkedAt: t });
          else if (code === 'quota-exhausted') Object.assign(ai, { state: 'quota-exhausted', message: message ?? 'Daily limit reached.', checkedAt: t });
          else if (code === 'network' || code === 'provider-unavailable') Object.assign(ai, { state: 'unreachable', message: message ?? 'Provider unreachable.', checkedAt: t });
        },
      })
    : null;

// LLM_PROVIDER=mock: offline scripted planner for local demos and UI verification (never real inference; labelled in the UI).
// eslint-disable-next-line @typescript-eslint/no-require-imports
const mock: LlmProvider | null = cfg.llmProvider === 'mock' ? new (require('../tests/agent/planMock').PlanMockLlm)() : null;
if (mock) Object.assign(ai, { state: 'mock', message: 'Offline mock provider: scripted fixtures, no AI inference and no GroqCloud requests.', checkedAt: new Date().toISOString() });
const llmFor = (): LlmProvider | null => mock ?? (groq && groq.configured && !['auth-failed', 'model-unavailable', 'not-configured', 'unsupported-provider'].includes(ai.state) ? groq : null);

const plans = new PlanService(repo, llmFor, {
  hash: (s) => crypto.createHash('sha256').update(s).digest('hex'),
  onIntent: (e) => log('info', 'plan.intent', e),
  // Request metadata only: stages, counts, finish reasons and requirement IDs; never prompts or document text.
  onDiagnostics: ({ diagnostics: { rejectedItems, normalizedFields, unresolved, ...d }, ...e }) => log(d.finalStatus === 'complete' ? 'info' : 'warn', 'plan.diagnostics', { ...e, ...d, normalizedFields: normalizedFields.length, rejectedItems: rejectedItems.map((x) => ({ epicKey: x.epicKey, requirementIds: x.requirementIds, reason: x.reason })), unresolved: unresolved.filter((x) => /^[A-Z]+-\d+$/.test(x)) }),
});

const harness = new Harness(repo, llmFor, {
  hash: (s) => crypto.createHash('sha256').update(s).digest('hex'),
  // Routing decisions are logged as metadata only (ids, intent, access); never message text.
  onIntent: (e) => log('info', 'studio.intent', e),
});

let lastVerify = 0;
async function verify(force = false) {
  if (!force && Date.now() - lastVerify < 30_000) return;
  lastVerify = Date.now();
  if (mock) return;
  if (!groq) return Object.assign(ai, { state: 'unsupported-provider', message: `LLM_PROVIDER "${cfg.llmProvider}" is not supported; set LLM_PROVIDER=groq.`, checkedAt: new Date().toISOString() });
  const r = await groq.verify();
  const t = new Date().toISOString();
  Object.assign(ai, { checkedAt: t, latencyMs: r.latencyMs });
  if (r.ok) Object.assign(ai, ai.state === 'quota-exhausted' ? { message: `${ai.message.replace(/ \(Key and model check: OK\.\)$/, '')} (Key and model check: OK.)` } : { state: 'connected', message: r.message, lastSuccessAt: t });
  else Object.assign(ai, { state: r.code === 'auth' ? 'auth-failed' : r.code === 'model-unavailable' ? 'model-unavailable' : r.code === 'not-configured' ? 'not-configured' : 'unreachable', message: r.message });
  log(r.ok ? 'info' : 'warn', 'ai.verify', { ok: r.ok, code: r.code, latencyMs: r.latencyMs });
}

function aiLabel() {
  const st = scheduler.getStatus();
  const model = cfg.groqModel.replace(/^openai\//, '').toUpperCase();
  if (ai.state === 'connected' && st.phase === 'waiting' && st.waitingReason) return { tone: 'warn', label: 'AI Waiting · Rate limit reached' };
  const map: Record<AiState, { tone: string; label: string }> = {
    mock: { tone: 'warn', label: 'Offline mock · no AI inference' },
    checking: { tone: 'info', label: 'AI · Verifying connection…' },
    connected: { tone: 'ok', label: `AI Connected · GroqCloud · ${model}` },
    'auth-failed': { tone: 'bad', label: 'AI Unavailable · Authentication failed' },
    'model-unavailable': { tone: 'bad', label: 'AI Unavailable · Model not available' },
    unreachable: { tone: 'bad', label: 'AI Offline · Cannot reach GroqCloud' },
    'not-configured': { tone: 'bad', label: 'AI Unavailable · No API key configured' },
    'unsupported-provider': { tone: 'bad', label: 'AI Unavailable · Unsupported provider' },
    'quota-exhausted': { tone: 'warn', label: 'AI Paused · Daily limit reached' },
  };
  return map[ai.state];
}

function health() {
  const st = scheduler.getStatus();
  return {
    server: 'ok',
    ai: { provider: mock ? mock.provider : 'GroqCloud', model: mock ? mock.model : cfg.groqModel, ...ai, ...aiLabel(), available: harnessAvailable(), scheduler: { phase: st.phase, waitingReason: st.waitingReason, waitUntil: st.waitUntil, queued: st.queued, daily: st.daily, limits: st.limits, providerRemaining: st.providerRemaining } },
    pdf: { available: !!cfg.chromePath },
    interruptedJobsAtStartup: interrupted.length,
  };
}
const harnessAvailable = () => !!mock || !!groq && groq.configured && !['auth-failed', 'model-unavailable', 'not-configured', 'unsupported-provider'].includes(ai.state);

// ───────────────────────── HTTP plumbing ─────────────────────────

class HttpError extends Error {
  constructor(public status: number, message: string, public code = 'error') {
    super(message);
  }
}

async function readJson(req: http.IncomingMessage, limit = 3_000_000): Promise<any> {
  const ct = String(req.headers['content-type'] ?? '');
  if (!ct.includes('application/json')) throw new HttpError(415, 'Expected application/json.');
  const chunks: Buffer[] = [];
  let size = 0;
  for await (const c of req) {
    size += (c as Buffer).length;
    if (size > limit) throw new HttpError(413, 'Request body too large.');
    chunks.push(c as Buffer);
  }
  try {
    return chunks.length ? JSON.parse(Buffer.concat(chunks).toString('utf8')) : {};
  } catch {
    throw new HttpError(400, 'Invalid JSON.');
  }
}

function send(res: http.ServerResponse, status: number, body: unknown) {
  const text = JSON.stringify(body);
  res.writeHead(status, { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store', 'X-Content-Type-Options': 'nosniff' });
  res.end(text);
}

const LOCAL_HOST = /^(localhost|127\.0\.0\.1|\[::1\])(:\d+)?$/;

function guard(req: http.IncomingMessage) {
  // DNS-rebinding and cross-site protection: only loopback hosts/origins may call the API.
  const host = String(req.headers.host ?? '');
  if (!LOCAL_HOST.test(host)) throw new HttpError(403, 'Forbidden host.');
  const origin = req.headers.origin;
  if (origin && !/^https?:\/\/(localhost|127\.0\.0\.1|\[::1\])(:\d+)?$/.test(String(origin))) throw new HttpError(403, 'Forbidden origin.');
}

const FORMATS: PrdFormat[] = ['md', 'txt', 'pdf', 'docx', 'sample'];

async function api(req: http.IncomingMessage, res: http.ServerResponse, url: URL) {
  guard(req);
  const m = req.method ?? 'GET';
  const parts = url.pathname.replace(/^\/api\/?/, '').split('/').filter(Boolean);
  const [a, id, b, c] = parts;

  if (a === 'health' && m === 'GET') return send(res, 200, health());
  if (a === 'ai' && id === 'verify' && m === 'POST') {
    await verify(true);
    return send(res, 200, health());
  }
  if (a === 'projects' && !id && m === 'GET') return send(res, 200, repo.listProjects());
  if (a === 'projects' && !id && m === 'POST') {
    const body = await readJson(req);
    const format = FORMATS.includes(body.format) ? body.format : 'txt';
    const { project, job } = harness.createProject({ text: String(body.text ?? ''), fileName: String(body.fileName ?? 'prd.md').slice(0, 200), format, title: body.title ? String(body.title).slice(0, 200) : undefined, sampleId: body.sampleId ? String(body.sampleId).slice(0, 40) : undefined });
    log('info', 'project.created', { projectId: project.id, chars: project.prd.charCount, format });
    return send(res, 201, { projectId: project.id, jobId: job.id });
  }
  if (a === 'projects' && id) {
    if (!b && m === 'GET') return send(res, 200, harness.view(id, url.searchParams.get('version') ? Number(url.searchParams.get('version')) : undefined));
    if (b === 'versions' && c && m === 'GET') return send(res, 200, harness.getVersion(id, Number(c)));
    if (b === 'compare' && m === 'GET') {
      const va = harness.getVersion(id, Number(url.searchParams.get('a')));
      const vb = harness.getVersion(id, Number(url.searchParams.get('b')));
      return send(res, 200, { a: va.version, b: vb.version, summaryA: va.summary, summaryB: vb.summary, platform: { from: va.state.architecture.platform.provider, to: vb.state.architecture.platform.provider }, style: { from: va.state.architecture.style, to: vb.state.architecture.style }, ...diffVersions(va.state, vb.state) });
    }
    if (b === 'chat' && m === 'POST') {
      const body = await readJson(req, 200_000);
      const r = harness.chat(id, String(body.text ?? ''), body.context ?? {}, body.baseVersion ? Number(body.baseVersion) : undefined, { clientId: body.clientId ? String(body.clientId) : undefined, apply: body.apply ? String(body.apply) : undefined });
      return send(res, 202, { jobId: r.job.id, messageId: r.message.id, duplicate: !!r.duplicate });
    }
    if (b === 'messages' && c && parts[4] === 'retry' && m === 'POST') {
      await readJson(req, 10_000);
      const r = harness.retry(id, c);
      return send(res, 202, { jobId: r.job.id, messageId: r.message.id });
    }
    if (b === 'plan') return planApi(req, res, url, id, parts.slice(3), m);
    if (b === 'undo' && m === 'POST') {
      await readJson(req, 10_000);
      return send(res, 200, { version: harness.undo(id).version });
    }
    if (b === 'restore' && m === 'POST') {
      const body = await readJson(req, 10_000);
      return send(res, 200, { version: harness.restore(id, Number(body.version)).version });
    }
    if (b === 'approve' && m === 'POST') {
      const body = await readJson(req, 10_000);
      return send(res, 200, harness.approve(id, Number(body.version)));
    }
    if (b === 'resume' && m === 'POST') {
      await readJson(req, 10_000);
      return send(res, 202, { jobId: harness.resumeGeneration(id).id });
    }
    if ((b === 'export.pdf' || b === 'export.md') && m === 'GET') {
      const view = harness.view(id);
      const v = harness.getVersion(id, Number(url.searchParams.get('version') ?? view.project.currentVersion));
      const approval = view.approvals.find((x) => x.version === v.version) ?? null;
      const p = repo.getProject(id)!;
      const name = `${(v.state.analysis.productName || p.title).replace(/[^A-Za-z0-9]+/g, '-').replace(/^-|-$/g, '').slice(0, 60)}-system-design-v${v.version}${approval ? '-approved' : '-draft'}`;
      if (b === 'export.md') {
        res.writeHead(200, { 'Content-Type': 'text/markdown; charset=utf-8', 'Content-Disposition': `attachment; filename="${name}.md"` });
        return res.end(documentMarkdown(v, approval));
      }
      const t0 = Date.now();
      let pdf: Buffer;
      try {
        pdf = await renderPdf(cfg.chromePath, p, v, approval, `GroqCloud ${cfg.groqModel}`);
      } catch (e) {
        log('error', 'pdf.failed', { projectId: id, version: v.version, error: String((e as Error)?.message ?? e).slice(0, 300) });
        throw new HarnessError('The PDF could not be rendered (the local Chrome renderer did not start). The Markdown export (.md) still works; see the server log for details.', 503, 'pdf-unavailable');
      }
      log('info', 'pdf.rendered', { projectId: id, version: v.version, bytes: pdf.length, ms: Date.now() - t0 });
      res.writeHead(200, { 'Content-Type': 'application/pdf', 'Content-Disposition': `attachment; filename="${name}.pdf"`, 'Content-Length': pdf.length });
      return res.end(pdf);
    }
  }
  if (a === 'jobs' && id && !b && m === 'GET') {
    const j = repo.getJob(id);
    if (!j) throw new HttpError(404, 'Job not found.');
    const st = scheduler.getStatus();
    const waiting = j.status === 'running' && st.phase === 'waiting' && st.waitUntil ? { reason: st.waitingReason, seconds: Math.max(0, Math.ceil((st.waitUntil - Date.now()) / 1000)) } : null;
    return send(res, 200, { ...j, checkpoint: undefined, waiting });
  }
  if (a === 'jobs' && id && b === 'cancel' && m === 'POST') {
    await readJson(req, 10_000);
    return send(res, 200, { cancelled: harness.cancel(id) || plans.cancel(id) });
  }
  throw new HttpError(404, 'Not found.');
}

/**
 * Engineering plan API. Plans change only through authorized, validated planning operations (chat); there is no
 * endpoint that accepts replacement plan JSON from the browser.
 */
async function planApi(req: http.IncomingMessage, res: http.ServerResponse, url: URL, id: string, rest: string[], m: string) {
  const [c, d, e] = rest;
  if (!c && m === 'GET') return send(res, 200, plans.view(id));
  if (c === 'versions' && d && m === 'GET') return send(res, 200, plans.getPlan(id, Number(d)));
  if (c === 'generate' && m === 'POST') {
    const body = await readJson(req, 10_000);
    const job = plans.generate(id, { regenerate: !!body.regenerate });
    log('info', 'plan.generate', { projectId: id, jobId: job.id });
    return send(res, 202, { jobId: job.id });
  }
  if (c === 'resume' && m === 'POST') {
    await readJson(req, 10_000);
    return send(res, 202, { jobId: plans.resume(id).id });
  }
  if (c === 'repair' && m === 'POST') {
    await readJson(req, 10_000);
    return send(res, 202, { jobId: plans.repair(id).id });
  }
  if (c === 'chat' && m === 'POST') {
    const body = await readJson(req, 200_000);
    const r = plans.chat(id, String(body.text ?? ''), { clientId: body.clientId ? String(body.clientId) : undefined, basePlanVersion: body.basePlanVersion ? Number(body.basePlanVersion) : undefined });
    return send(res, 202, { jobId: r.job.id, messageId: r.message.id, duplicate: !!r.duplicate });
  }
  if (c === 'messages' && d && e === 'retry' && m === 'POST') {
    await readJson(req, 10_000);
    const r = plans.retry(id, d);
    return send(res, 202, { jobId: r.job.id, messageId: r.message.id });
  }
  if (c === 'approve' && m === 'POST') {
    const body = await readJson(req, 10_000);
    return send(res, 200, plans.approve(id, Number(body.version), { acknowledgeGaps: body.acknowledgeGaps === true }));
  }
  if (c === 'export.json' && m === 'GET') {
    const v = url.searchParams.get('version');
    const out = plans.exportJson(id, v ? Number(v) : undefined);
    res.writeHead(200, { 'Content-Type': 'application/json; charset=utf-8', 'Content-Disposition': `attachment; filename="${out.fileName}"`, 'Cache-Control': 'no-store', 'X-Content-Type-Options': 'nosniff' });
    return res.end(out.text);
  }
  throw new HttpError(404, 'Not found.');
}

async function main() {
  const uiRoot = path.join(ROOT, 'static/ui');
  const useBuilt = process.argv.includes('--built');
  let vite: any = null;
  const dist = path.join(uiRoot, 'dist-local');

  const server = http.createServer(async (req, res) => {
    const url = new URL(req.url ?? '/', `http://${req.headers.host ?? 'localhost'}`);
    if (url.pathname.startsWith('/api/')) {
      try {
        await api(req, res, url);
      } catch (e) {
        if (e instanceof HttpError) return send(res, e.status, { error: e.message, code: e.code });
        if (e instanceof HarnessError) return send(res, e.status, { error: e.message, code: e.code });
        log('error', 'api.error', { path: url.pathname, error: redact(String((e as Error)?.message ?? e)).slice(0, 300) });
        return send(res, 500, { error: 'Internal server error. Your saved work is unchanged.', code: 'internal' });
      }
      return;
    }
    if (vite) return vite.middlewares(req, res);
    const file = path.join(dist, path.normalize(url.pathname).replace(/^(\.\.[/\\])+/, ''));
    const target = file.startsWith(dist) && fs.existsSync(file) && fs.statSync(file).isFile() ? file : path.join(dist, 'index.html');
    const ext = path.extname(target);
    const types: Record<string, string> = { '.html': 'text/html', '.js': 'text/javascript', '.css': 'text/css', '.svg': 'image/svg+xml', '.woff2': 'font/woff2', '.woff': 'font/woff', '.png': 'image/png', '.mjs': 'text/javascript', '.json': 'application/json' };
    res.writeHead(200, { 'Content-Type': types[ext] ?? 'application/octet-stream' });
    fs.createReadStream(target).pipe(res);
  });
  server.requestTimeout = 300_000;
  if (!useBuilt) {
    const { createServer } = await import(pathToFileURL(path.join(uiRoot, 'node_modules/vite/dist/node/index.js')).href);
    vite = await createServer({ root: uiRoot, configFile: path.join(uiRoot, 'vite.config.ts'), mode: 'ai', server: { middlewareMode: true, hmr: { server } }, appType: 'spa', logLevel: 'warn' });
  }
  server.listen(cfg.port, cfg.host, () => {
    console.log(`\nTraceForge AI (local) → http://localhost:${cfg.port}\n  AI provider: ${cfg.llmProvider} · model ${cfg.groqModel} · key ${cfg.groqApiKey ? 'configured (server-side only)' : 'NOT configured'}\n  Data: ${path.relative(ROOT, cfg.dataDir) || cfg.dataDir} · PDF: ${cfg.chromePath ? 'Chrome found' : 'Chrome not found'}${interrupted.length ? `\n  ${interrupted.length} interrupted job(s) from a previous run can be resumed in the UI.` : ''}\n`);
    log('info', 'server.started', { port: cfg.port, host: cfg.host, provider: cfg.llmProvider, model: cfg.groqModel, keyConfigured: !!cfg.groqApiKey });
  });
  await verify(true);
  setInterval(() => verify(true).catch(() => undefined), 15 * 60_000).unref();
  const shutdown = () => {
    log('info', 'server.stopping');
    server.close();
    process.exit(0);
  };
  process.on('SIGINT', shutdown);
  process.on('SIGTERM', shutdown);
}

main().catch((e) => {
  console.error(redact(String(e?.stack ?? e)));
  process.exit(1);
});
