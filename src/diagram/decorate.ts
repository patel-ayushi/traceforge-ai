import { label } from '../agent/diagrams';
import { iconSvg, resolveIcon, type CloudKey, type IconComponent } from './serviceIcons';

/**
 * Presentation-only diagram decoration. The stored Mermaid definition is never changed: this produces a display copy
 * in which component nodes reserve two blank label rows for a service icon, and an icon map that injectIcons() uses
 * to place the icon inside each node once Mermaid has laid the diagram out. Because Mermaid sizes the nodes with the
 * reserved rows, icons never overlap labels or connectors.
 *
 * Applies to flowchart diagrams whose node ids follow the architecture convention n_<component id> (high-level,
 * interactions, data flow, deployment). Sequence, ER and other diagrams keep their engineering notation unchanged.
 */

export interface DecorComponent extends IconComponent {
  id: string;
  name: string;
}
export interface NodeIcon {
  /** Icon key from the registry. */
  key: string;
  /** Number of label rows after decoration (the first two are the reserved icon rows). */
  rows: number;
  /** Icon artwork (badge + icon) in a 100×100 box; injectIcons positions and scales it. */
  markup: string;
  /** Primary label (component name) as shown in the node, used to emphasise it over the secondary label. */
  name: string;
}
export interface Decorated {
  code: string;
  icons: Record<string, NodeIcon>;
}

/** Braille blank: a printable blank glyph that Mermaid keeps as a full label row (spaces and NBSP are collapsed). */
const BLANK = '\u2800';
const RESERVED = `${BLANK}<br/>${BLANK}<br/>`;
const nodeId = (id: string) => `n_${id.replace(/[^A-Za-z0-9_]/g, '_')}`;
const NODE_DECL = /^(\s*)(n_[A-Za-z0-9_]+)(\(\[|\[\(|\[\/|\{\{|\[|\(|\{)"([^"]*)"(.*)$/;

export function iconArt(key: string): string {
  return `<rect x="-9" y="-9" width="118" height="118" rx="24" style="fill:#ffffff;stroke:#d2d2d7;stroke-width:3"/>${iconSvg(key, 4, 4, 92)}`;
}

export function decorateMermaid(code: string, components: DecorComponent[], cloud?: CloudKey): Decorated {
  const icons: Record<string, NodeIcon> = {};
  if (!/^\s*(flowchart|graph)\b/.test(code) || !components.length) return { code, icons };
  const byNode = new Map(components.map((c) => [nodeId(c.id), c]));
  const out = code.split('\n').map((line) => {
    const m = NODE_DECL.exec(line);
    if (!m) return line;
    const c = byNode.get(m[2]);
    if (!c) return line;
    let text = m[4];
    if (text.startsWith(BLANK)) return line;
    // Secondary label: nodes that show only a name (deployment view) get the component's technology underneath.
    if (!/<br\s*\/?>/i.test(text) && c.technology && label(c.technology, 40) !== text) text = `${text}<br/>${label(c.technology, 40)}`;
    const rows = 2 + text.split(/<br\s*\/?>/i).length;
    const r = resolveIcon(c, cloud);
    icons[m[2]] = { key: r.key, rows, markup: iconArt(r.key), name: text.split(/<br\s*\/?>/i)[0] };
    return `${m[1]}${m[2]}${m[3]}"${RESERVED}${text}"${m[5]}`;
  });
  return { code: out.join('\n'), icons };
}

/**
 * Places icons inside rendered Mermaid nodes. Self-contained (no imports, no closures) so it can also be serialized
 * into the PDF renderer page with Function.prototype.toString(). Idempotent.
 */
export function injectIcons(root: Element, icons: Record<string, { rows: number; markup: string; name?: string }>): number {
  let placed = 0;
  const nodes = root.querySelectorAll('g.node');
  for (let i = 0; i < nodes.length; i++) {
    const g = nodes[i] as SVGGElement;
    if (g.querySelector(':scope > g.tf-icon')) continue;
    const m = /-flowchart-(n_[A-Za-z0-9_]+)-\d+$/.exec(g.id) || /^(n_[A-Za-z0-9_]+)$/.exec(g.id);
    const info = m ? icons[m[1]] : undefined;
    const lab = g.querySelector(':scope > g.label') as SVGGraphicsElement | null;
    if (!info || !lab) continue;
    const box = lab.getBBox();
    if (!box.height) continue;
    const t = lab.transform && lab.transform.baseVal.consolidate();
    const tx = t ? t.matrix.e : 0;
    const ty = t ? t.matrix.f : 0;
    // Mermaid may wrap long lines, so measure the rendered rows: SVG text rows, or the HTML line height when labels
    // are rendered as HTML (foreignObject). Fall back to the row count of the decorated label.
    const textRows = lab.querySelectorAll('tspan.text-outer-tspan').length;
    const html = lab.querySelector('foreignObject div, foreignObject span') as HTMLElement | null;
    const lh = html ? parseFloat(getComputedStyle(html).lineHeight) : NaN;
    const rowH = textRows ? box.height / textRows : lh > 0 ? lh : box.height / info.rows;
    const size = Math.max(12, Math.min(rowH * 2 - 4, 30));
    const cx = tx + box.x + box.width / 2;
    const top = ty + box.y + (rowH * 2 - size) / 2 + 1;
    const el = document.createElementNS('http://www.w3.org/2000/svg', 'g');
    el.setAttribute('class', 'tf-icon');
    el.setAttribute('aria-hidden', 'true');
    el.setAttribute('transform', `translate(${(cx - size / 2).toFixed(2)} ${top.toFixed(2)}) scale(${(size / 100).toFixed(4)})`);
    el.innerHTML = info.markup;
    g.appendChild(el);
    // Typographic hierarchy (SVG text labels): component name semibold, technology line slightly muted.
    const rows = lab.querySelectorAll('tspan.text-outer-tspan');
    if (rows.length > 2 && info.name) {
      const target = info.name.replace(/\s+/g, '').length;
      let acc = '';
      let k = 2;
      for (; k < rows.length && acc.replace(/\s+/g, '').length < target; k++) {
        acc += `${rows[k].textContent ?? ''} `;
        (rows[k] as SVGElement).style.fontWeight = '600';
      }
      for (; k < rows.length; k++) (rows[k] as SVGElement).style.fillOpacity = '0.74';
    }
    placed++;
  }
  return placed;
}
