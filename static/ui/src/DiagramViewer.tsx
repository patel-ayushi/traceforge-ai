import React, { createContext, useCallback, useContext, useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react';
import { decorateMermaid, injectIcons, type DecorComponent, type Decorated } from '@diagram/decorate';
import type { CloudKey } from '@diagram/serviceIcons';
import { IconDownload, IconFit, IconZoomIn, IconZoomOut } from './icons';

/**
 * Reusable interactive diagram viewer: bounded viewport, fit-to-view, zoom (buttons, keyboard, trackpad pinch),
 * drag-to-pan when zoomed, and high-resolution PNG export rendered from the diagram source (not a screenshot).
 * Purely presentational: it never changes the diagram definition.
 */

// ───────── Mermaid rendering (lazy, cached, serialized, strict security) ─────────
let mermaidP: Promise<typeof import('mermaid').default> | null = null;
let mermaidTheme = '';
let seq = 0;
// Mermaid removes any existing element that has the id it renders into, so ids are unique per module instance.
const idPrefix = `mmd${Math.random().toString(36).slice(2, 7)}`;
let queue: Promise<unknown> = Promise.resolve();
const svgCache = new Map<string, string>();
export const DIAGRAM_FONT = '-apple-system, BlinkMacSystemFont, "SF Pro Text", "Segoe UI", Roboto, Helvetica, Arial, sans-serif';

export function renderMermaid(code: string, dark: boolean): Promise<string> {
  const key = `${dark}|${code}`;
  const hit = svgCache.get(key);
  if (hit) return Promise.resolve(hit);
  // Mermaid's configuration is global: renders are serialized so a light (export) render never interleaves with a dark one.
  const job = queue.then(async () => {
    const again = svgCache.get(key);
    if (again) return again;
    mermaidP ??= import('mermaid').then((m) => m.default);
    const mermaid = await mermaidP;
    const theme = dark ? 'dark' : 'neutral';
    if (mermaidTheme !== theme) {
      mermaid.initialize({
        startOnLoad: false,
        securityLevel: 'strict',
        theme,
        fontFamily: DIAGRAM_FONT,
        // Pure SVG text (no foreignObject) keeps diagrams exportable to PNG without tainting the canvas.
        htmlLabels: false,
        flowchart: { htmlLabels: false, curve: 'basis', useMaxWidth: false },
        er: { useMaxWidth: false },
        sequence: { useMaxWidth: false },
      });
      mermaidTheme = theme;
    }
    const { svg } = await mermaid.render(`${idPrefix}-${++seq}`, code);
    svgCache.set(key, svg);
    return svg;
  });
  queue = job.catch(() => undefined);
  return job;
}

// ───────── Context: architecture metadata for icons and file names ─────────
export interface DiagramInfo {
  components?: DecorComponent[];
  cloud?: CloudKey;
  /** Product name and version, used for download file names (e.g. Orderly-High-Level-Architecture-v8.png). */
  product?: string;
  version?: number;
}
export const DiagramContext = createContext<DiagramInfo | null>(null);

export function diagramFileName(title: string | undefined, info: DiagramInfo | null): string {
  const words = (s: string) => s.split(/[^A-Za-z0-9]+/).filter(Boolean).map((w) => (w.length <= 3 && w === w.toUpperCase() ? w : w[0].toUpperCase() + w.slice(1)));
  const parts = [...(info?.product ? words(info.product) : []), ...words(title || 'Diagram')];
  return `${parts.join('-')}${info?.version ? `-v${info.version}` : ''}.png`;
}

// ───────── PNG export ─────────
/** Renders a diagram to PNG. `longSide` is the aimed-for pixel size of the longer edge. */
export async function diagramPng(deco: Decorated, longSide = 4000, minScale = 2): Promise<{ blob: Blob; width: number; height: number }> {
  // Always export a light rendering on white: suitable for documents and slides in either UI theme.
  const svgText = await renderMermaid(deco.code, false);
  const host = document.createElement('div');
  host.style.cssText = 'position:fixed;left:-100000px;top:0;visibility:hidden;pointer-events:none;';
  host.innerHTML = svgText;
  document.body.appendChild(host);
  try {
    const svg = host.querySelector('svg');
    if (!svg) throw new Error('The diagram could not be rendered.');
    injectIcons(svg, deco.icons);
    const vb = svg.viewBox.baseVal;
    const pad = 28;
    const w = Math.ceil(vb.width + pad * 2);
    const h = Math.ceil(vb.height + pad * 2);
    const clone = svg.cloneNode(true) as SVGSVGElement;
    clone.setAttribute('xmlns', 'http://www.w3.org/2000/svg');
    clone.setAttribute('viewBox', `${vb.x - pad} ${vb.y - pad} ${w} ${h}`);
    clone.setAttribute('width', String(w));
    clone.setAttribute('height', String(h));
    clone.removeAttribute('style');
    const xml = new XMLSerializer().serializeToString(clone);
    const img = new Image();
    img.src = `data:image/svg+xml;charset=utf-8,${encodeURIComponent(xml)}`;
    await img.decode();
    // High resolution: at least 2×, up to 4×, aiming for ~4000 px on the long side, within browser canvas limits.
    let scale = Math.min(4, Math.max(minScale, longSide / Math.max(w, h)));
    while (w * h * scale * scale > 120_000_000 && scale > 1) scale -= 0.25;
    const canvas = document.createElement('canvas');
    canvas.width = Math.round(w * scale);
    canvas.height = Math.round(h * scale);
    const g = canvas.getContext('2d');
    if (!g) throw new Error('Canvas is not available in this browser.');
    g.fillStyle = '#ffffff';
    g.fillRect(0, 0, canvas.width, canvas.height);
    g.drawImage(img, 0, 0, canvas.width, canvas.height);
    const blob = await new Promise<Blob | null>((r) => canvas.toBlob(r, 'image/png'));
    if (!blob) throw new Error('PNG encoding failed.');
    return { blob, width: canvas.width, height: canvas.height };
  } finally {
    host.remove();
  }
}

async function exportPng(deco: Decorated, fileName: string): Promise<{ width: number; height: number }> {
  const { blob, width, height } = await diagramPng(deco);
  const url = URL.createObjectURL(blob);
  const a = document.createElement('a');
  a.href = url;
  a.download = fileName;
  document.body.appendChild(a);
  a.click();
  a.remove();
  setTimeout(() => URL.revokeObjectURL(url), 5000);
  return { width, height };
}

// ───────── Viewer ─────────
const PAD = 20;
const STEP = 1.2;
const MAX_SCALE = 4;
type View = { s: number; x: number; y: number };

function useDark(): boolean {
  const [dark, setDark] = useState(() => document.documentElement.dataset.theme === 'dark');
  useEffect(() => {
    const mo = new MutationObserver(() => setDark(document.documentElement.dataset.theme === 'dark'));
    mo.observe(document.documentElement, { attributes: true, attributeFilter: ['data-theme'] });
    return () => mo.disconnect();
  }, []);
  return dark;
}

export function DiagramViewer({ code, title }: { code: string; title?: string }) {
  const info = useContext(DiagramContext);
  const dark = useDark();
  const deco = useMemo<Decorated>(() => (info?.components?.length ? decorateMermaid(code, info.components, info.cloud) : { code, icons: {} }), [code, info]);
  const [show, setShow] = useState(false);
  const [svg, setSvg] = useState<string | null>(null);
  const [err, setErr] = useState<string | null>(null);
  const [nat, setNat] = useState<{ w: number; h: number } | null>(null);
  const [vp, setVp] = useState<{ w: number; h: number }>({ w: 0, h: 0 });
  const [view, setView] = useState<View>({ s: 1, x: 0, y: 0 });
  const [fitted, setFitted] = useState(true);
  const [animate, setAnimate] = useState(false);
  const [dragging, setDragging] = useState(false);
  const [exporting, setExporting] = useState(false);
  const [note, setNote] = useState<string | null>(null);
  const outer = useRef<HTMLDivElement>(null);
  const port = useRef<HTMLDivElement>(null);
  const stage = useRef<HTMLDivElement>(null);
  const viewRef = useRef(view);
  viewRef.current = view;

  // Render when near the viewport.
  useEffect(() => {
    const el = outer.current;
    if (!el) return;
    const io = new IntersectionObserver((e) => e.some((x) => x.isIntersecting) && setShow(true), { rootMargin: '800px' });
    io.observe(el);
    return () => io.disconnect();
  }, []);
  useEffect(() => {
    if (!show) return;
    let alive = true;
    setErr(null);
    renderMermaid(deco.code, dark).then((s) => alive && setSvg(s)).catch((e) => alive && setErr(String(e?.message ?? e).slice(0, 200)));
    return () => { alive = false; };
  }, [deco.code, dark, show]);

  // After the SVG is in the DOM: normalise its size, place icons, record the natural size.
  useLayoutEffect(() => {
    const el = stage.current?.querySelector('svg');
    if (!el || !svg) return;
    el.removeAttribute('style');
    el.setAttribute('preserveAspectRatio', 'xMidYMid meet');
    const vb = el.viewBox.baseVal;
    injectIcons(el, deco.icons);
    setNat(vb && vb.width ? { w: vb.width, h: vb.height } : { w: el.getBBox().width, h: el.getBBox().height });
    setFitted(true);
  }, [svg, deco.icons]);

  // Viewport width tracking.
  useEffect(() => {
    const el = outer.current;
    if (!el) return;
    const ro = new ResizeObserver(() => setVp((v) => ({ ...v, w: el.clientWidth })));
    ro.observe(el);
    setVp((v) => ({ ...v, w: el.clientWidth }));
    return () => ro.disconnect();
  }, []);

  // Viewport height follows the diagram's aspect ratio, bounded so tall diagrams do not take over the page.
  const maxH = Math.max(320, Math.min(720, Math.round(window.innerHeight * 0.72)));
  const height = nat && vp.w ? Math.round(Math.min(maxH, Math.max(220, nat.h * Math.min(1, (vp.w - PAD * 2) / nat.w) + PAD * 2))) : 260;
  const fitScale = nat && vp.w ? Math.min(1, (vp.w - PAD * 2) / nat.w, (height - PAD * 2) / nat.h) : 1;
  const minScale = Math.min(0.1, fitScale * 0.5);

  const clamp = useCallback((v: View): View => {
    if (!nat || !vp.w) return v;
    const cw = nat.w * v.s;
    const ch = nat.h * v.s;
    const x = cw <= vp.w - PAD * 2 ? (vp.w - cw) / 2 : Math.min(PAD, Math.max(vp.w - cw - PAD, v.x));
    const y = ch <= height - PAD * 2 ? (height - ch) / 2 : Math.min(PAD, Math.max(height - ch - PAD, v.y));
    return { s: v.s, x, y };
  }, [nat, vp.w, height]);

  const fit = useCallback(() => {
    setFitted(true);
    setView(clamp({ s: fitScale, x: 0, y: 0 }));
  }, [clamp, fitScale]);

  // Keep fitting while the user has not zoomed (resize, first render).
  useEffect(() => {
    if (fitted && nat) setView(clamp({ s: fitScale, x: 0, y: 0 }));
  }, [fitted, nat, fitScale, clamp]);

  const zoomAt = useCallback((next: number, px?: number, py?: number, smooth = false) => {
    if (!nat || !vp.w) return; // not laid out yet: keep the initial fit
    const v = viewRef.current;
    const s = Math.min(MAX_SCALE, Math.max(minScale, next));
    const cx = px ?? vp.w / 2;
    const cy = py ?? height / 2;
    const x = cx - ((cx - v.x) * s) / v.s;
    const y = cy - ((cy - v.y) * s) / v.s;
    setFitted(false);
    if (smooth) {
      setAnimate(true);
      window.setTimeout(() => setAnimate(false), 180);
    }
    setView(clamp({ s, x, y }));
  }, [clamp, minScale, nat, vp.w, height]);

  // Trackpad pinch (ctrl+wheel) zooms around the pointer; plain wheel scrolling is left to the page.
  useEffect(() => {
    const el = port.current;
    if (!el) return;
    const onWheel = (e: WheelEvent) => {
      if (!e.ctrlKey && !e.metaKey) return;
      e.preventDefault();
      const r = el.getBoundingClientRect();
      zoomAt(viewRef.current.s * Math.exp(-e.deltaY * 0.01), e.clientX - r.left, e.clientY - r.top);
    };
    el.addEventListener('wheel', onWheel, { passive: false });
    return () => el.removeEventListener('wheel', onWheel);
  }, [zoomAt]);

  const pannable = !!nat && (nat.w * view.s > vp.w - PAD * 2 + 0.5 || nat.h * view.s > height - PAD * 2 + 0.5);

  const onPointerDown = (e: React.PointerEvent<HTMLDivElement>) => {
    if (!pannable || e.button !== 0) return;
    const el = e.currentTarget;
    try {
      el.setPointerCapture(e.pointerId);
    } catch {
      /* capture is an optimisation; dragging still works without it */
    }
    const start = { px: e.clientX, py: e.clientY, x: viewRef.current.x, y: viewRef.current.y };
    setDragging(true);
    const move = (ev: PointerEvent) => setView(clamp({ s: viewRef.current.s, x: start.x + ev.clientX - start.px, y: start.y + ev.clientY - start.py }));
    const up = () => {
      setDragging(false);
      el.removeEventListener('pointermove', move);
      el.removeEventListener('pointerup', up);
      el.removeEventListener('pointercancel', up);
    };
    el.addEventListener('pointermove', move);
    el.addEventListener('pointerup', up);
    el.addEventListener('pointercancel', up);
  };

  const onKeyDown = (e: React.KeyboardEvent) => {
    const k = e.key;
    if (k === '+' || k === '=') zoomAt(view.s * STEP, undefined, undefined, true);
    else if (k === '-' || k === '_') zoomAt(view.s / STEP, undefined, undefined, true);
    else if (k === '0') fit();
    else if (pannable && k.startsWith('Arrow')) {
      const d = e.shiftKey ? 160 : 48;
      setView(clamp({ s: view.s, x: view.x + (k === 'ArrowLeft' ? d : k === 'ArrowRight' ? -d : 0), y: view.y + (k === 'ArrowUp' ? d : k === 'ArrowDown' ? -d : 0) }));
    } else return;
    e.preventDefault();
  };

  const download = async () => {
    setExporting(true);
    setNote(null);
    try {
      const name = diagramFileName(title, info);
      const r = await exportPng(deco, name);
      setNote(`Saved ${name} (${r.width} × ${r.height})`);
    } catch (e) {
      setNote(`Export failed: ${(e as Error).message}`);
    } finally {
      setExporting(false);
      window.setTimeout(() => setNote(null), 5000);
    }
  };

  // Apply size and position directly so the vector diagram stays sharp at every zoom level.
  useLayoutEffect(() => {
    const el = stage.current?.querySelector('svg');
    if (!el || !nat) return;
    el.setAttribute('width', String(nat.w * view.s));
    el.setAttribute('height', String(nat.h * view.s));
  }, [view.s, nat, svg]);

  const pct = Math.round(view.s * 100);
  const label = title ? `Diagram: ${title}` : 'Diagram';
  return (
    <figure className="dv" ref={outer} aria-label={label}>
      {title && <figcaption className="dv-title">{title}</figcaption>}
      <div
        ref={port}
        className={`dv-port ${pannable ? 'pannable' : ''} ${dragging ? 'dragging' : ''}`}
        style={{ height }}
        tabIndex={0}
        role="img"
        aria-label={`${label}. Zoom ${pct}%. Use plus and minus to zoom, 0 to fit${pannable ? ', arrow keys to pan' : ''}.`}
        onPointerDown={onPointerDown}
        onKeyDown={onKeyDown}
        onDoubleClick={(e) => {
          const r = e.currentTarget.getBoundingClientRect();
          zoomAt(view.s * STEP * STEP, e.clientX - r.left, e.clientY - r.top, true);
        }}
      >
        {svg ? (
          <div ref={stage} className={`dv-stage ${animate ? 'animate' : ''}`} style={{ transform: `translate(${view.x}px, ${view.y}px)` }} dangerouslySetInnerHTML={{ __html: svg }} />
        ) : err ? (
          <pre className="code dv-error">{code}</pre>
        ) : (
          <span className="faint small dv-loading">Rendering diagram…</span>
        )}
      </div>
      <div className="dv-bar" role="toolbar" aria-label={`${title ?? 'Diagram'} controls`}>
        <button type="button" className="dv-btn" data-tip="Zoom out (−)" aria-label="Zoom out" onClick={() => zoomAt(view.s / STEP, undefined, undefined, true)} disabled={!nat || !vp.w || view.s <= minScale + 1e-3}><IconZoomOut /></button>
        <span className="dv-pct" aria-live="polite" data-tip="Current zoom (100% = actual size)">{nat ? `${pct}%` : '–'}</span>
        <button type="button" className="dv-btn" data-tip="Zoom in (+)" aria-label="Zoom in" onClick={() => zoomAt(view.s * STEP, undefined, undefined, true)} disabled={!nat || !vp.w || view.s >= MAX_SCALE - 1e-3}><IconZoomIn /></button>
        <button type="button" className="dv-btn" data-tip="Fit to view (0)" aria-label="Fit diagram to view" onClick={fit} disabled={!nat || !vp.w || (fitted && Math.abs(view.s - fitScale) < 1e-3)}><IconFit /></button>
        <span className="dv-hint faint">{pannable ? 'Drag to pan · pinch or ⌘/Ctrl + scroll to zoom' : 'Pinch or ⌘/Ctrl + scroll to zoom'}</span>
        <span className="spacer" />
        {note && <span className="dv-note" role="status">{note}</span>}
        <button type="button" className="dv-btn wide" data-tip="Download the complete diagram as a high-resolution PNG" aria-label={`Download ${title ?? 'diagram'} as PNG`} onClick={download} disabled={!svg || exporting}>
          <IconDownload /> <span>{exporting ? 'Exporting…' : 'PNG'}</span>
        </button>
      </div>
    </figure>
  );
}
