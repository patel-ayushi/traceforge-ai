import type { RequestGate } from '../agent/groq';
import { LlmError, sleep, type ChatRequest, type ChatResponse, type LlmProvider } from '../agent/llm';
import type { DailyUsage, LimitConfig, RateHeaders } from '../agent/scheduler';
import type { Store } from '../app/store';

/**
 * Rate-limit handling for hosted workers. A background function must not sit idle for a minute waiting for the
 * token window, so when a request has to wait longer than a few seconds the gate stops the current run
 * ("deferral"): the worker saves its progress and schedules a continuation for the moment the window reopens.
 * Windows and daily counters are stored per installation; the provider's own headers and 429 replies remain the
 * final authority, because the Groq account is shared by all installations of the app.
 */

export const LIMITS_KEY = 'ai:limits';

export interface LimitState {
  daily: DailyUsage;
  bucket: number;
  bucketAt: number;
  recent: number[];
  blockedUntil: number;
  /** Last known provider status, for the status chip. */
  status: { state: 'unchecked' | 'connected' | 'auth-failed' | 'model-unavailable' | 'unreachable' | 'quota-exhausted'; message: string; checkedAt: string | null; lastSuccessAt: string | null };
  remaining?: { requests?: number; tokens?: number; at: number };
}

const day = (t: number) => new Date(t).toISOString().slice(0, 10);

export async function loadLimits(store: Store, cfg: LimitConfig, now = Date.now()): Promise<LimitState> {
  const s = await store.get<LimitState>(LIMITS_KEY);
  const base: LimitState = s ?? { daily: { day: day(now), requests: 0, tokens: 0 }, bucket: cfg.tpm, bucketAt: now, recent: [], blockedUntil: 0, status: { state: 'unchecked', message: 'The AI provider has not been contacted yet.', checkedAt: null, lastSuccessAt: null } };
  if (base.daily.day !== day(now)) base.daily = { day: day(now), requests: 0, tokens: 0 };
  return base;
}

export interface Deferral {
  delayMs: number;
  reason: string;
}

export interface GateOptions {
  store: Store;
  cfg: LimitConfig;
  state: LimitState;
  /** Absolute time after which no new model request may start in this invocation. */
  deadline: number;
  /** Longest wait that is spent inside the function. */
  inlineMs?: number;
  /** False when the job already waited too often without progress: provider errors then end the job. */
  mayDefer: boolean;
  isCancelled: () => Promise<boolean>;
  onDefer: (d: Deferral) => void;
  now?: () => number;
}

export class DeferringGate implements RequestGate {
  private chain: Promise<unknown> = Promise.resolve();
  private stopped = false;
  private readonly now: () => number;
  private readonly inline: number;
  completed = 0;
  tokens = 0;

  constructor(private readonly o: GateOptions) {
    this.now = o.now ?? Date.now;
    this.inline = o.inlineMs ?? 4_000;
  }

  private save() {
    return this.o.store.set(LIMITS_KEY, this.o.state);
  }

  private defer(delayMs: number, reason: string): never {
    this.stopped = true;
    this.o.onDefer({ delayMs, reason });
    // The engine treats this as a cancellation and stops at once; the worker discards that outcome.
    throw new LlmError('cancelled', 'Continues in a later background run.');
  }

  private checkDaily(estimate: number, useReserve: boolean) {
    const { cfg, state: s } = this.o;
    if (s.daily.day !== day(this.now())) s.daily = { day: day(this.now()), requests: 0, tokens: 0 };
    const reserve = useReserve ? 0 : cfg.reserveRequests;
    if (s.daily.requests >= cfg.rpd - reserve) throw new LlmError('quota-exhausted', `The daily AI request allowance of this installation is used up (${s.daily.requests} requests today).`);
    if (s.daily.tokens + estimate > cfg.tpd) throw new LlmError('quota-exhausted', `The daily AI token allowance of this installation would be exceeded (${s.daily.tokens.toLocaleString('en-US')} of ${cfg.tpd.toLocaleString('en-US')} used today).`);
  }

  private waitNeeded(estimate: number): { ms: number; reason: string } {
    const { cfg, state: s } = this.o;
    const t = this.now();
    s.bucket = Math.min(cfg.tpm, s.bucket + ((t - s.bucketAt) * cfg.tpm) / 60_000);
    s.bucketAt = t;
    s.recent = s.recent.filter((x) => t - x < 60_000);
    let ms = 0;
    let reason = 'tokens-per-minute';
    if (s.bucket < estimate) ms = Math.ceil(((estimate - s.bucket) * 60_000) / cfg.tpm) + 250;
    if (s.recent.length >= cfg.rpm && s.recent[0] + 60_250 - t > ms) { ms = s.recent[0] + 60_250 - t; reason = 'requests-per-minute'; }
    if (s.blockedUntil - t > ms) { ms = s.blockedUntil - t; reason = 'provider-retry-after'; }
    return { ms, reason };
  }

