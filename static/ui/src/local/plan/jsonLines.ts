/**
 * Line model for the read-only Raw JSON view. Produces exactly the lines of JSON.stringify(value, null, 2) (tests
 * assert this), with syntax tokens, foldable ranges and the line range of every work-item object, so the raw view
 * can fold, search, virtualise and scroll to a selected work item without re-parsing.
 */

export type TokKind = 'key' | 'str' | 'num' | 'bool' | 'null' | 'punct' | 'ws';
export interface Tok { k: TokKind; t: string }
export interface JLine {
  toks: Tok[];
  indent: number;
  /** Line index where the block opened on this line ends (for folding); undefined when not foldable. */
  foldEnd?: number;
  /** Short preview shown when folded, e.g. "12 items" or "TASK-012". */
  foldLabel?: string;
  closer?: string;
}
export interface JModel {
  lines: JLine[];
  /** ref → [startLine, endLine] of its object. */
  items: Map<string, [number, number]>;
  /** For every line, the ref of the innermost work item that contains it (or null). */
  owner: (string | null)[];
}

const isItem = (v: unknown): v is { ref: string; uuid: string; type: string } => !!v && typeof v === 'object' && !Array.isArray(v) && typeof (v as { ref?: unknown }).ref === 'string' && typeof (v as { uuid?: unknown }).uuid === 'string' && typeof (v as { type?: unknown }).type === 'string';

export function buildJsonLines(value: unknown): JModel {
  const lines: JLine[] = [];
  const items = new Map<string, [number, number]>();
  const stack: string[] = [];
  const owner: (string | null)[] = [];
  const push = (l: JLine) => { lines.push(l); owner.push(stack[stack.length - 1] ?? null); };
  const prim = (v: unknown): Tok => (typeof v === 'string' ? { k: 'str', t: JSON.stringify(v) } : typeof v === 'number' ? { k: 'num', t: JSON.stringify(v) } : typeof v === 'boolean' ? { k: 'bool', t: String(v) } : { k: 'null', t: 'null' });

  const emit = (v: unknown, indent: number, key: string | null, comma: boolean) => {
    const pre: Tok[] = [{ k: 'ws', t: ' '.repeat(indent * 2) }];
    if (key !== null) pre.push({ k: 'key', t: JSON.stringify(key) }, { k: 'punct', t: ': ' });
    const end = comma ? ',' : '';
    if (v === undefined || typeof v === 'function') return; // JSON.stringify omits these in objects
    if (v === null || typeof v !== 'object') return push({ toks: [...pre, prim(v), ...(end ? [{ k: 'punct' as const, t: end }] : [])], indent });
    const arr = Array.isArray(v);
    const entries = arr ? (v as unknown[]).map((x, i) => [String(i), x === undefined ? null : x] as const) : Object.entries(v as Record<string, unknown>).filter(([, x]) => x !== undefined && typeof x !== 'function');
    const [o, c] = arr ? ['[', ']'] : ['{', '}'];
    if (!entries.length) return push({ toks: [...pre, { k: 'punct', t: `${o}${c}${end}` }], indent });
    const item = !arr && isItem(v);
    if (item) stack.push((v as { ref: string }).ref);
    const start = lines.length;
    push({ toks: [...pre, { k: 'punct', t: o }], indent, closer: `${c}${end}`, foldLabel: item ? `${(v as { ref: string }).ref} …` : arr ? `${entries.length} item${entries.length === 1 ? '' : 's'}` : `${entries.length} key${entries.length === 1 ? '' : 's'}` });
    entries.forEach(([k, x], i) => emit(x, indent + 1, arr ? null : k, i < entries.length - 1));
    push({ toks: [{ k: 'ws', t: ' '.repeat(indent * 2) }, { k: 'punct', t: `${c}${end}` }], indent });
    lines[start].foldEnd = lines.length - 1;
    if (item) {
      items.set((v as { ref: string }).ref, [start, lines.length - 1]);
      stack.pop();
    }
  };
  emit(value, 0, null, false);
  return { lines, items, owner };
}

export const lineText = (l: JLine) => l.toks.map((t) => t.t).join('');
