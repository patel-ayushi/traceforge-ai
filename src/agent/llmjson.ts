import type { z } from 'zod';
import { estimateTokens, LlmError, type AgentRole, type LlmProvider, type Message } from './llm';
import { strictJsonSchema } from './schemas';

/**
 * Structured model call: strict JSON schema output, zod validation, optional semantic validation, and at most one
 * correction round. Keeps every request inside the per-request token budget by shrinking the output reservation.
 */

export interface CallStats {
  requests: number;
  tokens: number;
  cached: number;
  latencyMs: number;
}

export function newStats(): CallStats {
  return { requests: 0, tokens: 0, cached: 0, latencyMs: 0 };
}

export const REQUEST_TOKEN_BUDGET = 7600;

export async function structuredCall<S extends z.ZodType>(
  llm: LlmProvider,
  opts: {
    role: AgentRole;
    purpose: string;
    name: string;
    schema: S;
    system: string;
    user: string;
    maxCompletionTokens: number;
    minCompletionTokens?: number;
    signal?: AbortSignal;
    cacheable?: boolean;
    projectId?: string;
    stats?: CallStats;
    budget?: number;
    /** Semantic checks; returned strings are fed back to the model once. */
    validate?: (v: z.infer<S>) => string[];
    /** Optional clean-up of the parsed JSON before schema validation. Callers that omit it are unaffected. */
    prepare?: (parsed: unknown) => unknown;
  },
): Promise<{ value: z.infer<S>; problems: string[] }> {
  const jsonSchema = strictJsonSchema(opts.schema);
  const budget = opts.budget ?? REQUEST_TOKEN_BUDGET;
  const ask = async (messages: Message[], cacheable: boolean) => {
    const input = estimateTokens(messages, JSON.stringify(jsonSchema));
    const max = Math.min(opts.maxCompletionTokens, budget - input);
    if (max < (opts.minCompletionTokens ?? 1200)) throw new LlmError('too-large', `The ${opts.purpose} request is too large for the per-minute token limit (~${input} input tokens).`);
    const r = await llm.chat({ role: opts.role, purpose: opts.purpose, messages, jsonSchema: { name: opts.name, schema: jsonSchema }, maxCompletionTokens: max, signal: opts.signal, cacheable, projectId: opts.projectId });
    if (opts.stats) {
      opts.stats.requests += r.cached ? 0 : 1;
      opts.stats.cached += r.cached ? 1 : 0;
      opts.stats.tokens += r.usage.totalTokens;
      opts.stats.latencyMs += r.latencyMs;
    }
    return r;
  };
  let messages: Message[] = [
    { role: 'system', content: opts.system },
    { role: 'user', content: opts.user },
  ];
  const schemaText = JSON.stringify(jsonSchema);
  /**
   * Correction strategy: show the model its previous output and the problems when that still fits the per-request
   * budget; otherwise regenerate from the original prompt with the problems as additional instructions.
   */
  const correct = (raw: string, note: string) => {
    const withPrev: Message[] = [...messages, { role: 'assistant', content: raw.slice(0, 7000) }, { role: 'user', content: note }];
    if (raw && estimateTokens(withPrev, schemaText) + (opts.minCompletionTokens ?? 1200) <= budget) messages = withPrev;
    else messages = [{ role: 'system', content: opts.system }, { role: 'user', content: `${opts.user}\n\nIMPORTANT: a previous attempt was rejected. ${note}` }];
  };
  let problems: string[] = [];
  let last: z.infer<S> | null = null;
  for (let attempt = 0; attempt < 2; attempt++) {
    let raw = '';
    let finish = '';
    try {
      const r = await ask(messages, !!opts.cacheable && attempt === 0);
      raw = r.content;
      finish = r.finishReason;
    } catch (e) {
      const fg = (e as { failedGeneration?: string }).failedGeneration;
      if (e instanceof LlmError && e.code === 'invalid-output' && fg) {
        // The provider rejected the output after generation; recover it and validate/repair locally.
        raw = fg;
        finish = 'provider-rejected';
        if (opts.stats) opts.stats.requests += 1;
      } else if (e instanceof LlmError && e.code === 'invalid-output' && attempt === 0) {
        correct('', 'The output was invalid. Return valid JSON matching the schema, more concisely.');
        continue;
      } else if (last !== null && attempt > 0 && e instanceof LlmError && e.code !== 'cancelled' && e.code !== 'quota-exhausted') {
        // The semantic correction could not run; keep the schema-valid first result and report its problems.
        break;
      } else throw e;
    }
    let parsed: unknown;
    try {
      parsed = JSON.parse(raw);
    } catch {
      problems = [finish === 'length' || /truncat|max completion/i.test(finish) ? 'The output was cut off because it was too long.' : 'The output was not valid JSON (possibly cut off because it was too long).'];
      if (attempt === 0) {
        correct('', `${problems[0]} Return the complete JSON, about 30% shorter: fewer words per string, no optional detail.`);
        continue;
      }
      if (last !== null) break;
      throw new LlmError('invalid-output', `The model's ${opts.purpose} output was not valid JSON after a correction attempt.`);
    }
    if (opts.prepare) parsed = opts.prepare(parsed);
    let z = opts.schema.safeParse(parsed);
    if (!z.success) {
      const repaired = repairToSchema(opts.schema, parsed);
      if (repaired) z = repaired;
    }
    if (!z.success) {
      problems = z.error.issues.slice(0, 8).map((i) => `${i.path.join('.')}: ${i.message}`);
      if (attempt === 0) {
        correct(raw, `The JSON does not match the schema: ${problems.join('; ')}. Return corrected JSON.`);
        continue;
      }
      if (last !== null) break;
      throw new LlmError('invalid-output', `The model's ${opts.purpose} output did not match the schema after a correction attempt.`);
    }
    last = z.data;
    problems = opts.validate ? opts.validate(z.data) : [];
    if (!problems.length || attempt === 1) break;
    correct(raw, `Fix these problems and return the complete corrected JSON:\n- ${problems.slice(0, 12).join('\n- ')}`);
  }
  if (last === null) throw new LlmError('invalid-output', `No valid ${opts.purpose} output.`);
  return { value: last, problems };
}

