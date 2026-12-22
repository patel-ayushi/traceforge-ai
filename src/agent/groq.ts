import crypto from 'node:crypto';
import { estimateTokens, LlmError, type ChatRequest, type ChatResponse, type LlmProvider, type Message } from './llm';
import type { RateHeaders } from './scheduler';

/**
 * GroqCloud provider using the official OpenAI-compatible REST API (https://api.groq.com/openai/v1).
 * - Strict structured outputs (response_format json_schema, strict: true) for stage outputs.
 * - Native tool calling for the Studio agent (Groq does not combine tools with structured outputs).
 * - All requests pass through the central RequestScheduler; 429 Retry-After and 5xx are retried with bounds.
 * The API key lives only in this object; it is never logged or returned.
 * Shared by the local server and the Forge backend, which supply the logger, the scheduler and the HTTP client.
 */

/** The part of a scheduler the provider needs (local: in-process waiting; Forge: persisted windows and deferral). */
export interface RequestGate {
  run<T>(estimate: number, fn: () => Promise<{ value: T; usedTokens: number; headers?: RateHeaders }>, signal?: AbortSignal, opts?: { useReserve?: boolean }): Promise<T>;
  backoff(ms: number, reason: 'provider-retry-after' | 'provider-backoff', signal?: AbortSignal): Promise<void>;
}

