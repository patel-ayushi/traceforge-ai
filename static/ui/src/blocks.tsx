import React, { useMemo, useState } from 'react';
import type { ArchitectureModel, Block, Component } from '@core/types';
import { techName } from '@core/catalog';
import { Inline, ProvChip } from './ui';
import { DiagramViewer } from './DiagramViewer';

// ───────── Diagrams: every Mermaid diagram renders in the shared interactive viewer ─────────
export function Mermaid({ code, caption }: { code: string; caption?: string }) {
  return <DiagramViewer code={code} title={caption} />;
}

// ───────── Interactive architecture ─────────
const LAYERS: [string, Component['kind'][]][] = [
  ['Clients & edge', ['client', 'edge', 'gateway']],
  ['Services', ['service', 'worker']],
  ['Data & messaging', ['datastore', 'cache', 'queue', 'stream']],
  ['External', ['external']],
  ['Platform', ['platform']],
];

export function Architecture({ model, onRef }: { model: ArchitectureModel; onRef?: (id: string) => void }) {
  const [hover, setHover] = useState<string | null>(null);
  const [sel, setSel] = useState<string | null>(null);
  const focus = hover ?? sel;
  const related = useMemo(() => {
    if (!focus) return null;
    const s = new Set([focus]);
    const c = model.components.find((x) => x.id === focus);
    c?.dependsOn.forEach((d) => s.add(d));
    model.components.forEach((x) => x.dependsOn.includes(focus) && s.add(x.id));
    return s;
  }, [focus, model]);
  const selected = model.components.find((c) => c.id === sel);
  return (
    <div className="arch">
      <div className="row small muted" style={{ marginBottom: 8 }}>
        <b>{model.cloud.toUpperCase()}</b> · {model.style.replace('-', ' ')} · {model.regionMode} ({model.regions.join(' + ')}) <span className="spacer" /> <span className="faint tiny">Hover to trace dependencies · click for details</span>
      </div>
      {LAYERS.map(([label, kinds]) => {
        const comps = model.components.filter((c) => kinds.includes(c.kind));
        if (!comps.length) return null;
        return (
          <div className="arch-layer" key={label}>
            <div className="arch-layer-label">{label}</div>
            <div className="arch-nodes">
              {comps.map((c) => (
                <button
                  key={c.id}
                  className={`arch-node k-${c.kind} ${related ? (related.has(c.id) ? 'hl' : 'dim') : ''}`}
                  onMouseEnter={() => setHover(c.id)}
                  onMouseLeave={() => setHover(null)}
                  onFocus={() => setHover(c.id)}
                  onBlur={() => setHover(null)}
                  onClick={() => setSel(sel === c.id ? null : c.id)}
                  aria-pressed={sel === c.id}
                >
                  <b>{c.name}</b>
                  <span>{c.tech ? techName(c.tech) || c.tech : c.kind}</span>
                </button>
              ))}
            </div>
          </div>
        );
      })}
      {selected && (
        <div className="arch-detail">
          <div className="row"><b>{selected.name}</b><span className="chip">{selected.kind}</span><span className="faint tiny mono">{selected.id}</span></div>
          <div style={{ margin: '4px 0' }}>{selected.responsibility}</div>
          {selected.scaling && <div className="small muted">Scaling: {selected.scaling}</div>}
          <div className="row wrap small" style={{ marginTop: 4 }}>
            {selected.requirementIds.map((r) => <button key={r} className="ref" onClick={() => onRef?.(r)}>{r}</button>)}
            {selected.decisionIds.map((r) => <button key={r} className="ref" onClick={() => onRef?.(r)}>{r}</button>)}
          </div>
          {selected.dependsOn.length > 0 && <div className="small muted" style={{ marginTop: 4 }}>Depends on: {selected.dependsOn.map((d) => model.components.find((c) => c.id === d)?.name ?? d).join(', ')}</div>}
        </div>
      )}
    </div>
  );
}

// ───────── Blocks ─────────
export function BlockView({ b, model, onRef }: { b: Block; model: ArchitectureModel; onRef?: (id: string) => void }) {
  switch (b.type) {
    case 'p':
      return <p><Inline text={b.text} onRef={onRef} /></p>;
    case 'list': {
      const Tag = b.ordered ? 'ol' : 'ul';
      return <Tag>{b.items.map((x, i) => <li key={i}><Inline text={x} onRef={onRef} /></li>)}</Tag>;
    }
    case 'table':
      return (
        <>
          {b.caption && <div className="caption">{b.caption}</div>}
          <div className="tbl-wrap">
            <table className="tbl">
              <thead><tr>{b.columns.map((c, i) => <th key={i}>{c}</th>)}</tr></thead>
              <tbody>
                {b.rows.map((r, i) => (
                  <tr key={i}>{r.map((c, j) => <td key={j} className={/^[$~≈]?[\d,.]+(\s?(ms|%|GB|TB|\/s|k))?$/.test(String(c)) ? 'num' : ''}><Inline text={String(c)} onRef={onRef} /></td>)}</tr>
                ))}
              </tbody>
            </table>
          </div>
        </>
      );
    case 'code':
      return <>{b.caption && <div className="caption">{b.caption}</div>}<pre className="code">{b.code}</pre></>;
    case 'mermaid':
      return <Mermaid code={b.code} caption={b.caption} />;
    case 'callout':
      return (
        <div className={`callout ${b.tone}`}>
          <span aria-hidden>{b.tone === 'critical' ? '⛔' : b.tone === 'warning' ? '⚠️' : b.tone === 'assumption' ? '🧮' : b.tone === 'success' ? '✅' : 'ℹ️'}</span>
          <div><b>{b.title}</b><Inline text={b.text} onRef={onRef} /></div>
        </div>
      );
    case 'architecture':
      return <>{b.caption && <div className="caption">{b.caption}</div>}<Architecture model={model} onRef={onRef} /></>;
    case 'kv':
      return (
        <dl className="kv">
          {b.items.map((i, k) => (
            <React.Fragment key={k}>
              <dt>{i.k}</dt>
              <dd><Inline text={i.v} onRef={onRef} /><ProvChip p={i.prov} /></dd>
            </React.Fragment>
          ))}
        </dl>
      );
    case 'details':
      return (
        <details className="det">
          <summary><Inline text={b.summary} onRef={onRef} /></summary>
          <div>{b.blocks.map((x, i) => <BlockView key={i} b={x} model={model} onRef={onRef} />)}</div>
        </details>
      );
  }
}
