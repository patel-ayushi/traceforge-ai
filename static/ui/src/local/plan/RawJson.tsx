import React, { useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react';
import type { PlanDoc } from '@agent/plan/types';
import { IconChevronRight, IconCopy } from '../../icons';
import { buildJsonLines, lineText } from './jsonLines';

/**
 * Read-only Raw JSON view of the persisted plan document: syntax highlighting, line numbers, folding, search, copy.
 * Lines are virtualised (fixed line height, monospace, no wrapping), so plans with tens of thousands of lines stay
 * responsive. There is deliberately no editing: changes go through the AI Architect.
 */
export function RawJson({ doc, selected, onSelect, query, fontSize, active, scrollReq, onCopy }: {
  doc: PlanDoc;
  selected: string | null;
  onSelect: (ref: string) => void;
  query: string;
  fontSize: number;
  active: boolean;
  scrollReq: { ref: string; n: number } | null;
  onCopy: (text: string) => void;
}) {
  const model = useMemo(() => buildJsonLines(doc), [doc]);
  const text = useMemo(() => JSON.stringify(doc, null, 2), [doc]);
  const [folded, setFolded] = useState<Set<number>>(new Set());
  const [scrollTop, setScrollTop] = useState(0);
  const [height, setHeight] = useState(600);
  const [hit, setHit] = useState(0);
  const box = useRef<HTMLDivElement>(null);
  const lh = Math.round(fontSize * 1.6);
  useEffect(() => setFolded(new Set()), [model]);

  const visible = useMemo(() => {
    const out: number[] = [];
    for (let i = 0; i < model.lines.length; i++) {
      out.push(i);
      if (folded.has(i) && model.lines[i].foldEnd !== undefined) i = model.lines[i].foldEnd!;
    }
    return out;
  }, [model, folded]);

  const q = query.trim().toLowerCase();
  const matches = useMemo(() => (q ? model.lines.map((l, i) => (lineText(l).toLowerCase().includes(q) ? i : -1)).filter((i) => i >= 0) : []), [model, q]);
  useEffect(() => setHit(0), [q]);

  useLayoutEffect(() => {
    const el = box.current;
    if (!el) return;
    const ro = new ResizeObserver(() => setHeight(el.clientHeight || 600));
    ro.observe(el);
    return () => ro.disconnect();
  }, []);

  /** Unfold every block hiding `line`, then scroll it into the upper third of the view. */
  const reveal = (line: number, center = true) => {
    const hiding = [...folded].filter((s) => s < line && model.lines[s].foldEnd! >= line);
    const next = hiding.length ? new Set([...folded].filter((s) => !hiding.includes(s))) : folded;
    if (hiding.length) setFolded(next);
    requestAnimationFrame(() => {
      const el = box.current;
      if (!el) return;
      let k = 0;
      for (let i = 0; i < line; i++) { k++; if (next.has(i) && model.lines[i].foldEnd !== undefined) i = model.lines[i].foldEnd!; }
      el.scrollTop = Math.max(0, k * lh - (center ? el.clientHeight / 3 : 0));
      setScrollTop(el.scrollTop);
    });
  };

  // Selecting a work item (in either view, the contents or the chat) scrolls the raw view to its object.
  const range = selected ? model.items.get(selected) : undefined;
  useEffect(() => {
    if (!active || !scrollReq) return;
    const r = model.items.get(scrollReq.ref);
    if (r) reveal(r[0]);
  }, [scrollReq, active]); // eslint-disable-line react-hooks/exhaustive-deps
  useEffect(() => {
    if (active && range) reveal(range[0]);
  }, [active]); // eslint-disable-line react-hooks/exhaustive-deps
  useEffect(() => {
    if (matches.length) reveal(matches[Math.min(hit, matches.length - 1)]);
  }, [matches, hit]); // eslint-disable-line react-hooks/exhaustive-deps

  const first = Math.max(0, Math.floor(scrollTop / lh) - 30);
  const last = Math.min(visible.length, Math.ceil((scrollTop + height) / lh) + 30);
  const gutter = String(model.lines.length).length;
  const curHit = matches.length ? matches[Math.min(hit, matches.length - 1)] : -1;
  const toggle = (i: number) => setFolded((f) => { const n = new Set(f); n.has(i) ? n.delete(i) : n.add(i); return n; });
  const hl = (t: string) => {
    if (!q) return t;
    const k = t.toLowerCase().indexOf(q);
    return k < 0 ? t : <>{t.slice(0, k)}<mark>{t.slice(k, k + q.length)}</mark>{t.slice(k + q.length)}</>;
  };

  return (
    <div className="raw" style={{ ['--raw-fs' as string]: `${fontSize}px`, ['--raw-lh' as string]: `${lh}px` }}>
      <div className="raw-bar">
        <span className="faint small grow">Read-only · {model.lines.length.toLocaleString('en-US')} lines · To make changes, ask the AI Architect.</span>
        {q && (
          <span className="raw-hits small">
            {matches.length ? `${Math.min(hit, matches.length - 1) + 1} of ${matches.length}` : 'No matches'}
            <button className="btn ghost sm icon-btn" style={{ width: 26, height: 26 }} disabled={!matches.length} onClick={() => setHit((h) => (h - 1 + matches.length) % matches.length)} aria-label="Previous match">↑</button>
            <button className="btn ghost sm icon-btn" style={{ width: 26, height: 26 }} disabled={!matches.length} onClick={() => setHit((h) => (h + 1) % matches.length)} aria-label="Next match">↓</button>
          </span>
        )}
        <button className="btn ghost sm" onClick={() => setFolded(new Set(model.lines.map((l, i) => (l.foldLabel?.endsWith('…') && l.indent >= 5 ? i : -1)).filter((i) => i >= 0)))} data-tip="Fold every work item below epics" data-tip-pos="below">Fold items</button>
        <button className="btn ghost sm" onClick={() => setFolded(new Set())} data-tip="Unfold everything" data-tip-pos="below">Unfold all</button>
        <button className="btn ghost sm" onClick={() => onCopy(text)} data-tip="Copy the complete JSON" data-tip-pos="below-end"><IconCopy size={15} /><span className="lbl">Copy</span></button>
      </div>
      <div className="raw-scroll" ref={box} onScroll={(e) => setScrollTop((e.target as HTMLDivElement).scrollTop)} tabIndex={0} aria-label="Engineering plan JSON (read-only)" role="region">
        <div className="raw-body" style={{ height: visible.length * lh }}>
          <div className="raw-lines" style={{ transform: `translateY(${first * lh}px)` }}>
            {visible.slice(first, last).map((i) => {
              const l = model.lines[i];
              const isFold = folded.has(i);
              const inSel = !!range && i >= range[0] && i <= range[1];
              return (
                <div key={i} className={`raw-line ${inSel ? 'sel' : ''} ${i === curHit ? 'hit' : ''} ${range && i === range[0] ? 'sel-start' : ''}`} onClick={() => { const o = model.owner[i]; if (o) onSelect(o); }}>
                  <span className="raw-gutter" style={{ width: `${gutter + 3.2}ch` }}>
                    {l.foldEnd !== undefined ? <button type="button" className={`raw-fold ${isFold ? '' : 'open'}`} onClick={(e) => { e.stopPropagation(); toggle(i); }} aria-label={isFold ? 'Unfold' : 'Fold'}><IconChevronRight size={11} /></button> : <span className="raw-fold" />}
                    <span className="raw-num">{i + 1}</span>
                  </span>
                  <span className="raw-code">
                    {l.toks.map((t, k) => (t.k === 'ws' ? t.t : <span key={k} className={`j-${t.k}`}>{hl(t.t)}</span>))}
                    {isFold && <><span className="raw-ellipsis" onClick={(e) => { e.stopPropagation(); toggle(i); }}>{l.foldLabel}</span><span className="j-punct">{l.closer}</span></>}
                  </span>
                </div>
              );
            })}
          </div>
        </div>
      </div>
    </div>
  );
}
