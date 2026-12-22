/** Small deterministic utilities shared by every engine. No platform dependencies. */

/** FNV-1a 32-bit hash → 8 hex chars. Deterministic across runtimes. */
export function hash(input: string): string {
  let h = 0x811c9dc5;
  for (let i = 0; i < input.length; i++) {
    h ^= input.charCodeAt(i);
    h = Math.imul(h, 0x01000193);
  }
  return (h >>> 0).toString(16).padStart(8, '0');
}

export function stableHash(value: unknown): string {
  return hash(JSON.stringify(value));
}

export function slug(s: string, max = 40): string {
  return s
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, max)
    .replace(/-+$/g, '');
}

export function pad(n: number, width = 3): string {
  return String(n).padStart(width, '0');
}

export function uid(prefix = ''): string {
  const r = Math.random().toString(36).slice(2, 10);
  const t = Date.now().toString(36);
  return `${prefix}${t}${r}`;
}

export const STOPWORDS = new Set(
  (
    'a an the and or but if then else of to in on at by for with from into onto over under as is are was were be been being ' +
    'must should shall will would can could may might need needs able allow allowed system platform service services ' +
    'their its it this that these those they them we our us you your he she his her each every any all some no not only ' +
    'than within after before when while where which who whom whose what why how per via also such more most less least very ' +
    'members member users user customers customer team teams one two three new existing provide provides support supports ' +
    'have has had do does did done using use used make made ensure including include includes based without within across'
  ).split(/\s+/),
);

export function tokenize(text: string): string[] {
  return text
    .toLowerCase()
    .replace(/[^a-z0-9%.\s-]/g, ' ')
    .split(/\s+/)
    .map((t) => t.replace(/^[-.]+|[-.]+$/g, ''))
    .filter((t) => t.length > 1 && !STOPWORDS.has(t));
}

/** Light stemming so "messages"/"messaging"/"message" collide. */
export function stem(t: string): string {
  return t
    .replace(/(ies)$/, 'y')
    .replace(/(ing|ed|es|s)$/, '')
    .replace(/(ation)$/, 'ate');
}

export function stems(text: string): Set<string> {
  return new Set(tokenize(text).map(stem));
}

export function jaccard(a: Set<string>, b: Set<string>): number {
  if (!a.size || !b.size) return 0;
  let inter = 0;
  for (const x of a) if (b.has(x)) inter++;
  return inter / (a.size + b.size - inter);
}

export function uniq<T>(xs: T[]): T[] {
  return Array.from(new Set(xs));
}

export function clamp(n: number, lo: number, hi: number): number {
  return Math.max(lo, Math.min(hi, n));
}

export function round(n: number, digits = 0): number {
  const f = Math.pow(10, digits);
  return Math.round(n * f) / f;
}

/** Human formatting: 1_800_000 → "1.8M". */
export function fmtNum(n: number): string {
  const abs = Math.abs(n);
  if (abs >= 1e12) return `${round(n / 1e12, 1)}T`;
  if (abs >= 1e9) return `${round(n / 1e9, 1)}B`;
  if (abs >= 1e6) return `${round(n / 1e6, 1)}M`;
  if (abs >= 1e4) return `${round(n / 1e3, 1)}K`;
  if (abs >= 100) return Math.round(n).toLocaleString('en-US');
  return `${round(n, 2)}`;
}

export function fmtBytes(bytes: number): string {
  const units = ['B', 'KB', 'MB', 'GB', 'TB', 'PB'];
  let i = 0;
  let v = bytes;
  while (v >= 1024 && i < units.length - 1) {
    v /= 1024;
    i++;
  }
  return `${round(v, v >= 100 ? 0 : 1)} ${units[i]}`;
}

export function fmtUsd(n: number): string {
  return `$${Math.round(n).toLocaleString('en-US')}`;
}

export function nowIso(): string {
  return new Date().toISOString();
}

export function sum(xs: number[]): number {
  return xs.reduce((a, b) => a + b, 0);
}

export function groupBy<T, K extends string>(xs: T[], key: (x: T) => K): Record<K, T[]> {
  const out = {} as Record<K, T[]>;
  for (const x of xs) (out[key(x)] ||= []).push(x);
  return out;
}

/** Collapse whitespace and trim. */
export function clean(s: string): string {
  return s.replace(/\s+/g, ' ').trim();
}

export function sentenceCase(s: string): string {
  const c = clean(s);
  return c.charAt(0).toUpperCase() + c.slice(1);
}

/** Shorten a requirement statement into a title. */
export function titleFrom(statement: string, max = 72): string {
  let s = clean(statement)
    .replace(/^(the system|the platform|the service|members|customers|users|the checkout api|order services|all traffic)\s+(must|should|shall|will|can|may)\s+(be able to\s+)?/i, '')
    .replace(/^(must|should|shall)\s+/i, '')
    .replace(/\.$/, '');
  s = sentenceCase(s);
  if (s.length <= max) return s;
  const cut = s.slice(0, max);
  return cut.slice(0, cut.lastIndexOf(' ')) + '…';
}