  run<T>(estimate: number, fn: () => Promise<{ value: T; usedTokens: number; headers?: RateHeaders }>, signal?: AbortSignal, opts: { useReserve?: boolean } = {}): Promise<T> {
    const { cfg, state: s } = this.o;
    if (estimate > cfg.tpm) return Promise.reject(new LlmError('too-large', `A single request of ~${estimate} tokens exceeds the ${cfg.tpm} tokens-per-minute limit; it must be split.`));
    const job = this.chain.then(async () => {
      if (this.stopped || signal?.aborted) throw new LlmError('cancelled', 'The request was cancelled.');
      if (await this.o.isCancelled()) throw new LlmError('cancelled', 'The request was cancelled.');
      this.checkDaily(estimate, !!opts.useReserve);
      for (;;) {
        const w = this.waitNeeded(estimate);
        if (w.ms <= 0) break;
        if (w.ms > this.inline) { await this.save(); this.defer(w.ms, w.reason); }
        await sleep(w.ms, signal);
      }
      if (this.now() >= this.o.deadline) { await this.save(); this.defer(0, 'continuing'); }
      s.bucket -= estimate;
      s.recent.push(this.now());
      try {
        const r = await fn();
        s.daily.requests++;
        s.daily.tokens += r.usedTokens;
        this.completed++;
        this.tokens += r.usedTokens;
        this.waitNeeded(0);
        s.bucket = Math.max(0, Math.min(cfg.tpm, s.bucket + estimate - r.usedTokens));
        if (r.headers?.remainingTokens !== undefined) s.bucket = Math.min(s.bucket, r.headers.remainingTokens);
        s.remaining = { requests: r.headers?.remainingRequests, tokens: r.headers?.remainingTokens, at: this.now() };
        return r.value;
      } catch (e) {
        s.daily.requests++;
        s.bucket = Math.min(cfg.tpm, s.bucket + estimate * 0.5);
        throw e;
      } finally {
        await this.save();
      }
    });
    this.chain = job.catch(() => undefined);
    return job;
  }

  async backoff(ms: number, reason: 'provider-retry-after' | 'provider-backoff', signal?: AbortSignal): Promise<void> {
    const s = this.o.state;
    if (reason === 'provider-retry-after') {
      s.blockedUntil = this.now() + ms;
      s.bucket = 0;
      s.bucketAt = this.now();
    }
    await this.save();
    if (!this.o.mayDefer) throw new LlmError(reason === 'provider-retry-after' ? 'rate-limited' : 'provider-unavailable', 'The AI provider kept refusing requests. Completed work is saved.');
    if (ms > this.inline || this.now() + ms >= this.o.deadline) this.defer(ms, reason);
    await sleep(ms, signal);
  }
}

/** Stored outcome of one model request, reused when the same job continues in a later invocation. */
type Memo = { ok: ChatResponse } | { err: { message: string; failedGeneration?: string; truncated?: boolean } };

/**
 * Replays completed model requests of this job instead of repeating them. Every reply is stored before the engine
 * uses it, so an interrupted or deferred run continues exactly where it stopped without spending tokens twice.
 */
export class ReplayLlm implements LlmProvider {
  private seen = new Map<string, number>();
  constructor(private readonly inner: LlmProvider, private readonly hash: (s: string) => string, private readonly io: { get(id: string): Promise<Memo | undefined>; set(id: string, m: Memo): Promise<void> }) {}
  get provider() {
    return this.inner.provider;
  }
  get model() {
    return this.inner.model;
  }
  async chat(req: ChatRequest): Promise<ChatResponse> {
    const h = this.hash(JSON.stringify([req.role, req.purpose, req.messages, req.jsonSchema?.name, req.tools?.map((t) => t.name), req.toolChoice, req.maxCompletionTokens])).slice(0, 32);
    const n = this.seen.get(h) ?? 0;
    this.seen.set(h, n + 1);
    const id = `${h}:${n}`;
    const hit = await this.io.get(id);
    if (hit) {
      if ('ok' in hit) return hit.ok;
      throw Object.assign(new LlmError('invalid-output', hit.err.message), { failedGeneration: hit.err.failedGeneration, truncated: hit.err.truncated });
    }
    try {
      const r = await this.inner.chat(req);
      await this.io.set(id, { ok: r });
      return r;
    } catch (e) {
      const x = e as LlmError & { failedGeneration?: string; truncated?: boolean };
      if (e instanceof LlmError && e.code === 'invalid-output') await this.io.set(id, { err: { message: x.message, failedGeneration: x.failedGeneration, truncated: x.truncated } });
      throw e;
    }
  }
}