/** Removes anything that looks like a credential from provider text. */
export const redactKeys = (text: string) => text.replace(/gsk_[A-Za-z0-9]{8,}/g, '[redacted-key]').replace(/\borg_[A-Za-z0-9]{8,}/g, 'org_[redacted]').replace(/(authorization["']?\s*[:=]\s*["']?bearer\s+)[^\s"']+/gi, '$1[redacted]');

type LogFn = (level: 'info' | 'warn' | 'error', event: string, fields?: Record<string, unknown>) => void;

export interface CallRecord {
  at: string;
  projectId?: string;
  role: string;
  purpose: string;
  ok: boolean;
  status?: number;
  errorCode?: string;
  latencyMs: number;
  promptTokens: number;
  completionTokens: number;
  totalTokens: number;
  cached: boolean;
}

export interface ResponseCache {
  get(key: string): ChatResponse | null;
  set(key: string, value: ChatResponse): void;
}

export interface VerifyResult {
  ok: boolean;
  code?: 'auth' | 'model-unavailable' | 'network' | 'provider-unavailable' | 'not-configured' | 'unknown';
  message: string;
  latencyMs: number;
  contextWindow?: number;
}

/** Parses Groq reset durations such as "2m59.56s", "7.66s", "1h2m", "450ms". */
export function parseDuration(s: string | null): number | undefined {
  if (!s) return undefined;
  let ms = 0;
  let matched = false;
  for (const m of s.matchAll(/(\d+(?:\.\d+)?)(ms|h|m|s)/g)) {
    matched = true;
    const v = Number(m[1]);
    ms += m[2] === 'h' ? v * 3_600_000 : m[2] === 'm' ? v * 60_000 : m[2] === 's' ? v * 1000 : v;
  }
  if (!matched && /^\d+(\.\d+)?$/.test(s.trim())) return Number(s) * 1000;
  return matched ? Math.round(ms) : undefined;
}

function toWire(m: Message): Record<string, unknown> {
  if (m.role === 'tool') return { role: 'tool', tool_call_id: m.toolCallId, content: m.content };
  if (m.role === 'assistant' && m.toolCalls?.length) return { role: 'assistant', content: m.content || null, tool_calls: m.toolCalls.map((t) => ({ id: t.id, type: 'function', function: { name: t.name, arguments: t.arguments } })) };
  return { role: m.role, content: m.content };
}

export class GroqProvider implements LlmProvider {
  readonly provider = 'GroqCloud';
  constructor(
    private readonly opts: { apiKey: string | null; model: string; baseUrl: string; reasoningEffort: 'low' | 'medium' | 'high' },
    private readonly scheduler: RequestGate,
    private readonly hooks: { cache?: ResponseCache; onCall?: (r: CallRecord) => void; onStatus?: (ok: boolean, code?: string, message?: string) => void; log?: LogFn; redact?: (t: string) => string; fetch?: typeof fetch } = {},
  ) {}

  private fetch(url: string, init: RequestInit) {
    return (this.hooks.fetch ?? fetch)(url, init);
  }

  private redact(t: string) {
    return (this.hooks.redact ?? redactKeys)(t);
  }

  private log(level: 'info' | 'warn' | 'error', event: string, fields?: Record<string, unknown>) {
    this.hooks.log?.(level, event, fields);
  }

  get model() {
    return this.opts.model;
  }

  get configured() {
    return !!this.opts.apiKey;
  }

  private headers() {
    return { Authorization: `Bearer ${this.opts.apiKey}`, 'Content-Type': 'application/json', Accept: 'application/json' };
  }

  /** Verifies authentication and model availability via GET /models/{model} (no inference). */
  async verify(): Promise<VerifyResult> {
    const t0 = Date.now();
    if (!this.opts.apiKey) return { ok: false, code: 'not-configured', message: 'No Groq API key is configured on the server.', latencyMs: 0 };
    try {
      const res = await this.fetch(`${this.opts.baseUrl}/models`, { headers: this.headers(), signal: AbortSignal.timeout(15_000) });
      const latencyMs = Date.now() - t0;
      if (res.status === 401 || res.status === 403) return { ok: false, code: 'auth', message: 'Authentication failed: the Groq API key was rejected.', latencyMs };
      if (!res.ok) return { ok: false, code: 'provider-unavailable', message: `GroqCloud returned HTTP ${res.status}.`, latencyMs };
      const list = (await res.json()) as { data?: { id?: string; active?: boolean; context_window?: number }[] };
      const body = list.data?.find((m) => m.id === this.opts.model);
      if (!body) return { ok: false, code: 'model-unavailable', message: `The model ${this.opts.model} is not available to this Groq account.`, latencyMs };
      if (body.active === false) return { ok: false, code: 'model-unavailable', message: `The model ${this.opts.model} is not active.`, latencyMs };
      return { ok: true, message: 'Authenticated; model available.', latencyMs, contextWindow: body.context_window };
    } catch (e) {
      return { ok: false, code: 'network', message: `Could not reach GroqCloud (${this.redact((e as Error).message).slice(0, 120)}).`, latencyMs: Date.now() - t0 };
    }
  }

  async chat(req: ChatRequest): Promise<ChatResponse> {
    if (!this.opts.apiKey) throw new LlmError('not-configured', 'No Groq API key is configured on the server.');
    const body: Record<string, unknown> = {
      model: this.opts.model,
      messages: req.messages.map(toWire),
      max_completion_tokens: req.maxCompletionTokens,
      temperature: req.temperature ?? 0.4,
      reasoning_effort: req.reasoningEffort ?? this.opts.reasoningEffort,
      include_reasoning: false,
    };
    if (req.jsonSchema) body.response_format = { type: 'json_schema', json_schema: { name: req.jsonSchema.name, strict: true, schema: req.jsonSchema.schema } };
    if (req.tools?.length) {
      body.tools = req.tools.map((t) => ({ type: 'function', function: { name: t.name, description: t.description, parameters: t.parameters } }));
      body.tool_choice = req.toolChoice ?? 'auto';
    }
    const extra = JSON.stringify(body.tools ?? '') + JSON.stringify(body.response_format ?? '');
    const estimate = estimateTokens(req.messages, extra) + req.maxCompletionTokens;
    const cacheKey = req.cacheable ? crypto.createHash('sha256').update(JSON.stringify(body)).digest('hex') : null;
    if (cacheKey) {
      const hit = this.hooks.cache?.get(cacheKey);
      if (hit) {
        this.hooks.onCall?.({ at: new Date().toISOString(), projectId: req.projectId, role: req.role, purpose: req.purpose, ok: true, latencyMs: 0, promptTokens: 0, completionTokens: 0, totalTokens: 0, cached: true });
        return { ...hit, cached: true, latencyMs: 0 };
      }
    }
    const maxAttempts = 5;
    for (let attempt = 1; ; attempt++) {
      try {
        const out = await this.scheduler.run(estimate, () => this.send(body, req), req.signal, { useReserve: req.role === 'studio-agent' || req.role === 'planning-agent' });
        if (cacheKey) this.hooks.cache?.set(cacheKey, out);
        return out;
      } catch (e) {
        const err = e instanceof LlmError ? e : new LlmError('network', this.redact(String((e as Error).message ?? e)).slice(0, 200));
        const retryable = (err.code === 'rate-limited' || err.code === 'provider-unavailable' || err.code === 'network') && attempt < maxAttempts;
        if (!retryable) throw err;
        if (err.code === 'rate-limited') {
          const wait = err.retryAfterMs ?? 20_000;
          if (wait > 10 * 60_000) throw new LlmError('quota-exhausted', 'GroqCloud reports the free-tier daily allowance for this model is used up.');
          this.log('warn', 'llm.rate_limited', { purpose: req.purpose, waitMs: wait, attempt });
          await this.scheduler.backoff(wait + 250, 'provider-retry-after', req.signal);
        } else {
          const wait = Math.min(30_000, 2000 * 2 ** (attempt - 1));
          this.log('warn', 'llm.retry', { purpose: req.purpose, code: err.code, waitMs: wait, attempt });
          await this.scheduler.backoff(wait, 'provider-backoff', req.signal);
        }
      }
    }
  }

  private async send(body: Record<string, unknown>, req: ChatRequest): Promise<{ value: ChatResponse; usedTokens: number; headers?: RateHeaders }> {
    const t0 = Date.now();
    const signal = req.signal ? AbortSignal.any([req.signal, AbortSignal.timeout(180_000)]) : AbortSignal.timeout(180_000);
    let res: Response;
    try {
      res = await this.fetch(`${this.opts.baseUrl}/chat/completions`, { method: 'POST', headers: this.headers(), body: JSON.stringify(body), signal });
    } catch (e) {
      const latencyMs = Date.now() - t0;
      const cancelled = req.signal?.aborted;
      this.record(req, false, latencyMs, undefined, cancelled ? 'cancelled' : 'network');
      if (cancelled) throw new LlmError('cancelled', 'The request was cancelled.');
      throw new LlmError('network', `Network error contacting GroqCloud (${this.redact((e as Error).message).slice(0, 120)}).`);
    }
    const latencyMs = Date.now() - t0;
    const h = res.headers;
    const headers: RateHeaders = {
      remainingRequests: h.get('x-ratelimit-remaining-requests') !== null ? Number(h.get('x-ratelimit-remaining-requests')) : undefined,
      remainingTokens: h.get('x-ratelimit-remaining-tokens') !== null ? Number(h.get('x-ratelimit-remaining-tokens')) : undefined,
      resetTokensMs: parseDuration(h.get('x-ratelimit-reset-tokens')),
      resetRequestsMs: parseDuration(h.get('x-ratelimit-reset-requests')),
    };
    const text = await res.text();
    let json: any = null;
    try {
      json = JSON.parse(text);
    } catch {
      /* non-JSON */
    }
    if (!res.ok) {
      const msg = this.redact(String(json?.error?.message ?? `HTTP ${res.status}`)).slice(0, 300);
      const code = String(json?.error?.code ?? '');
      let err: LlmError;
      if (res.status === 401 || res.status === 403) err = new LlmError('auth', 'Authentication with GroqCloud failed: the API key was rejected.');
      else if (res.status === 404) err = new LlmError('model-unavailable', `The model ${this.opts.model} is not available.`);
      else if (res.status === 413) err = new LlmError('too-large', `The request is too large for the model's limits (${msg}).`);
      else if (res.status === 429) {
        const daily = /per day|\bRPD\b|\bTPD\b|daily/i.test(msg);
        const ra = parseDuration(h.get('retry-after'));
        const hint = /try again in ([0-9hms.]+)/i.exec(msg)?.[1];
        err = daily && (ra === undefined || ra > 10 * 60_000) ? new LlmError('quota-exhausted', `GroqCloud reports the free-tier daily allowance for this model is used up${hint ? ` (it refills gradually; next request possible in about ${hint.replace(/\.\d+s$/, 's')})` : ''}.`) : new LlmError('rate-limited', `Rate limit reached (${msg}).`, ra);
      } else if (res.status === 400 && /json_validate_failed|tool_use_failed|Failed to (call|parse)|output_parse_failed/i.test(`${code} ${msg}`)) err = new LlmError('invalid-output', `The model produced output that failed validation (${code || 'invalid output'}).`);
      else if (res.status >= 500 || res.status === 498) err = new LlmError('provider-unavailable', `GroqCloud is temporarily unavailable (HTTP ${res.status}).`);
      else err = new LlmError('invalid-request', `GroqCloud rejected the request (HTTP ${res.status}: ${msg}).`);
      const fg = typeof json?.error?.failed_generation === 'string' ? (json.error.failed_generation as string) : '';
      if (fg) (err as LlmError & { failedGeneration?: string }).failedGeneration = fg;
      // Additive marker used by engineering planning: the provider says the output hit the length limit.
      if (err.code === 'invalid-output' && /max completion tokens|truncated/i.test(msg)) (err as LlmError & { truncated?: boolean }).truncated = true;
      this.log('warn', 'llm.provider_error', { purpose: req.purpose, status: res.status, code, message: msg.slice(0, 200), failedGenerationChars: fg.length || undefined, failedGenerationHead: fg ? this.redact(fg.slice(0, 160)) : undefined, maxCompletionTokens: req.maxCompletionTokens });
      this.record(req, false, latencyMs, res.status, err.code);
      this.hooks.onStatus?.(err.code !== 'auth' && err.code !== 'model-unavailable', err.code, err.message);
      throw err;
    }
    const choice = json?.choices?.[0];
    const usage = { promptTokens: json?.usage?.prompt_tokens ?? 0, completionTokens: json?.usage?.completion_tokens ?? 0, totalTokens: json?.usage?.total_tokens ?? 0 };
    const value: ChatResponse = {
      content: typeof choice?.message?.content === 'string' ? choice.message.content : '',
      toolCalls: (choice?.message?.tool_calls ?? []).map((t: any) => ({ id: String(t.id), name: String(t.function?.name ?? ''), arguments: String(t.function?.arguments ?? '{}') })),
      finishReason: String(choice?.finish_reason ?? ''),
      usage,
      latencyMs,
      model: String(json?.model ?? this.opts.model),
      cached: false,
    };
    this.record(req, true, latencyMs, res.status, undefined, usage);
    this.hooks.onStatus?.(true);
    return { value, usedTokens: usage.totalTokens || usage.promptTokens + usage.completionTokens, headers };
  }

  private record(req: ChatRequest, ok: boolean, latencyMs: number, status?: number, errorCode?: string, usage?: { promptTokens: number; completionTokens: number; totalTokens: number }) {
    const rec: CallRecord = { at: new Date().toISOString(), projectId: req.projectId, role: req.role, purpose: req.purpose, ok, status, errorCode, latencyMs, promptTokens: usage?.promptTokens ?? 0, completionTokens: usage?.completionTokens ?? 0, totalTokens: usage?.totalTokens ?? 0, cached: false };
    this.log(ok ? 'info' : 'warn', 'llm.call', { ...rec });
    this.hooks.onCall?.(rec);
  }
}
