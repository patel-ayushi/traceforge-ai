import type { z } from 'zod';
import { estimateTokens, LlmError, type AgentRole, type ChatResponse, type LlmProvider, type Message } from '../llm';
import { REQUEST_TOKEN_BUDGET, type CallStats } from '../llmjson';
import { strictJsonSchema } from '../schemas';
import type { PlanDiagnostics } from './types';

/**
 * Engineering-planning model calls. Isolated from the shared structuredCall used by the Design Studio, because
 * planning outputs are long lists where a cut-off reply must never be mistaken for a finished one:
 *  - truncation is detected from the provider (finish reason, rejection message) and from the JSON structure;
 *  - complete entries of a cut-off reply are kept, the possibly incomplete last one is not;
 *  - the next request asks only for what is still missing, so earlier output is never resent or replaced and the
 *    output allowance does not shrink;
 *  - the number of requests is bounded, and an unfinished list is reported as unfinished.
 */

export interface PlanCallContext {
  llm: LlmProvider;
  projectId: string;
  signal?: AbortSignal;
  stats: CallStats;
  diagnostics: PlanDiagnostics;
}

export function newDiagnostics(): PlanDiagnostics {
  return { calls: [], requests: 0, actualTokens: 0, estimatedTokens: 0, truncations: 0, retries: 0, repairRounds: 0, normalizedFields: [], rejectedItems: [], ownershipAssignedByApplication: [], unresolved: [], finalStatus: 'running' };
}

type Json = Record<string, unknown>;
const isObj = (v: unknown): v is Json => !!v && typeof v === 'object' && !Array.isArray(v);

/** Removes the last element of the last non-empty top-level list: after a cut-off its completeness cannot be proven. */
function dropLastEntry(data: Json): void {
  const lists = Object.keys(data).filter((k) => Array.isArray(data[k]) && (data[k] as unknown[]).length);
  const last = lists[lists.length - 1];
  if (last) data[last] = (data[last] as unknown[]).slice(0, -1);
}

/** Recovers the complete top-level fields and list entries of a cut-off JSON object. Incomplete entries are left out. */
export function salvageJson(raw: string): Json | null {
  const start = raw.indexOf('{');
  if (start < 0) return null;
  const stack: string[] = [];
  let inStr = false;
  let esc = false;
  let cut = -1;
  let closers = '';
  for (let i = start; i < raw.length; i++) {
    const c = raw[i];
    if (inStr) {
      if (esc) esc = false;
      else if (c === '\\') esc = true;
      else if (c === '"') inStr = false;
      continue;
    }
    if (c === '"') inStr = true;
    else if (c === '{' || c === '[') stack.push(c === '{' ? '}' : ']');
    else if (c === '}' || c === ']') {
      if (stack.pop() !== c) return null;
      if (!stack.length) { cut = i + 1; closers = ''; break; }
      if (stack.length === 1 || (stack.length === 2 && stack[1] === ']')) {
        cut = i + 1;
        closers = [...stack].reverse().join('');
      }
    }
  }
  if (cut < 0) return null;
  try {
    const v = JSON.parse(raw.slice(start, cut) + closers) as unknown;
    return isObj(v) ? v : null;
  } catch {
    return null;
  }
}

export interface PlanReply {
  data: Json | null;
  truncated: boolean;
  finishReason: string;
}

export interface PlanRequest {
  role?: AgentRole;
  stage: string;
  purpose: string;
  name: string;
  schema: z.ZodType;
  system: string;
  user: string;
  maxCompletionTokens: number;
  minCompletionTokens: number;
  requirementIds: string[];
  attempt?: number;
}

