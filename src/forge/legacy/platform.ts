import api, { assumeTrustedRoute } from '@forge/api';
import { chat, list } from '@forge/llm';
import type { LlmClient, LlmRequest } from '../../core/ai';
import { LlmUnavailable } from '../../core/ai';

/** Confluence and Forge LLM helpers of the first, deterministic app version. Not part of the deployed bundle. */

export async function confluenceSearch(query: string): Promise<{ id: string; title: string; space?: string; excerpt?: string }[]> {
  const q = query.replace(/["\\]/g, ' ').trim().slice(0, 100);
  const cql = q ? `type=page AND (title ~ "${q}" OR text ~ "${q}") ORDER BY lastmodified DESC` : 'type=page ORDER BY lastmodified DESC';
  const res = await api.asUser().requestConfluence(assumeTrustedRoute(`/wiki/rest/api/search?cql=${encodeURIComponent(cql)}&limit=15`), { headers: { Accept: 'application/json' } });
  if (res.status !== 200) throw new Error(res.status === 403 || res.status === 401 ? 'Confluence is not available to you on this site, or the app has not been granted access.' : `Confluence search failed (HTTP ${res.status}).`);
  const body = (await res.json()) as { results?: any[] };
  return (body.results ?? []).filter((r) => r.content?.id).map((r) => ({ id: String(r.content.id), title: String(r.content.title ?? r.title ?? 'Untitled'), space: r.resultGlobalContainer?.title, excerpt: String(r.excerpt ?? '').replace(/@@@(end)?hl@@@/g, '').slice(0, 200) }));
}

export async function confluencePage(id: string): Promise<{ id: string; title: string; storage: string }> {
  if (!/^\d{1,20}$/.test(id)) throw new Error('Invalid page id.');
  const res = await api.asUser().requestConfluence(assumeTrustedRoute(`/wiki/api/v2/pages/${id}?body-format=storage`), { headers: { Accept: 'application/json' } });
  if (res.status !== 200) throw new Error(res.status === 404 ? 'Page not found or you do not have access to it.' : `Could not read the page (HTTP ${res.status}).`);
  const body = (await res.json()) as { id: string; title: string; body?: { storage?: { value?: string } } };
  return { id: String(body.id), title: body.title, storage: body.body?.storage?.value ?? '' };
}

// ───────────────────────── Forge LLM ─────────────────────────

let modelCache: { at: number; haiku?: string; sonnet?: string; error?: string } | null = null;

async function models() {
  if (modelCache && Date.now() - modelCache.at < 10 * 60_000) return modelCache;
  try {
    const res = await list();
    const active = (res.models ?? []).filter((m) => m.status === 'active');
    const pick = (cls: string) => active.filter((m) => m.class === cls).map((m) => m.model).sort().reverse()[0];
    modelCache = { at: Date.now(), haiku: pick('haiku'), sonnet: pick('sonnet') ?? pick('opus') };
    if (!modelCache.haiku && !modelCache.sonnet) modelCache.error = 'No active model is available to this app.';
  } catch (e) {
    modelCache = { at: Date.now(), error: (e as Error).message.slice(0, 200) };
  }
  return modelCache;
}

/** Forge LLM client: a small model for extraction/classification, a larger one for answers. */
export class ForgeLlm implements LlmClient {
  name = 'Forge LLM';
  constructor(private readonly timeoutMs: number) {}

  static async create(timeoutMs: number): Promise<{ llm: ForgeLlm | null; status: string }> {
    const m = await models();
    if (m.error) return { llm: null, status: `Deterministic engine — Forge LLM unavailable on this site (${m.error})` };
    const llm = new ForgeLlm(timeoutMs);
    llm.name = `Forge LLM (${[m.sonnet, m.haiku].filter(Boolean).join(', ')})`;
    return { llm, status: llm.name };
  }

  async complete(req: LlmRequest): Promise<string> {
    const m = await models();
    const model = req.purpose === 'answer' ? m.sonnet ?? m.haiku : m.haiku ?? m.sonnet;
    if (!model) throw new LlmUnavailable('No model', 'unavailable');
    const call = chat({
      model,
      messages: [
        { role: 'system', content: req.system },
        { role: 'user', content: req.user },
      ],
      max_completion_tokens: req.maxTokens ?? 1200,
      temperature: 0,
    });
    let timer: ReturnType<typeof setTimeout> | undefined;
    const timeout = new Promise<never>((_, reject) => {
      timer = setTimeout(() => reject(new LlmUnavailable('AI response timed out', 'unavailable')), this.timeoutMs);
    });
    try {
      const res = await Promise.race([call, timeout]);
      const content = res.choices?.[0]?.message?.content;
      const text = typeof content === 'string' ? content : Array.isArray(content) ? content.map((p) => ('text' in p ? p.text : '')).join('') : '';
      if (!text) throw new LlmUnavailable('Empty model response', 'invalid-output');
      return text;
    } catch (e) {
      if (e instanceof LlmUnavailable) throw e;
      const err = e as { status?: number; code?: string; message?: string };
      if (err.status === 429 || /quota|rate/i.test(`${err.code ?? ''} ${err.message ?? ''}`)) throw new LlmUnavailable('AI quota or rate limit reached', 'quota');
      throw new LlmUnavailable(String(err.message ?? 'LLM error').slice(0, 200), 'unavailable');
    } finally {
      if (timer) clearTimeout(timer);
    }
  }
}
