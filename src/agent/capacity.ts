import type { Assumption, CapacityMetric, CapacityRow } from './schemas';

/**
 * Deterministic capacity arithmetic. The model proposes formulas over assumption keys; this module evaluates them
 * with a small, safe expression parser (numbers, identifiers, + - * / ^, parentheses, min/max/ceil/floor/round/sqrt).
 * No eval, no property access, no function calls other than the allowlist.
 */

type Tok = { t: 'num'; v: number } | { t: 'id'; v: string } | { t: 'op'; v: string };

function tokenize(src: string): Tok[] {
  const out: Tok[] = [];
  let i = 0;
  while (i < src.length) {
    const c = src[i];
    if (/\s/.test(c)) { i++; continue; }
    const num = /^(\d+(?:\.\d+)?(?:e[+-]?\d+)?)/i.exec(src.slice(i));
    if (num) { out.push({ t: 'num', v: Number(num[1]) }); i += num[1].length; continue; }
    const id = /^[A-Za-z_][A-Za-z0-9_]*/.exec(src.slice(i));
    if (id) { out.push({ t: 'id', v: id[0] }); i += id[0].length; continue; }
    if ('+-*/^(),'.includes(c)) { out.push({ t: 'op', v: c }); i++; continue; }
    throw new Error(`Unexpected character "${c}" in formula`);
  }
  return out;
}

const FUNCS: Record<string, (...a: number[]) => number> = {
  min: Math.min,
  max: Math.max,
  ceil: Math.ceil,
  floor: Math.floor,
  round: Math.round,
  sqrt: Math.sqrt,
};

export function evaluate(formula: string, vars: Record<string, number>): number {
  const toks = tokenize(formula);
  let p = 0;
  const peek = () => toks[p];
  const eat = (v?: string) => {
    const t = toks[p++];
    if (!t || (v && !(t.t === 'op' && t.v === v))) throw new Error(`Expected "${v ?? 'token'}" in formula`);
    return t;
  };
  const expr = (): number => {
    let v = term();
    while (peek()?.t === 'op' && (peek()!.v === '+' || peek()!.v === '-')) {
      const op = eat().v;
      const r = term();
      v = op === '+' ? v + r : v - r;
    }
    return v;
  };
  const term = (): number => {
    let v = power();
    while (peek()?.t === 'op' && (peek()!.v === '*' || peek()!.v === '/')) {
      const op = eat().v;
      const r = power();
      v = op === '*' ? v * r : v / r;
    }
    return v;
  };
  const power = (): number => {
    const b = unary();
    if (peek()?.t === 'op' && peek()!.v === '^') {
      eat();
      return b ** power();
    }
    return b;
  };
  const unary = (): number => {
    if (peek()?.t === 'op' && peek()!.v === '-') { eat(); return -unary(); }
    return atom();
  };
  const atom = (): number => {
    const t = eat();
    if (t.t === 'num') return t.v;
    if (t.t === 'op' && t.v === '(') { const v = expr(); eat(')'); return v; }
    if (t.t === 'id') {
      if (peek()?.t === 'op' && peek()!.v === '(') {
        const fn = Object.prototype.hasOwnProperty.call(FUNCS, t.v.toLowerCase()) ? FUNCS[t.v.toLowerCase()] : undefined;
        if (!fn) throw new Error(`Unknown function ${t.v}`);
        eat('(');
        const args = [expr()];
        while (peek()?.t === 'op' && peek()!.v === ',') { eat(); args.push(expr()); }
        eat(')');
        return fn(...args);
      }
      if (!Object.prototype.hasOwnProperty.call(vars, t.v) || typeof vars[t.v] !== 'number') throw new Error(`Unknown variable ${t.v}`);
      return vars[t.v];
    }
    throw new Error('Malformed formula');
  };
  const v = expr();
  if (p !== toks.length) throw new Error('Unexpected trailing tokens in formula');
  return v;
}

export function formulaVariables(formula: string): string[] {
  try {
    return [...new Set(tokenize(formula).filter((t) => t.t === 'id' && !(t.v.toLowerCase() in FUNCS)).map((t) => String(t.v)))];
  } catch {
    return [];
  }
}

/** Evaluates metrics in order; later metrics may reference earlier ones. Overrides support isolated what-if scenarios. */
export function computeCapacity(assumptions: Assumption[], metrics: CapacityMetric[], overrides: Record<string, number> = {}): CapacityRow[] {
  const vars: Record<string, number> = {};
  for (const a of assumptions) vars[a.key] = a.value;
  for (const [k, v] of Object.entries(overrides)) vars[k] = v;
  return metrics.map((m) => {
    try {
      const v = evaluate(m.formula, vars);
      if (!Number.isFinite(v)) throw new Error('Result is not a finite number');
      vars[m.key] = v;
      return { ...m, value: v };
    } catch (e) {
      return { ...m, value: null, error: (e as Error).message };
    }
  });
}

// ───────────────────────── Units & formatting ─────────────────────────

const BYTE_UNITS = ['B', 'KB', 'MB', 'GB', 'TB', 'PB'];

/** Human formatting with unit conversion for byte quantities (1 KB = 1,000 B, decimal SI). */
export function formatQuantity(value: number | null, unit: string): string {
  if (value === null || !Number.isFinite(value)) return '—';
  const u = unit.trim();
  const byteMatch = /^(bytes?|B)(\b.*)?$/i.exec(u);
  if (byteMatch) {
    let v = value;
    let i = 0;
    while (Math.abs(v) >= 1000 && i < BYTE_UNITS.length - 1) { v /= 1000; i++; }
    return `${fmtNumber(v)} ${BYTE_UNITS[i]}${(byteMatch[2] ?? '').trim() ? ` ${(byteMatch[2] ?? '').trim()}` : ''}`;
  }
  return `${fmtNumber(value)}${u ? ` ${u}` : ''}`;
}

export function fmtNumber(n: number): string {
  const a = Math.abs(n);
  if (a >= 100) return Math.round(n).toLocaleString('en-US');
  if (a >= 10) return n.toLocaleString('en-US', { maximumFractionDigits: 1 });
  if (a >= 1) return n.toLocaleString('en-US', { maximumFractionDigits: 2 });
  if (a === 0) return '0';
  return n.toPrecision(2);
}

/** Validates model-proposed capacity formulas: identifiers must be assumptions or earlier metrics. */
export function validateCapacityModel(assumptions: Assumption[], metrics: CapacityMetric[]): string[] {
  const known = new Set(assumptions.map((a) => a.key));
  const problems: string[] = [];
  for (const m of metrics) {
    if (!/^[a-z][a-z0-9_]*$/.test(m.key)) problems.push(`Metric key "${m.key}" must be snake_case.`);
    for (const v of formulaVariables(m.formula)) if (!known.has(v)) problems.push(`Metric ${m.key} uses unknown variable "${v}".`);
    try {
      tokenize(m.formula);
    } catch (e) {
      problems.push(`Metric ${m.key}: ${(e as Error).message}.`);
    }
    known.add(m.key);
  }
  return problems;
}