/** One provider request. Unusable output is returned (never thrown); provider and limit errors are thrown. */
export async function planRequest(ctx: PlanCallContext, o: PlanRequest): Promise<PlanReply> {
  const jsonSchema = strictJsonSchema(o.schema);
  const messages: Message[] = [{ role: 'system', content: o.system }, { role: 'user', content: o.user }];
  const input = estimateTokens(messages, JSON.stringify(jsonSchema));
  const max = Math.min(o.maxCompletionTokens, REQUEST_TOKEN_BUDGET - input);
  if (max < o.minCompletionTokens) throw new LlmError('too-large', `The ${o.purpose} request is too large for the per-minute token limit (~${input} input tokens).`);
  const d = ctx.diagnostics;
  const call: PlanDiagnostics['calls'][number] = { stage: o.stage, purpose: o.purpose, attempt: o.attempt ?? 1, estimatedInputTokens: input, maxOutputTokens: max, promptTokens: 0, completionTokens: 0, usage: 'unavailable', finishReason: '', truncated: false, requirementIds: o.requirementIds, outcome: 'error' };
  d.calls.push(call);
  if ((o.attempt ?? 1) > 1) d.retries++;
  let raw = '';
  let providerTruncated = false;
  try {
    const r: ChatResponse = await ctx.llm.chat({ role: o.role ?? 'engineering-planner', purpose: o.purpose, messages, jsonSchema: { name: o.name, schema: jsonSchema }, maxCompletionTokens: max, signal: ctx.signal, projectId: ctx.projectId });
    raw = r.content;
    ctx.stats.requests += r.cached ? 0 : 1;
    ctx.stats.cached += r.cached ? 1 : 0;
    ctx.stats.tokens += r.usage.totalTokens;
    ctx.stats.latencyMs += r.latencyMs;
    d.requests += r.cached ? 0 : 1;
    d.actualTokens += r.usage.totalTokens;
    call.promptTokens = r.usage.promptTokens;
    call.completionTokens = r.usage.completionTokens;
    call.usage = 'actual';
    call.finishReason = r.finishReason;
    providerTruncated = r.finishReason === 'length';
  } catch (e) {
    if (!(e instanceof LlmError) || e.code !== 'invalid-output') {
      call.finishReason = e instanceof LlmError ? e.code : 'error';
      throw e;
    }
    // The provider generated output and then refused it. Whatever is complete is still used, and nothing is assumed finished.
    const x = e as LlmError & { failedGeneration?: string; truncated?: boolean };
    raw = x.failedGeneration ?? '';
    providerTruncated = !!x.truncated;
    ctx.stats.requests += 1;
    d.requests += 1;
    const est = input + Math.min(max, Math.ceil(raw.length / 3.6));
    d.estimatedTokens += est;
    call.usage = 'estimated';
    call.promptTokens = input;
    call.completionTokens = est - input;
    call.finishReason = providerTruncated ? 'provider-rejected (length)' : 'provider-rejected';
  }
  let data: Json | null = null;
  let structural = false;
  try {
    const v = JSON.parse(raw) as unknown;
    data = isObj(v) ? v : null;
    if (data && providerTruncated) dropLastEntry(data);
  } catch {
    data = salvageJson(raw);
    structural = /^\s*[{[]/.test(raw);
  }
  const truncated = providerTruncated || structural;
  call.truncated = truncated;
  call.outcome = truncated ? 'truncated' : data ? 'ok' : 'invalid';
  if (truncated) d.truncations++;
  return { data, truncated, finishReason: call.finishReason };
}

export interface CollectOptions<T> extends Omit<PlanRequest, 'user' | 'attempt'> {
  /** Builds the prompt; higher levels must be shorter (used when a request would not fit the budget). */
  user: (level: number) => string;
  /** Turns a reply into validated entries. `fix` describes entries that need one targeted correction. */
  parse: (data: Json, have: T[], final: boolean) => { items: T[]; fix: string | null };
  /** Short list of what is already accepted, so a follow-up never repeats it. */
  have: (items: T[]) => string;
  /** Scope still missing from the accepted entries, or null when nothing is missing. */
  remaining: (items: T[]) => string | null;
  maxRequests?: number;
}

export interface Collected<T> {
  items: T[];
  /** False when the request limit was reached before the list was finished. */
  complete: boolean;
  /** Non-list fields of the first usable reply. */
  head: Json;
}

const NOTE_CHARS = 2200;

/** Collects a list over as many small requests as it needs (bounded). Accepted entries are never replaced. */
export async function collectList<T>(ctx: PlanCallContext, o: CollectOptions<T>): Promise<Collected<T>> {
  const items: T[] = [];
  const head: Json = {};
  const max = o.maxRequests ?? 4;
  let note = '';
  let level = 0;
  let invalid = 0;
  let corrected = false;
  let split = false;
  for (let n = 1; n <= max; n++) {
    let r: PlanReply;
    for (;;) {
      try {
        r = await planRequest(ctx, { ...o, user: o.user(level) + note, attempt: n });
        break;
      } catch (e) {
        if (e instanceof LlmError && e.code === 'too-large' && level < 2) { level++; continue; }
        throw e;
      }
    }
    let fix: string | null = null;
    let gained = 0;
    if (r.data) {
      for (const [k, v] of Object.entries(r.data)) if (!Array.isArray(v) && v !== null && !(k in head)) head[k] = v;
      const p = o.parse(r.data, items, corrected || n === max);
      gained = p.items.length;
      items.push(...p.items);
      fix = p.fix;
    }
    const already = items.length ? `\nALREADY ACCEPTED (do not repeat):\n${o.have(items)}` : '';
    if (r.truncated) {
      split = true;
      note = `\n\nYour previous reply was cut off at the length limit.${gained ? ' Its complete entries were kept.' : ' None of it was usable: return at most 3 entries in this reply, with short text.'}${already}\nReturn ONLY the entries that are still missing.${o.remaining(items) ? `\nSTILL MISSING: ${o.remaining(items)}` : ' If nothing is missing, return an empty list.'}`.slice(0, NOTE_CHARS);
      continue;
    }
    if (!r.data) {
      if (++invalid >= 2) break;
      note = `\n\nYour previous reply was not valid JSON for the schema. Return valid JSON only.${already}`.slice(0, NOTE_CHARS);
      continue;
    }
    if (fix && !corrected) {
      corrected = true;
      note = `\n\nSome entries of your previous reply could not be used. Return ONLY corrected versions of these entries:\n${fix}${already}`.slice(0, NOTE_CHARS + 1800);
      continue;
    }
    // A reply that was asked to be partial is finished only when no scope is left.
    const left = split ? o.remaining(items) : null;
    if (left && gained) {
      note = `${already ? `\n${already}` : ''}\nReturn ONLY the entries that are still missing.\nSTILL MISSING: ${left}`.slice(0, NOTE_CHARS);
      continue;
    }
    return { items, complete: !left, head };
  }
  return { items, complete: false, head };
}
