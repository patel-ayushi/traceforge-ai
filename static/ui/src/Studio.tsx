import React, { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react';
import type { RunView } from '@app/service';
import type { ChatMessage, DesignSection, Revision } from '@core/types';
import { sectionText } from '@core/studio';
import { call } from './api';
import { BlockView } from './blocks';
import { Inline, ProvChip, Rich, Spinner, ago, download, fmt, useLocal, useToast } from './ui';
import { ApproveModal, CompareModal, EditSectionModal, HistoryModal } from './modals';

type Ctx = { sectionId?: string; selection?: string };

export function Studio({ run, reload, onApproved }: { run: RunView; reload: () => Promise<RunView>; onApproved: () => void }) {
  const toast = useToast();
  const [widths, setWidths] = useLocal<[number, number]>('tf-panes', [290, 410]);
  const [viewing, setViewing] = useState<{ revision: Revision; sections: DesignSection[] } | null>(null);
  const [active, setActive] = useState<string>('sec-executive');
  const [ctx, setCtx] = useState<Ctx>({});
  const [pending, setPending] = useState<ChatMessage | null>(null);
  const [busy, setBusy] = useState(false);
  const [highlight, setHighlight] = useState<Set<string>>(new Set());
  const [modal, setModal] = useState<null | { kind: 'compare'; a: number; b: number } | { kind: 'history' } | { kind: 'approve' } | { kind: 'edit'; section: DesignSection }>(null);
  const [leftTab, setLeftTab] = useState<LeftTab>('outline');
  const [focusId, setFocusId] = useState<string | null>(null);
  const [full, setFull] = useState(false);
  const [sel, setSel] = useState<{ x: number; y: number; text: string; sectionId?: string } | null>(null);
  const scrollRef = useRef<HTMLDivElement>(null);
  const anchor = useRef<{ id: string; offset: number } | null>(null);

  const frozen = run.summary.stage !== 'designing';
  const rev = viewing?.revision ?? run.revision;
  const sections = viewing?.sections ?? run.sections;
  const latest = run.revision.version;
  const lastChange = run.revision.changes;

  // Reading-position preservation: remember the first visible section before a reload, restore after.
  const captureAnchor = () => {
    const sc = scrollRef.current;
    if (!sc) return;
    const top = sc.getBoundingClientRect().top;
    for (const el of Array.from(sc.querySelectorAll<HTMLElement>('[data-section]'))) {
      const r = el.getBoundingClientRect();
      if (r.bottom > top + 8) {
        anchor.current = { id: el.dataset.section!, offset: r.top - top };
        return;
      }
    }
  };
  useLayoutEffect(() => {
    const a = anchor.current;
    const sc = scrollRef.current;
    if (!a || !sc) return;
    const el = sc.querySelector<HTMLElement>(`[data-section="${a.id}"]`);
    if (el) sc.scrollTop += el.getBoundingClientRect().top - sc.getBoundingClientRect().top - a.offset;
    anchor.current = null;
  }, [run.revision.version, viewing]);

  // Track the active section while scrolling.
  useEffect(() => {
    const sc = scrollRef.current;
    if (!sc) return;
    const io = new IntersectionObserver(
      (entries) => {
        const vis = entries.filter((e) => e.isIntersecting).sort((a, b) => a.boundingClientRect.top - b.boundingClientRect.top);
        if (vis[0]) setActive((vis[0].target as HTMLElement).dataset.section!);
      },
      { root: sc, rootMargin: '0px 0px -70% 0px' },
    );
    sc.querySelectorAll('[data-section]').forEach((el) => io.observe(el));
    return () => io.disconnect();
  }, [sections]);

  const goto = (id: string) => {
    const el = scrollRef.current?.querySelector<HTMLElement>(`[data-section="${id}"]`);
    el?.scrollIntoView({ behavior: 'smooth', block: 'start' });
  };

  const onRef = useCallback((id: string) => {
    if (/^ADR-/.test(id)) setLeftTab('decisions');
    else if (/^ASM-/.test(id)) setLeftTab('assumptions');
    else if (/^RSK-/.test(id)) setLeftTab('risks');
    else if (/^ISS-/.test(id)) setLeftTab('issues');
    else setLeftTab('requirements');
    setFocusId(id);
  }, []);

  const afterChange = async (version?: number) => {
    captureAnchor();
    const r = await reload();
    setViewing(null);
    if (version && r.revision.version === version) setHighlight(new Set(r.revision.changes?.changedSections.map((s) => s.id) ?? []));
    return r;
  };

  const send = async (text: string) => {
    const t = text.trim();
    if (!t || busy) return;
    setBusy(true);
    setPending({ id: 'pending', role: 'user', text: t, at: new Date().toISOString(), context: ctx });
    try {
      const res = await call<{ messages: ChatMessage[]; changedVersion?: number }>('chat', { runId: run.summary.id, text: t, context: ctx });
      await afterChange(res.changedVersion);
      if (res.changedVersion) toast(`Applied as v${res.changedVersion}`, 'ok');
      setCtx({});
    } catch (e) {
      toast((e as Error).message, 'error');
    } finally {
      setPending(null);
      setBusy(false);
    }
  };

  const act = async (fn: () => Promise<{ version: number }>, msg: (v: number) => string) => {
    setBusy(true);
    try {
      const { version } = await fn();
      await afterChange(version);
      toast(msg(version), 'ok');
    } catch (e) {
      toast((e as Error).message, 'error');
    } finally {
      setBusy(false);
    }
  };
  const undo = () => act(() => call('undo', { runId: run.summary.id }), (v) => `Undone — the previous design is now v${v}`);
  const restore = (version: number) => act(() => call('restore', { runId: run.summary.id, version }), (v) => `Restored v${version} as v${v}`);

  const viewVersion = async (version: number) => {
    if (version === latest) return setViewing(null);
    try {
      setViewing(await call('versionView', { runId: run.summary.id, version }));
    } catch (e) {
      toast((e as Error).message, 'error');
    }
  };

  const dl = async (format: 'pdf' | 'md') => {
    try {
      const f = await call<{ name: string; mime: string; b64: string }>('download', { runId: run.summary.id, format, version: rev.version });
      download(f.name, f.mime, f.b64);
    } catch (e) {
      toast((e as Error).message, 'error');
    }
  };

  // Selection → "Ask about selection"
  const onMouseUp = () => {
    const s = window.getSelection();
    const text = s?.toString().trim() ?? '';
    if (!s || !text || text.length < 3 || !s.rangeCount) return setSel(null);
    const rect = s.getRangeAt(0).getBoundingClientRect();
    const node = s.anchorNode instanceof Element ? s.anchorNode : s.anchorNode?.parentElement;
    const sectionId = node?.closest<HTMLElement>('[data-section]')?.dataset.section;
    setSel({ x: rect.left + rect.width / 2, y: rect.top - 8, text: text.slice(0, 1500), sectionId });
  };

  // Resizable panes
  const drag = (which: 0 | 1) => (e: React.PointerEvent) => {
    const startX = e.clientX;
    const start = [...widths] as [number, number];
    const el = e.currentTarget as HTMLElement;
    el.classList.add('dragging');
    el.setPointerCapture(e.pointerId);
    const move = (ev: PointerEvent) => {
      const dx = ev.clientX - startX;
      const next: [number, number] = which === 0 ? [Math.min(520, Math.max(200, start[0] + dx)), start[1]] : [start[0], Math.min(680, Math.max(300, start[1] - dx))];
      setWidths(next);
    };
    const up = () => {
      el.classList.remove('dragging');
      window.removeEventListener('pointermove', move);
      window.removeEventListener('pointerup', up);
    };
    window.addEventListener('pointermove', move);
    window.addEventListener('pointerup', up);
  };

  const keyPane = (which: 0 | 1) => (e: React.KeyboardEvent) => {
    const d = e.key === 'ArrowLeft' ? -20 : e.key === 'ArrowRight' ? 20 : 0;
    if (!d) return;
    setWidths(which === 0 ? [Math.min(520, Math.max(200, widths[0] + d)), widths[1]] : [widths[0], Math.min(680, Math.max(300, widths[1] - d))]);
  };

  const changedCount = lastChange?.changedSections.length ?? 0;
  const conflicts = rev.model.decisions.filter((d) => d.status === 'conflict');

  return (
    <div className={`studio ${full ? 'fullscreen' : ''}`} style={full ? { background: 'var(--bg)' } : undefined}>
      {!full && (
        <>
          <aside className="pane left" style={{ width: widths[0], flexShrink: 0 }}>
            <LeftPanel run={run} rev={rev} sections={sections} active={active} goto={goto} tab={leftTab} setTab={setLeftTab} focusId={focusId} onAsk={(id, text) => { setCtx({ selection: text }); setFocusId(id); }} />
          </aside>
          <div className="splitter" role="separator" aria-orientation="vertical" aria-label="Resize outline panel" tabIndex={0} onPointerDown={drag(0)} onKeyDown={keyPane(0)} />
        </>
      )}
      <section className="pane center grow">
        <div className="doc-toolbar">
          <select className="select" style={{ width: 'auto', maxWidth: 300, height: 30, padding: '0 8px' }} value={rev.version} onChange={(e) => viewVersion(Number(e.target.value))} aria-label="Version">
            {[...run.history].reverse().map((h) => (
              <option key={h.version} value={h.version}>v{h.version}{h.version === latest ? ' (latest)' : ''} — {h.summary.slice(0, 60)}</option>
            ))}
          </select>
          <button className="btn sm" onClick={() => setModal({ kind: 'history' })}>History</button>
          <button className="btn sm" disabled={latest < 2} onClick={() => setModal({ kind: 'compare', a: Math.max(1, latest - 1), b: latest })}>Compare</button>
          <span className="spacer" />
          <span className="save-status" aria-live="polite">
            <span className={`led ${busy ? 'busy' : ''}`} />
            {busy ? 'Working…' : frozen ? `Frozen · v${run.approval?.version ?? latest}` : `Saved · v${latest} · ${ago(run.revision.createdAt)}`}
          </span>
          <button className="btn sm" onClick={() => dl('pdf')}>⇩ PDF</button>
          <button className="btn sm" onClick={() => dl('md')}>⇩ MD</button>
          <button className="btn sm icon-btn" onClick={() => setFull(!full)} title={full ? 'Exit full screen' : 'Full screen'} aria-label="Toggle full screen">{full ? '⤡' : '⤢'}</button>
          {!frozen && <button className="btn primary sm" onClick={() => setModal({ kind: 'approve' })}>Review & approve →</button>}
          {frozen && run.approval && <button className="btn primary sm" onClick={onApproved}>Engineering plan →</button>}
        </div>
        {viewing && (
          <div className="change-banner" style={{ background: 'var(--info-soft)' }}>
            <b>Viewing v{viewing.revision.version}</b> (read-only) — {viewing.revision.summary}
            <span className="spacer" />
            <button className="btn sm" onClick={() => setModal({ kind: 'compare', a: viewing.revision.version, b: latest })}>Compare with latest</button>
            <button className="btn sm" onClick={() => setViewing(null)}>Back to latest</button>
          </div>
        )}
        {!viewing && highlight.size > 0 && lastChange && (
          <div className="change-banner">
            <span className="dot changed" />
            <span className="grow"><b>v{latest}</b>: {run.revision.summary}{changedCount ? '' : ''}</span>
            <button className="btn sm" onClick={() => setModal({ kind: 'compare', a: latest - 1, b: latest })}>View changes</button>
            <button className="btn sm ghost" onClick={() => setHighlight(new Set())}>Dismiss</button>
          </div>
        )}
        {conflicts.length > 0 && !viewing && (
          <div className="change-banner" style={{ background: 'var(--bad-soft)' }}>
            ⛔ <span className="grow"><b>Conflict with a mandatory PRD requirement:</b> {conflicts.map((c) => `${c.id} — ${c.conflict}`).join(' · ')}</span>
          </div>
        )}
        <div className="doc-scroll" ref={scrollRef} onMouseUp={onMouseUp} onScroll={() => sel && setSel(null)}>
          <div className="doc">
            <div className="doc-title">
              <div className="faint small" style={{ fontWeight: 600, letterSpacing: '0.05em', textTransform: 'uppercase' }}>System design · v{rev.version}{rev.version !== latest ? ' (historical)' : ''}</div>
              <h1>{rev.model.systemName}</h1>
              <div className="row wrap small muted" style={{ marginTop: 6 }}>
                <span>Source: {run.prd.fileName}</span>·<span>{rev.inputs.requirements.filter((r) => !r.tags.includes('exclusion')).length} requirements in scope</span>·<span>{rev.model.decisions.length} decisions</span>·
                <span className={`chip ${rev.mode === 'ai' ? 'ok' : 'accent'}`}>{rev.mode === 'ai' ? 'AI-assisted' : 'Deterministic engine'}</span>
                {run.ai?.status === 'running' || run.ai?.status === 'queued' ? <span className="chip info"><Spinner /> AI requirements review running</span> : null}
              </div>
            </div>
            {sections.map((s) => (
              <SectionView key={s.id} s={s} rev={rev} changed={!viewing && highlight.has(s.id)} frozen={frozen || !!viewing} onRef={onRef}
                onAsk={() => setCtx({ sectionId: s.id })}
                onEdit={() => setModal({ kind: 'edit', section: s })} />
            ))}
          </div>
        </div>
        {sel && (
          <div className="selection-pop" style={{ left: sel.x, top: sel.y, transform: 'translate(-50%, -100%)' }}>
            <button className="btn primary sm" onMouseDown={(e) => e.preventDefault()} onClick={() => { setCtx({ sectionId: sel.sectionId, selection: sel.text }); setSel(null); window.getSelection()?.removeAllRanges(); }}>✦ Ask the architect about this</button>
          </div>
        )}
      </section>
      {!full && (
        <>
          <div className="splitter" role="separator" aria-orientation="vertical" aria-label="Resize chat panel" tabIndex={0} onPointerDown={drag(1)} onKeyDown={keyPane(1)} />
          <aside className="pane right" style={{ width: widths[1], flexShrink: 0 }}>
            <ChatPanel run={run} pending={pending} busy={busy} ctx={ctx} setCtx={setCtx} send={send} onRef={onRef} latest={latest} frozen={frozen}
              onCompare={(a, b) => setModal({ kind: 'compare', a, b })} onUndo={undo} onRestore={restore} onGoto={goto} />
          </aside>
        </>
      )}
      {modal?.kind === 'compare' && <CompareModal runId={run.summary.id} history={run.history} a={modal.a} b={modal.b} onClose={() => setModal(null)} />}
      {modal?.kind === 'history' && <HistoryModal history={run.history} latest={latest} frozen={frozen} onClose={() => setModal(null)} onView={(v) => { setModal(null); viewVersion(v); }} onRestore={(v) => { setModal(null); restore(v); }} onCompare={(a, b) => setModal({ kind: 'compare', a, b })} />}
      {modal?.kind === 'edit' && <EditSectionModal section={modal.section} initial={modal.section.manual?.text ?? sectionText({ ...modal.section, manual: undefined })} onClose={() => setModal(null)} onSave={async (text) => { setModal(null); await act(() => call('editSection', { runId: run.summary.id, sectionId: modal.section.id, text }), (v) => (text === null ? `Manual edit removed (v${v})` : `Section saved as v${v}`)); }} />}
      {modal?.kind === 'approve' && <ApproveModal run={run} onClose={() => setModal(null)} onApproved={() => { setModal(null); onApproved(); }} onRejected={async () => { setModal(null); await reload(); }} onDownload={dl} />}
    </div>
  );
}

function SectionView({ s, rev, changed, frozen, onRef, onAsk, onEdit }: { s: DesignSection; rev: Revision; changed: boolean; frozen: boolean; onRef: (id: string) => void; onAsk: () => void; onEdit: () => void }) {
  return (
    <section className={`section ${changed ? 'changed' : ''}`} data-section={s.id} id={s.id} aria-labelledby={`${s.id}-h`}>
      <div className="section-actions">
        <button className="btn sm" onClick={onAsk} title="Ask the architect about this section">Ask</button>
        {!frozen && <button className="btn sm" onClick={onEdit} title="Edit this section manually">Edit</button>}
      </div>
      <h2 id={`${s.id}-h`}>
        <span className="n">{String(s.number).padStart(2, '0')}</span>
        {s.title}
        {changed && <span className="chip warn">Updated in v{rev.version}</span>}
        {s.manual && <span className={`chip ${s.manual.stale ? 'bad' : 'accent'}`}>{s.manual.stale ? 'Manual edit · generated content changed' : 'Manually edited'}</span>}
      </h2>
      {s.manual && (
        <>
          <div className="manual-box">{s.manual.text}</div>
          {s.manual.stale && <div className="callout warning"><span>⚠️</span><div><b>Your edit was kept.</b> The generated content for this section changed after your edit. Review the generated version below and update or remove your edit.</div></div>}
          <details className="det"><summary>Generated content</summary><div>{s.blocks.map((b, i) => <BlockView key={i} b={b} model={rev.model} onRef={onRef} />)}</div></details>
        </>
      )}
      {!s.manual && s.blocks.map((b, i) => <BlockView key={i} b={b} model={rev.model} onRef={onRef} />)}
    </section>
  );
}

// ───────── Left panel ─────────
type LeftTab = 'outline' | 'requirements' | 'assumptions' | 'decisions' | 'risks' | 'issues';

function LeftPanel({ run, rev, sections, active, goto, tab, setTab, focusId, onAsk }: { run: RunView; rev: Revision; sections: DesignSection[]; active: string; goto: (id: string) => void; tab: LeftTab; setTab: (t: LeftTab) => void; focusId: string | null; onAsk: (id: string, text: string) => void }) {
  const [q, setQ] = useState('');
  const listRef = useRef<HTMLDivElement>(null);
  const changed = new Set(run.revision.changes?.changedSections.map((s) => s.id) ?? []);
  const reqs = rev.inputs.requirements;
  const m = rev.model;
  const ql = q.toLowerCase();
  const hit = (...xs: (string | undefined)[]) => !ql || xs.some((x) => x?.toLowerCase().includes(ql));

  useEffect(() => {
    if (!focusId) return;
    const t = setTimeout(() => {
      const el = listRef.current?.querySelector<HTMLElement>(`[data-id="${focusId}"]`);
      el?.scrollIntoView({ block: 'center', behavior: 'smooth' });
      if (el) {
        el.style.background = 'var(--accent-soft)';
        setTimeout(() => (el.style.background = ''), 1600);
      }
    }, 60);
    return () => clearTimeout(t);
  }, [focusId, tab]);

  const groups = useMemo(() => {
    const g: Record<string, DesignSection[]> = {};
    sections.forEach((s) => (g[s.group] ??= []).push(s));
    return g;
  }, [sections]);

  const tabs: [LeftTab, string, number?][] = [
    ['outline', 'Outline'],
    ['requirements', 'Reqs', reqs.length],
    ['assumptions', 'Assumptions', m.assumptions.length],
    ['decisions', 'ADRs', m.decisions.length],
    ['risks', 'Risks', m.risks.length],
    ['issues', 'Issues', rev.inputs.issues.length],
  ];

  return (
    <>
      <div className="pane-head">
        <input className="input" placeholder="Search outline, requirements, ADRs…" value={q} onChange={(e) => setQ(e.target.value)} aria-label="Search" />
      </div>
      <div className="tabs" role="tablist">
        {tabs.map(([k, l, c]) => (
          <button key={k} role="tab" aria-selected={tab === k} className={`tab ${tab === k ? 'active' : ''}`} onClick={() => setTab(k)}>
            {l}{c !== undefined && <span className="count">{c}</span>}
          </button>
        ))}
      </div>
      <div className="scroll grow" ref={listRef}>
        {tab === 'outline' && Object.entries(groups).map(([g, ss]) => {
          const vis = ss.filter((s) => hit(s.title));
          if (!vis.length) return null;
          return (
            <div key={g}>
              <div className="outline-group">{g}</div>
              {vis.map((s) => (
                <button key={s.id} className={`outline-item ${active === s.id ? 'active' : ''}`} onClick={() => goto(s.id)}>
                  <span className="num">{s.number}</span>
                  <span className="grow ellipsis">{s.title}</span>
                  {s.manual && <span className={`dot ${s.manual.stale ? 'stale' : 'manual'}`} title={s.manual.stale ? 'Manual edit needs review' : 'Manually edited'} />}
                  {changed.has(s.id) && rev.version === run.revision.version && <span className="dot changed" title={`Changed in v${run.revision.version}`} />}
                </button>
              ))}
            </div>
          );
        })}
        {tab === 'requirements' && reqs.filter((r) => hit(r.id, r.statement, r.tags.join(' '))).map((r) => (
          <div key={r.id} className="list-item" data-id={r.id} style={r.tags.includes('exclusion') ? { opacity: 0.55 } : undefined}>
            <div className="head">
              <span className="id">{r.id}</span>
              <span className={`chip ${r.priority === 'must' ? 'bad' : r.priority === 'should' ? 'warn' : ''}`} style={{ height: 18 }}>{r.priority.toUpperCase()}</span>
              <ProvChip p={r.provenance} />
              {r.tags.includes('exclusion') && <span className="chip">waived</span>}
              <span className="spacer" />
              <button className="linklike tiny" onClick={() => onAsk(r.id, `${r.id}: ${r.statement}`)}>Ask</button>
            </div>
            <div>{r.statement}</div>
            {r.sources.slice(0, 2).map((s) => (
              <div key={s.paragraphId} className="quote" title={s.quote}>
                <span className="mono" style={{ fontStyle: 'normal' }}>{s.paragraphId}{s.page ? ` · p.${s.page}` : ''}</span> {s.sectionTitle} — “{s.quote.slice(0, 140)}{s.quote.length > 140 ? '…' : ''}”
              </div>
            ))}
            {r.measures.length > 0 && <div className="row wrap" style={{ marginTop: 4 }}>{r.measures.slice(0, 3).map((x, i) => <span key={i} className="chip outline" style={{ height: 18 }}>{x.raw}</span>)}</div>}
          </div>
        ))}
        {tab === 'assumptions' && m.assumptions.filter((a) => hit(a.id, a.label, a.rationale)).map((a) => (
          <div key={a.id} className="list-item" data-id={a.id}>
            <div className="head">
              <span className="id">{a.id}</span>
              <b className="grow">{a.label}</b>
              <ProvChip p={a.provenance} />
            </div>
            <div className="row" style={{ alignItems: 'baseline' }}>
              <span style={{ fontSize: 16, fontWeight: 700 }}>{typeof a.value === 'number' ? fmt(a.value, 3) : a.value}</span>
              <span className="muted small">{a.unit}</span>
              <span className="spacer" />
              <span className={`chip ${a.confidence === 'low' ? 'warn' : a.confidence === 'high' ? 'ok' : ''}`} style={{ height: 18 }}>{a.confidence} confidence</span>
            </div>
            {a.scenarios && <div className="small muted">Low {fmt(a.scenarios.low, 3)} · <b>Base {fmt(a.scenarios.base, 3)}</b> · High {fmt(a.scenarios.high, 3)}</div>}
            <div className="small" style={{ marginTop: 3 }}>{a.rationale}</div>
            <div className="tiny faint" style={{ marginTop: 3 }}>Impact: {a.impact}</div>
            <div className="tiny faint">Tell the architect “set {a.label.toLowerCase()} to …” to change it.</div>
          </div>
        ))}
        {tab === 'decisions' && m.decisions.filter((d) => hit(d.id, d.title, d.chosen, d.decision)).map((d) => {
          const chosen = d.alternatives.find((x) => x.option === d.chosen);
          return (
            <div key={d.id} className="list-item" data-id={d.id}>
              <div className="head">
                <span className="id">{d.id}</span>
                <b className="grow">{d.title}</b>
                {d.status !== 'accepted' && <span className={`chip ${d.status === 'conflict' ? 'bad' : 'accent'}`} style={{ height: 18 }}>{d.status}</span>}
              </div>
              <div><b>{chosen?.label ?? d.chosen}</b>{chosen ? <span className="faint small"> · score {chosen.total}</span> : null}</div>
              <div className="small muted" style={{ marginTop: 3 }}>
                {d.alternatives.filter((x) => x.option !== d.chosen).slice(0, 3).map((x) => <div key={x.option}>{x.label}: {x.eliminatedBy ? <span className="faint">eliminated — {x.eliminatedBy}</span> : `score ${x.total}`}</div>)}
              </div>
              {d.conflict && <div className="small" style={{ color: 'var(--bad)', marginTop: 3 }}>⚠ {d.conflict}</div>}
              <button className="linklike tiny" style={{ marginTop: 4 }} onClick={() => onAsk(d.id, `${d.id} ${d.title}: chose ${chosen?.label ?? d.chosen}`)}>Ask why</button>
            </div>
          );
        })}
        {tab === 'risks' && m.risks.filter((r) => hit(r.id, r.title, r.description)).map((r) => (
          <div key={r.id} className="list-item" data-id={r.id}>
            <div className="head"><span className="id">{r.id}</span><b className="grow">{r.title}</b><span className={`chip ${r.severity === 'critical' || r.severity === 'high' ? 'bad' : r.severity === 'medium' ? 'warn' : ''}`} style={{ height: 18 }}>{r.severity}</span></div>
            <div className="small">{r.description}</div>
            <div className="small muted" style={{ marginTop: 3 }}>Mitigation: {r.mitigation}</div>
          </div>
        ))}
        {tab === 'issues' && (rev.inputs.issues.length ? rev.inputs.issues.filter((i) => hit(i.id, i.description)).map((i) => (
          <div key={i.id} className="list-item" data-id={i.id}>
            <div className="head"><span className="id">{i.id}</span><span className={`chip ${i.severity === 'critical' ? 'bad' : i.severity === 'warning' ? 'warn' : 'info'}`} style={{ height: 18 }}>{i.type}</span></div>
            <div className="small">{i.description}</div>
            <div className="small muted" style={{ marginTop: 3 }}><Inline text={`Resolution: ${i.resolution}`} /></div>
          </div>
        )) : <div className="empty small">No contradictions, ambiguities or embedded instructions detected.</div>)}
      </div>
    </>
  );
}

// ───────── Chat ─────────
const STAGES = ['Classifying: question or change?', 'Grounding in the current design model', 'Validating against requirements and catalog', 'Recomputing affected sections'];

function ChatPanel({ run, pending, busy, ctx, setCtx, send, onRef, latest, frozen, onCompare, onUndo, onRestore, onGoto }: {
  run: RunView; pending: ChatMessage | null; busy: boolean; ctx: Ctx; setCtx: (c: Ctx) => void; send: (t: string) => void; onRef: (id: string) => void; latest: number; frozen: boolean;
  onCompare: (a: number, b: number) => void; onUndo: () => void; onRestore: (v: number) => void; onGoto: (id: string) => void;
}) {
  const [text, setText] = useState('');
  const [stage, setStage] = useState(0);
  const scroll = useRef<HTMLDivElement>(null);
  const msgs = pending ? [...run.chat, pending] : run.chat;

  useEffect(() => {
    scroll.current?.scrollTo({ top: scroll.current.scrollHeight, behavior: 'smooth' });
  }, [msgs.length, busy]);
  useEffect(() => {
    if (!busy) return setStage(0);
    const t = setInterval(() => setStage((s) => Math.min(s + 1, STAGES.length - 1)), 650);
    return () => clearInterval(t);
  }, [busy]);

  const submit = () => {
    if (!text.trim()) return;
    send(text);
    setText('');
  };
  const sectionTitle = (id?: string) => run.sections.find((s) => s.id === id)?.title;

  return (
    <>
      <div className="pane-head">
        <span className="logo" style={{ width: 24, height: 24, borderRadius: 6, background: 'linear-gradient(135deg,#2f6bff,#7b5cff)', display: 'grid', placeItems: 'center', color: '#fff', fontSize: 12 }}>✦</span>
        <div className="grow">
          <b style={{ fontSize: 13 }}>AI Architect</b>
          <div className="tiny faint">{run.aiStatus}</div>
        </div>
      </div>
      <div className="chat-scroll" ref={scroll} aria-live="polite">
        {msgs.map((m) => (
          <div key={m.id} className={`msg ${m.role} ${m.kind ?? ''}`}>
            {m.role === 'user' ? (
              <>
                {(m.context?.sectionId || m.context?.selection) && <div className="msg-ctx">↳ {m.context.selection ? `“${m.context.selection.slice(0, 80)}${m.context.selection.length > 80 ? '…' : ''}”` : sectionTitle(m.context.sectionId)}</div>}
                {m.text}
              </>
            ) : (
              <>
                <div className="msg-meta">
                  {m.kind === 'change' && <span className="chip ok" style={{ height: 18 }}>Change applied · v{m.version}</span>}
                  {m.kind === 'clarify' && <span className="chip warn" style={{ height: 18 }}>Needs clarification</span>}
                  {m.kind === 'answer' && m.version && <span className="chip" style={{ height: 18 }}>Answer · design v{m.version} · no changes made</span>}
                  {m.mode && <span className="faint">{m.mode === 'ai' ? 'AI' : 'deterministic'}</span>}
                  <span className="spacer" />
                  <span>{ago(m.at)}</span>
                </div>
                <Rich text={m.text} onRef={onRef} />
                {m.comparison && (
                  <div className="tbl-wrap" style={{ marginTop: 8 }}>
                    <table className="tbl">
                      <thead><tr>{m.comparison.columns.map((c, i) => <th key={i}>{c}</th>)}</tr></thead>
                      <tbody>{m.comparison.rows.map((r, i) => <tr key={i}>{r.map((c, j) => <td key={j}>{c}</td>)}</tr>)}</tbody>
                    </table>
                  </div>
                )}
                {m.kind === 'change' && m.version && m.version > 1 && (
                  <div className="msg-actions">
                    <button className="btn sm" onClick={() => onCompare(m.version! - 1, m.version!)}>View changes</button>
                    {m.refs?.[0]?.startsWith('sec-') && <button className="btn sm ghost" onClick={() => onGoto(m.refs![0])}>Go to section</button>}
                  </div>
                )}
              </>
            )}
          </div>
        ))}
        {busy && (
          <div className="thinking">
            {STAGES.map((s, i) => (
              <div key={s} className="row" style={{ opacity: i <= stage ? 1 : 0.35 }}>
                <span>{i < stage ? '✓' : i === stage ? <Spinner /> : '·'}</span>
                <span>{s}</span>
              </div>
            ))}
          </div>
        )}
      </div>
      <div className="composer">
        {!busy && run.suggestions.length > 0 && (
          <div className="suggestions">
            {run.suggestions.slice(0, 4).map((s) => <button key={s} className="suggestion" onClick={() => send(s)}>{s}</button>)}
          </div>
        )}
        {(ctx.sectionId || ctx.selection) && (
          <div className="ctx-chip">
            <span className="ellipsis">Context: {ctx.selection ? `“${ctx.selection.slice(0, 70)}${ctx.selection.length > 70 ? '…' : ''}”` : sectionTitle(ctx.sectionId)}</span>
            <button className="btn ghost sm icon-btn" style={{ width: 20, height: 20 }} onClick={() => setCtx({})} aria-label="Clear context">✕</button>
          </div>
        )}
        <div className="row" style={{ alignItems: 'flex-end' }}>
          <textarea
            className="textarea grow"
            placeholder={frozen ? 'Ask about the approved design…' : 'Ask why, or tell me what to change…'}
            value={text}
            rows={2}
            onChange={(e) => setText(e.target.value)}
            onKeyDown={(e) => { if (e.key === 'Enter' && !e.shiftKey) { e.preventDefault(); submit(); } }}
            aria-label="Message the AI architect"
          />
          <button className="btn primary" style={{ height: 44 }} disabled={busy || !text.trim()} onClick={submit}>Send</button>
        </div>
        <div className="tiny faint" style={{ marginTop: 6 }}>Questions never change the design. Change requests apply immediately as a new version; earlier versions stay in history.</div>
      </div>
    </>
  );
}
