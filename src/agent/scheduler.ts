import { LlmError, sleep } from './llm';

/**
 * Central, rate-limit-aware request scheduler. One request in flight at a time; requests wait (cancellably) for
 * the per-minute request and token windows, and daily budgets are enforced locally before the provider refuses.
 * Provider rate-limit headers re-synchronise the local estimates after every response.
 */

export interface LimitConfig {
  rpm: number;
  rpd: number;
  tpm: number;
  tpd: number;
  /** Requests to keep in reserve each day so the user can still talk to the Studio after heavy generation. */
  reserveRequests: number;
}

export interface DailyUsage {
  day: string; // UTC yyyy-mm-dd
  requests: number;
  tokens: number;
}

export interface RateHeaders {
  remainingRequests?: number; // per day (Groq: x-ratelimit-remaining-requests)
  remainingTokens?: number; // per minute (Groq: x-ratelimit-remaining-tokens)
  resetTokensMs?: number;
  resetRequestsMs?: number;
}

export interface SchedulerStatus {
  phase: 'idle' | 'running' | 'waiting';
  waitingReason?: 'requests-per-minute' | 'tokens-per-minute' | 'provider-retry-after' | 'provider-backoff';
  waitUntil?: number;
  queued: number;
  daily: DailyUsage;
  limits: LimitConfig;
  providerRemaining?: { requests?: number; tokens?: number; at: number };
}

export interface UsageStore {
  load(): DailyUsage | null;
  save(u: DailyUsage): void;
}

const today = () => new Date().toISOString().slice(0, 10);

export class RequestScheduler {
  private chain: Promise<unknown> = Promise.resolve();
  private recent: number[] = [];
  private bucket: number;
  private bucketAt = Date.now();
  private queued = 0;
  private status: SchedulerStatus;
  private daily: DailyUsage;

  constructor(private readonly cfg: LimitConfig, private readonly store?: UsageStore, private readonly now: () => number = Date.now) {
    this.bucket = cfg.tpm;
    const saved = store?.load();
    this.daily = saved && saved.day === today() ? saved : { day: today(), requests: 0, tokens: 0 };
    this.status = { phase: 'idle', queued: 0, daily: this.daily, limits: cfg };
  }

  getStatus(): SchedulerStatus {
    this.rollDay();
    return { ...this.status, queued: this.queued, daily: { ...this.daily }, limits: this.cfg };
  }

  private rollDay() {
    if (this.daily.day !== today()) {
      this.daily = { day: today(), requests: 0, tokens: 0 };
      this.store?.save(this.daily);
    }
  }

  private refill() {
    const t = this.now();
    this.bucket = Math.min(this.cfg.tpm, this.bucket + ((t - this.bucketAt) * this.cfg.tpm) / 60_000);
    this.bucketAt = t;
  }

  /** Checks daily budgets. Throws quota-exhausted without contacting the provider. */
  assertDailyBudget(estimate: number, opts: { useReserve?: boolean } = {}) {
    this.rollDay();
    const reqLimit = this.cfg.rpd - (opts.useReserve ? 0 : this.cfg.reserveRequests);
    const pr = this.status.providerRemaining;
    if (this.daily.requests >= reqLimit || (pr?.requests !== undefined && pr.requests <= (opts.useReserve ? 0 : this.cfg.reserveRequests) && this.now() - pr.at < 3_600_000))
      throw new LlmError('quota-exhausted', `The daily request allowance for the AI model is used up (${this.daily.requests} requests today${opts.useReserve ? '' : `, ${this.cfg.reserveRequests} kept in reserve for Studio conversation`}).`);
    if (this.daily.tokens + estimate > this.cfg.tpd)
      throw new LlmError('quota-exhausted', `The daily token allowance for the AI model would be exceeded (${this.daily.tokens.toLocaleString('en-US')} of ${this.cfg.tpd.toLocaleString('en-US')} used today).`);
  }

  /**
   * Runs fn when the per-minute windows allow a request of `estimate` tokens. Serialised: one request at a time.
   * fn returns the actual token usage and the provider's rate headers.
   */
  run<T>(estimate: number, fn: () => Promise<{ value: T; usedTokens: number; headers?: RateHeaders }>, signal?: AbortSignal, opts: { useReserve?: boolean } = {}): Promise<T> {
    if (estimate > this.cfg.tpm) return Promise.reject(new LlmError('too-large', `A single request of ~${estimate} tokens exceeds the ${this.cfg.tpm} tokens-per-minute limit; it must be split.`));
    this.queued++;
    const job = this.chain.then(async () => {
      this.queued--;
      if (signal?.aborted) throw new LlmError('cancelled', 'The request was cancelled.');
      this.assertDailyBudget(estimate, opts);
      // Requests per minute
      for (;;) {
        const t = this.now();
        this.recent = this.recent.filter((x) => t - x < 60_000);
        if (this.recent.length < this.cfg.rpm) break;
        const until = this.recent[0] + 60_000 + 50;
        await this.wait(until, 'requests-per-minute', signal);
      }
      // Tokens per minute (token bucket refilled continuously)
      for (;;) {
        this.refill();
        if (this.bucket >= estimate) break;
        const ms = Math.ceil(((estimate - this.bucket) * 60_000) / this.cfg.tpm) + 100;
        await this.wait(this.now() + ms, 'tokens-per-minute', signal);
      }
      this.bucket -= estimate;
      this.recent.push(this.now());
      this.status = { ...this.status, phase: 'running', waitingReason: undefined, waitUntil: undefined };
      try {
        const r = await fn();
        this.record(r.usedTokens, estimate, r.headers);
        return r.value;
      } catch (e) {
        // A failed request still counts against the request windows; give back the unused token reservation.
        this.daily.requests++;
        this.store?.save(this.daily);
        this.refill();
        this.bucket = Math.min(this.cfg.tpm, this.bucket + estimate * 0.5);
        throw e;
      } finally {
        this.status = { ...this.status, phase: this.queued > 0 ? 'waiting' : 'idle' };
      }
    });
    this.chain = job.catch(() => undefined);
    return job;
  }

  /** Waits for a provider-imposed delay (Retry-After or backoff), visible in the status. */
  async backoff(ms: number, reason: 'provider-retry-after' | 'provider-backoff', signal?: AbortSignal) {
    await this.wait(this.now() + ms, reason, signal);
    this.status = { ...this.status, phase: 'idle', waitingReason: undefined, waitUntil: undefined };
    if (reason === 'provider-retry-after') {
      // The provider's window was full: assume the bucket is empty at this point.
      this.bucket = 0;
      this.bucketAt = this.now();
    }
  }

  private async wait(until: number, reason: SchedulerStatus['waitingReason'], signal?: AbortSignal) {
    this.status = { ...this.status, phase: 'waiting', waitingReason: reason, waitUntil: until };
    const ms = Math.max(0, until - this.now());
    await sleep(ms, signal);
  }

  private record(used: number, estimate: number, h?: RateHeaders) {
    this.rollDay();
    this.daily.requests++;
    this.daily.tokens += used;
    this.store?.save(this.daily);
    this.refill();
    this.bucket = Math.max(0, Math.min(this.cfg.tpm, this.bucket + estimate - used));
    if (h) {
      if (h.remainingTokens !== undefined) this.bucket = Math.min(this.bucket, h.remainingTokens);
      this.status = { ...this.status, providerRemaining: { requests: h.remainingRequests, tokens: h.remainingTokens, at: this.now() } };
    }
  }
}