/**
 * Schema-guided local repair for near-valid output: an invalid enum value becomes "other" when the enum allows it,
 * otherwise the offending array element is dropped. Bounded passes; returns null when the output stays invalid.
 * Never invents content.
 */
function getAt(data: unknown, path: (string | number)[]): unknown {
  let cur: unknown = data;
  for (const p of path) {
    if (cur === null || typeof cur !== 'object') return undefined;
    cur = (cur as Record<string | number, unknown>)[p];
  }
  return cur;
}

export function repairToSchema<S extends z.ZodType>(schema: S, input: unknown, passes = 8): z.ZodSafeParseSuccess<z.infer<S>> | null {
  let data: unknown;
  try {
    data = structuredClone(input);
  } catch {
    return null;
  }
  for (let i = 0; i < passes; i++) {
    const r = schema.safeParse(data);
    if (r.success) return r as z.ZodSafeParseSuccess<z.infer<S>>;
    let fixed = false;
    const issuesAt = (d: unknown, path: (string | number)[]) => {
      const rr = schema.safeParse(d);
      return rr.success ? false : rr.error.issues.some((x) => x.path.length === path.length && x.path.every((p, k) => p === path[k]));
    };
    for (const issue of r.error.issues) {
      const path = issue.path as (string | number)[];
      const values = (issue as { values?: unknown[] }).values;
      // Field-level repairs before dropping anything: a missing field becomes null (or [] for a list),
      // a lone string where a list is expected is wrapped, a list where a string is expected is joined,
      // an unknown enum value becomes "other" where the enum allows it.
      const cur = path.length ? getAt(data, path) : undefined;
      const expected = (issue as { expected?: string }).expected;
      const candidates: unknown[] = [];
      if (path.length && cur === undefined) candidates.push(null, [], ...(Array.isArray(values) && values.includes('other') ? ['other'] : []));
      else if (issue.code === 'invalid_value' && Array.isArray(values) && values.includes('other')) candidates.push('other');
      else if (expected === 'array' && typeof cur === 'string') candidates.push([cur]);
      else if (expected === 'string' && Array.isArray(cur) && cur.every((x) => typeof x === 'string')) candidates.push(cur.join('; '));
      else if (expected === 'string' && (typeof cur === 'number' || typeof cur === 'boolean')) candidates.push(String(cur));
      let ok = false;
      for (const c of candidates) {
        const trial = structuredClone(data);
        if (setAt(trial, path, c) && !issuesAt(trial, path)) { data = trial; ok = true; break; }
      }
      if (ok) { fixed = true; continue; }
      const idx = path.map((p, k) => (typeof p === 'number' ? k : -1)).filter((k) => k >= 0).pop();
      if (idx !== undefined && dropAt(data, path.slice(0, idx + 1))) { fixed = true; break; }
    }
    if (!fixed) return null;
  }
  const r = schema.safeParse(data);
  return r.success ? (r as z.ZodSafeParseSuccess<z.infer<S>>) : null;
}

function parentOf(root: unknown, path: (string | number)[]): Record<string | number, unknown> | null {
  let cur: unknown = root;
  for (const p of path.slice(0, -1)) {
    if (cur === null || typeof cur !== 'object') return null;
    cur = (cur as Record<string | number, unknown>)[p];
  }
  return cur !== null && typeof cur === 'object' ? (cur as Record<string | number, unknown>) : null;
}

function setAt(root: unknown, path: (string | number)[], value: unknown): boolean {
  const parent = parentOf(root, path);
  if (!parent || !path.length) return false;
  parent[path[path.length - 1]] = value;
  return true;
}

function dropAt(root: unknown, path: (string | number)[]): boolean {
  const parent = parentOf(root, path);
  const i = path[path.length - 1];
  if (!Array.isArray(parent) || typeof i !== 'number' || i >= parent.length) return false;
  parent.splice(i, 1);
  return true;
}
