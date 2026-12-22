import React, { createContext, useCallback, useContext, useEffect, useRef, useState } from 'react';

// ───────── toasts ─────────
type Toast = { id: number; text: string; tone: 'info' | 'error' | 'ok' };
const ToastCtx = createContext<(text: string, tone?: Toast['tone']) => void>(() => {});
export const useToast = () => useContext(ToastCtx);

export function ToastHost({ children }: { children: React.ReactNode }) {
  const [toasts, setToasts] = useState<Toast[]>([]);
  const push = useCallback((text: string, tone: Toast['tone'] = 'info') => {
    const id = Date.now() + Math.random();
    setToasts((t) => [...t, { id, text, tone }]);
    setTimeout(() => setToasts((t) => t.filter((x) => x.id !== id)), tone === 'error' ? 8000 : 4500);
  }, []);
  return (
    <ToastCtx.Provider value={push}>
      {children}
      <div className="toasts" role="status" aria-live="polite">
        {toasts.map((t) => (
          <div key={t.id} className={`toast ${t.tone}`}>{t.text}</div>
        ))}
      </div>
    </ToastCtx.Provider>
  );
}

// ───────── modal ─────────
export function Modal({ title, onClose, children, footer, wide, icon }: { title: React.ReactNode; onClose: () => void; children: React.ReactNode; footer?: React.ReactNode; wide?: boolean; icon?: React.ReactNode }) {
  const ref = useRef<HTMLDivElement>(null);
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => e.key === 'Escape' && onClose();
    window.addEventListener('keydown', onKey);
    ref.current?.focus();
    return () => window.removeEventListener('keydown', onKey);
  }, [onClose]);
  return (
    <div className="overlay" onMouseDown={(e) => e.target === e.currentTarget && onClose()}>
      <div className={`modal ${wide ? 'wide' : ''}`} role="dialog" aria-modal="true" ref={ref} tabIndex={-1}>
        <div className="modal-head">
          {icon}
          <h2 className="grow">{title}</h2>
          <button className="btn ghost icon-btn" onClick={onClose} aria-label="Close">✕</button>
        </div>
        <div className="modal-body scroll">{children}</div>
        {footer && <div className="modal-foot">{footer}</div>}
      </div>
    </div>
  );
}

// ───────── formatting ─────────
export const fmt = (n: number | undefined, d = 0) => (n === undefined || Number.isNaN(n) ? '—' : n.toLocaleString('en-US', { maximumFractionDigits: d }));
export const usd = (n: number) => `$${Math.round(n).toLocaleString('en-US')}`;
export function ago(iso: string): string {
  const s = (Date.now() - new Date(iso).getTime()) / 1000;
  if (s < 60) return 'just now';
  if (s < 3600) return `${Math.floor(s / 60)} min ago`;
  if (s < 86400) return `${Math.floor(s / 3600)} h ago`;
  return new Date(iso).toLocaleDateString('en-US', { month: 'short', day: 'numeric' });
}

export const REF_RE = /\b((?:OBJ|FR|NFR|BR|CON|CAP|SEC|OPS|DEP|PREF|EXC|ADR|ASM|RSK|ISS)-\d{3}|OBL-[A-Z]+-[a-z0-9-]+)\b/g;

/** Inline rich text: **bold**, _italic_, `code`, and clickable requirement/ADR references. */
export function Inline({ text, onRef }: { text: string; onRef?: (id: string) => void }) {
  const parts: React.ReactNode[] = [];
  const re = /(\*\*[^*]+\*\*|`[^`]+`|(?<![\w])_[^_\s][^_]*_(?![\w])|(?:OBJ|FR|NFR|BR|CON|CAP|SEC|OPS|DEP|PREF|EXC|ADR|ASM|RSK|ISS)-\d{3})/g;
  let last = 0;
  let m: RegExpExecArray | null;
  let k = 0;
  while ((m = re.exec(text))) {
    if (m.index > last) parts.push(text.slice(last, m.index));
    const t = m[0];
    if (t.startsWith('**')) parts.push(<b key={k++}>{t.slice(2, -2)}</b>);
    else if (t.startsWith('`')) parts.push(<code key={k++}>{t.slice(1, -1)}</code>);
    else if (t.startsWith('_')) parts.push(<em key={k++}>{t.slice(1, -1)}</em>);
    else if (onRef) parts.push(<button key={k++} className="ref" onClick={() => onRef(t)}>{t}</button>);
    else parts.push(<span key={k++} className="mono">{t}</span>);
    last = m.index + t.length;
  }
  if (last < text.length) parts.push(text.slice(last));
  return <>{parts}</>;
}

/** Multi-line message text with bullet lists. */
export function Rich({ text, onRef }: { text: string; onRef?: (id: string) => void }) {
  const lines = text.split('\n');
  const out: React.ReactNode[] = [];
  let bullets: string[] = [];
  const flush = () => {
    if (bullets.length) out.push(<ul key={out.length}>{bullets.map((b, i) => <li key={i}><Inline text={b} onRef={onRef} /></li>)}</ul>);
    bullets = [];
  };
  for (const l of lines) {
    const b = l.match(/^\s*(?:[•\-*]|\d+\.)\s+(.*)$/);
    if (b) bullets.push(b[1]);
    else {
      flush();
      if (l.trim()) out.push(<p key={out.length}><Inline text={l} onRef={onRef} /></p>);
    }
  }
  flush();
  return <div className="msg-body">{out}</div>;
}

export function ProvChip({ p }: { p?: string }) {
  if (!p) return null;
  const label: Record<string, string> = { prd: 'PRD', user: 'User', inferred: 'AI-inferred', assumption: 'Assumption', recommendation: 'Recommended', derived: 'Derived' };
  return <span className={`chip prov prov-${p}`} title={`Provenance: ${label[p] ?? p}`}>{label[p] ?? p}</span>;
}

export function Spinner() {
  return <span className="spinner" aria-hidden />;
}

export function download(name: string, mime: string, b64: string) {
  const bin = atob(b64);
  const bytes = new Uint8Array(bin.length);
  for (let i = 0; i < bin.length; i++) bytes[i] = bin.charCodeAt(i);
  const url = URL.createObjectURL(new Blob([bytes], { type: mime }));
  const a = document.createElement('a');
  a.href = url;
  a.download = name;
  document.body.appendChild(a);
  a.click();
  a.remove();
  setTimeout(() => URL.revokeObjectURL(url), 2000);
}

export function useLocal<T>(key: string, initial: T): [T, (v: T) => void] {
  const [v, setV] = useState<T>(() => {
    try {
      const s = localStorage.getItem(key);
      return s ? (JSON.parse(s) as T) : initial;
    } catch {
      return initial;
    }
  });
  const set = useCallback((x: T) => {
    setV(x);
    try {
      localStorage.setItem(key, JSON.stringify(x));
    } catch {
      /* storage unavailable */
    }
  }, [key]);
  return [v, set];
}

export const Logo = () => (
  <span className="logo" aria-hidden>
    <svg width="15" height="15" viewBox="0 0 24 24" fill="none" stroke="#fff" strokeWidth="2.4" strokeLinecap="round" strokeLinejoin="round">
      <circle cx="5" cy="6" r="2.2" />
      <circle cx="19" cy="6" r="2.2" />
      <circle cx="12" cy="18" r="2.2" />
      <path d="M7 7.2l3.8 8.6M17 7.2l-3.8 8.6M7.2 6h9.6" />
    </svg>
  </span>
);
