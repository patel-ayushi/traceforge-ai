import crypto from 'node:crypto';
import http from 'node:http';
import path from 'node:path';
import { createRequire } from 'node:module';
import type { LlmProvider } from '../src/agent/llm';
import { MemoryStore } from '../src/app/store';
import { handleApi, type ApiDeps } from '../src/forge/api';
import { runQueued } from '../src/forge/worker';
import { PlanMockLlm } from '../tests/agent/planMock';
import { JiraSite } from '../tests/forge/jiraSite';

/**
 * OFFLINE SIMULATION of the Forge app for checking its screens without deploying: the real hosted backend code with
 * in-memory storage and queue, a SIMULATED Jira site and scripted model replies. Nothing here contacts Jira or Groq.
 *   npx tsx scripts/hosted-simulation.ts   → http://localhost:5181
 */
const PORT = Number(process.env.PORT) || 5181;
const ui = path.resolve(__dirname, '../static/ui');
const files = new Map<string, Uint8Array>();
const jira = new JiraSite();
const mock = new PlanMockLlm();
const slow = Number(process.env.SIM_DELAY_MS ?? 250);
const pause = (ms: number) => new Promise((r) => setTimeout(r, ms));
const hash = (s: string) => crypto.createHash('sha256').update(s).digest('hex');
const account = 'simulated-user';
const deps: ApiDeps = {
  store: new MemoryStore(), hash, model: 'openai/gpt-oss-120b', configured: true, development: true,
  jira: () => ({ simulated: true, request: async (m, p, b) => { await pause(slow); return jira.request(m, p, b); }, attach: async (...a) => { await pause(slow); return jira.attach(...a); } }),
  limits: { rpm: 1000, rpd: 1000, tpm: 1_000_000, tpd: 5_000_000, reserveRequests: 0 },
  push: async (e, d) => void setTimeout(() => runQueued(deps, e).catch(console.error), d * 1000),
  log: () => undefined, files: { read: async (k) => files.get(k) ?? null }, verify: async () => ({ ok: true, message: 'Simulated model (offline).' }),
  llm: (gate): LlmProvider => ({ provider: 'Simulated', model: 'mock', chat: (r) => gate.run(100, async () => { await pause(slow); return { value: await mock.chat(r), usedTokens: 100 }; }, r.signal) as ReturnType<LlmProvider['chat']> }),
};
const read = async (q: http.IncomingMessage) => { const c: Buffer[] = []; for await (const x of q) c.push(x as Buffer); return Buffer.concat(c); };

const BRIDGE = `
export const invoke = async (_k, p) => (await fetch('/__bridge', { method: 'POST', body: JSON.stringify(p) })).json();
export const router = { open: async (u) => { console.info('router.open', u); window.__opened = [...(window.__opened ?? []), u]; }, navigate: async (u) => console.info('router.navigate', u) };
export const objectStore = { upload: async ({ objects }) => Promise.all(objects.map(async (b) => (await fetch('/__upload', { method: 'POST', body: b })).json())) };
export const view = { getContext: async () => ({}), theme: { enable: async () => {} } };
`;

async function main() {
  const req = createRequire(path.join(ui, 'package.json'));
  const vite = await (await import(req.resolve('vite').replace(/index\.cjs$/, 'dist/node/index.js'))).createServer({
    root: ui, configFile: path.join(ui, 'vite.config.ts'), mode: 'production', cacheDir: path.join(ui, 'node_modules/.vite-sim'), appType: 'spa', server: { middlewareMode: true, hmr: false },
    plugins: [{ name: 'simulated-bridge', enforce: 'pre', resolveId: (id: string) => (id === '@forge/bridge' ? '\0bridge' : null), load: (id: string) => (id === '\0bridge' ? BRIDGE : null) }],
  });
  http.createServer(async (q, s) => {
    const json = (x: unknown) => { s.setHeader('content-type', 'application/json'); s.end(JSON.stringify(x)); };
    if (q.url === '/__bridge') return json(await handleApi(deps, { accountId: account }, JSON.parse((await read(q)).toString())));
    if (q.url === '/__upload') { const b = await read(q); const key = `u/${hash(account).slice(0, 20)}/${crypto.randomUUID()}`; files.set(key, new Uint8Array(b)); return json({ success: true, key }); }
    if (q.url === '/__sim/last-file') { s.setHeader('content-type', 'application/pdf'); return s.end(Buffer.from([...files.values()].at(-1) ?? [])); }
    if (q.url?.startsWith('/__sim')) return json({ issues: jira.issues.map((i) => ({ key: i.key, type: i.type.name, summary: i.fields.summary, attachments: i.attachments })), links: jira.links });
    vite.middlewares(q, s);
  }).listen(PORT, '127.0.0.1', () => console.log(`Simulated hosted app (offline, no Jira, no AI): http://localhost:${PORT}`));
}
main().catch((e) => { console.error(e); process.exit(1); });
