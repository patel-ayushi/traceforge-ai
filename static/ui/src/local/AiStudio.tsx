import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import type { ProjectView } from '@agent/harness';
import type { ChatTurn, Recommendation, Section, VersionRecord } from '@agent/schemas';
import { BlockView } from '../blocks';
import { DiagramContext, type DiagramInfo } from '../DiagramViewer';
import { IconBacklog, IconChevronUp, IconCompare, IconDownload, IconFile, IconInfo, IconSpark } from '../icons';
import { ago, Modal, Spinner, useLocal, useToast } from '../ui';
import { local, WAIT_REASON, type CompareView, type Health, type JobView } from './client';
import { Markdown } from './Markdown';
import { HOSTED, JOB_POLL_MS } from './transport';

type Ctx = { sectionId?: string; selection?: string };

export function AiStudio({ view, reload, health, onPlan }: { view: ProjectView; reload: () => Promise<ProjectView>; health: Health | null; onPlan?: () => void }) {
  const p = view.project;
  // Pane widths are fractions of the studio width (Contents ≈ 17.5%, Studio chat ≈ 26%), clamped to readable minimums.
  const [frac, setFrac] = useLocal<[number, number]>('tf-ai-panes-v2', [0.175, 0.26]);
  const [studioW, setStudioW] = useState(() => window.innerWidth);
  const studioRef = useRef<HTMLDivElement>(null);
  const navRef = useRef<HTMLDivElement>(null);
  const [viewVer, setViewVer] = useState<VersionRecord | null>(null);
  const [active, setActive] = useState('executive-summary');
  const [ctx, setCtx] = useState<Ctx>({});
  const [job, setJob] = useState<JobView | null>(null);
  const [sending, setSending] = useState<string | null>(null);
  const [modal, setModal] = useState<null | { kind: 'compare'; a: number; b: number } | { kind: 'approve' }>(null);
  const [sel, setSel] = useState<{ x: number; y: number; text: string; sectionId?: string } | null>(null);
  const [exporting, setExporting] = useState<string | null>(null);
  const scrollRef = useRef<HTMLDivElement>(null);
  const toast = useToast();

  const current = view.version!;
  const rec = viewVer ?? current;
  const state = rec.state;
  const historical = rec.version !== p.currentVersion;
  const approvedSet = useMemo(() => new Set(view.approvals.map((a) => a.version)), [view.approvals]);
  const isApproved = approvedSet.has(rec.version);
  const changed = useMemo(() => new Set(rec.kind === 'modification' ? rec.changes?.sectionsChanged.map((s) => s.id) ?? [] : []), [rec]);
  const busyJob = job && (job.status === 'running' || job.status === 'queued') ? job : null;
  const aiOk = !!health?.ai.available;

  // ── job polling ──
  const jobId = view.job?.id;
  useEffect(() => {
    if (!jobId) return;
    let alive = true;
    const tick = async () => {
      try {
        const j = await local.job(jobId);
        if (!alive) return;
        setJob(j);
        if (j.status !== 'running' && j.status !== 'queued') {
          setViewVer(null);
          await reload();
          setSending(null);
        }
      } catch {
        /* retry */
      }
    };
    tick();
    const t = setInterval(tick, JOB_POLL_MS);
    return () => { alive = false; clearInterval(t); };
  }, [jobId, reload]);

  // Scroll to first changed section after a new version arrives.
  const lastSeen = useRef(p.currentVersion);
  useEffect(() => {
    if (p.currentVersion !== lastSeen.current) {
      lastSeen.current = p.currentVersion;
      const first = current.changes?.sectionsChanged[0]?.id;
      if (first && current.kind === 'modification') setTimeout(() => goto(first), 150);
    }
  }, [p.currentVersion]); // eslint-disable-line react-hooks/exhaustive-deps

  // Contents navigation. Diagrams render lazily and can change height while a smooth scroll is in flight, so the
  // position is settled afterwards; the active entry stays on the target meanwhile.
  const navLock = useRef(0);
  const goto = useCallback((id: string) => {
    setActive(id);
    const el = document.getElementById(`sec-${id}`);
    if (!el) return;
    const reduce = window.matchMedia?.('(prefers-reduced-motion: reduce)').matches;
    navLock.current = Date.now() + 2500;
    el.scrollIntoView({ behavior: reduce ? 'auto' : 'smooth', block: 'start' });
    let tries = 0;
    const settle = () => {
      const sc = scrollRef.current;
      if (!sc) return;
      const off = el.getBoundingClientRect().top - sc.getBoundingClientRect().top;
      if (Math.abs(off - 12) > 6 && tries++ < 8) {
        el.scrollIntoView({ block: 'start' });
        window.setTimeout(settle, 200);
      } else {
        navLock.current = 0;
        setActive(id);
      }
    };
    window.setTimeout(settle, reduce ? 50 : 800);
  }, []);

  // A reference (ADR-004, ASM-002, FR-012…) jumps to where the document defines it: the table row, term or heading
  // that starts with that identifier.
  const onRef = useCallback((id: string) => {
    const root = scrollRef.current;
    if (!root) return;
    const starts = (el: Element) => (el.textContent ?? '').trim().startsWith(id);
    const row = Array.from(root.querySelectorAll('td:first-child, dt, h3, h4, summary')).find(starts);
    const el = (row?.closest('tr, details, dt') ?? row) as HTMLElement | undefined;
    if (el) { el.scrollIntoView({ behavior: 'smooth', block: 'center' }); el.classList.add('flash'); setTimeout(() => el.classList.remove('flash'), 1400); }
  }, []);

  useEffect(() => {
    const el = studioRef.current;
    if (!el) return;
    const ro = new ResizeObserver(() => setStudioW(el.clientWidth));
    ro.observe(el);
    return () => ro.disconnect();
  }, []);
  const clampW = (v: number, lo: number, hi: number) => Math.round(Math.min(hi, Math.max(lo, v)));
  const leftW = clampW(frac[0] * studioW, 220, 380);
  const rightW = clampW(frac[1] * studioW, 340, 580);

  // Keep the active Contents entry visible while the document scrolls.
  useEffect(() => {
    const nav = navRef.current;
    const item = nav?.querySelector<HTMLElement>(`[data-nav="${active}"]`);
    if (!nav || !item) return;
    const a = item.offsetTop;
    const b = a + item.offsetHeight;
    if (a < nav.scrollTop + 8 || b > nav.scrollTop + nav.clientHeight - 8) nav.scrollTo({ top: a - nav.clientHeight / 3, behavior: 'smooth' });
  }, [active]);

  // Active section tracking.
  useEffect(() => {
    const sc = scrollRef.current;
    if (!sc) return;
    const on = () => {
      if (Date.now() < navLock.current) return;
      const top = sc.getBoundingClientRect().top + 80;
      let cur = state.sections[0]?.id;
      for (const el of Array.from(sc.querySelectorAll<HTMLElement>('[data-section]'))) if (el.getBoundingClientRect().top <= top) cur = el.dataset.section!;
      setActive(cur);
    };
    sc.addEventListener('scroll', on, { passive: true });
    return () => sc.removeEventListener('scroll', on);
  }, [state]);

  const send = async (text: string, c: Ctx = ctx, apply?: string) => {
    const t = text.trim();
    if (!t || busyJob || sending) return;
    if (historical) return toast(`You are viewing v${rec.version}. Return to the current version (v${p.currentVersion}) to continue the conversation.`, 'error');
    setSending(t);
    try {
      // A client id makes the submission idempotent: a double click or a network retry cannot create a second turn.
      await local.chat(p.id, t, c, p.currentVersion, { clientId: crypto.randomUUID(), apply });
      setCtx({});
      const v = await reload();
      // The job may already have finished (e.g. an immediate error): nothing left to poll.
      if (!v.job) setSending(null);
    } catch (e) {
      setSending(null);
      toast((e as Error).message, 'error');
      if ((e as { code?: string }).code === 'stale') await reload();
    }
  };

  // Retry re-runs the same message server-side: no retyping and no duplicate user bubble.
  const retry = async (messageId: string) => {
    if (busyJob || sending) return;
    setSending('…');
    try {
      await local.retry(p.id, messageId);
      const v = await reload();
      if (!v.job) setSending(null);
    } catch (e) {
      setSending(null);
      toast((e as Error).message, 'error');
      await reload();
    }
  };

  const viewVersion = async (v: number) => {
    if (v === p.currentVersion) return setViewVer(null);
    try { setViewVer(await local.version(p.id, v)); } catch (e) { toast((e as Error).message, 'error'); }
  };

  const action = async (fn: () => Promise<unknown>, ok?: string) => {
    try { await fn(); setViewVer(null); await reload(); if (ok) toast(ok); } catch (e) { toast((e as Error).message, 'error'); }
  };

  const exportDoc = async (version: number, kind: 'pdf' | 'md') => {
    setExporting(`${kind}-${version}`);
    if (kind === 'pdf') toast('Preparing the PDF (diagrams, contents, page numbers) — this takes about a minute…');
    try { const name = await local.download(p.id, version, kind); toast(`Downloaded ${name}`); } catch (e) { toast((e as Error).message, 'error'); } finally { setExporting(null); }
  };

  const setPane = (which: 0 | 1, px: number) => {
    const f = px / Math.max(1, studioW);
    setFrac(which === 0 ? [Math.min(0.3, Math.max(0.12, f)), frac[1]] : [frac[0], Math.min(0.4, Math.max(0.18, f))]);
  };
  const drag = (which: 0 | 1) => (e: React.PointerEvent) => {
    const startX = e.clientX;
    const start = [leftW, rightW];
    const el = e.currentTarget as HTMLElement;
    el.classList.add('dragging');
    el.setPointerCapture(e.pointerId);
    const move = (ev: PointerEvent) => {
      const dx = ev.clientX - startX;
      setPane(which, which === 0 ? clampW(start[0] + dx, 220, 380) : clampW(start[1] - dx, 340, 580));
    };
    const up = () => { el.classList.remove('dragging'); window.removeEventListener('pointermove', move); window.removeEventListener('pointerup', up); };
    window.addEventListener('pointermove', move);
    window.addEventListener('pointerup', up);
  };

  const onMouseUp = () => {
    const s = window.getSelection();
    const text = s?.toString().trim() ?? '';
    if (!s || text.length < 3 || text.length > 2000) return setSel(null);
    const r = s.getRangeAt(0).getBoundingClientRect();
    const secEl = (s.anchorNode?.parentElement as HTMLElement | null)?.closest<HTMLElement>('[data-section]');
    setSel({ x: r.left + r.width / 2, y: r.top, text, sectionId: secEl?.dataset.section });
  };

  const groups = useMemo(() => {
    const g = new Map<string, Section[]>();
    for (const s of state.sections) g.set(s.group, [...(g.get(s.group) ?? []), s]);
    return [...g.entries()];
  }, [state.sections]);
  const latestApproved = view.approvals.length ? Math.max(...view.approvals.map((a) => a.version)) : null;
  const splitKey = (which: 0 | 1) => (e: React.KeyboardEvent) => {
    if (e.key !== 'ArrowLeft' && e.key !== 'ArrowRight') return;
    e.preventDefault();
    const d = (e.key === 'ArrowRight' ? 1 : -1) * (which === 0 ? 16 : -16);
    setPane(which, which === 0 ? clampW(leftW + d, 220, 380) : clampW(rightW + d, 340, 580));
  };
  const diagramInfo = useMemo<DiagramInfo>(() => ({ components: state.architecture.components, cloud: state.architecture.platform.cloudKey, product: state.analysis.productName || p.title, version: rec.version }), [state, p.title, rec.version]);

  return (
    <div className="studio" ref={studioRef}>
      <aside className="pane left" style={{ width: leftW, flexShrink: 0 }} aria-label="Document contents">
        <div className="pane-head contents-head"><h2>Contents</h2><span className="faint small">{state.sections.length} sections</span></div>
        <nav className="pane-scroll contents" ref={navRef} aria-label="Sections">
          {groups.map(([g, secs]) => (
            <div key={g} className="toc-group" role="group" aria-label={g}>
              <div className="toc-group-label">{g}</div>
              <ul>
                {secs.map((s) => (
                  <li key={s.id}>
                    <a href={`#sec-${s.id}`} data-nav={s.id} className={`toc-item ${active === s.id ? 'active' : ''} ${s.applicable ? '' : 'na'}`} aria-current={active === s.id ? 'location' : undefined} onClick={(e) => { e.preventDefault(); goto(s.id); }}>
                      <span className="num">{s.number}</span>
                      <span className="grow toc-title">{s.title}</span>
                      {changed.has(s.id) && <span className="toc-badge" title={`Updated in v${rec.version}`}>v{rec.version}</span>}
                    </a>
                  </li>
                ))}
              </ul>
            </div>
          ))}
        </nav>
      </aside>
      <div className="splitter" role="separator" aria-orientation="vertical" aria-label="Resize contents panel" aria-valuenow={leftW} tabIndex={0} onPointerDown={drag(0)} onKeyDown={splitKey(0)} />

      <section className="pane center">
        <div className="doc-toolbar">
          <select className="select version-select" value={rec.version} onChange={(e) => viewVersion(Number(e.target.value))} aria-label="Design version">
            {[...view.versions].reverse().map((v) => <option key={v.version} value={v.version}>v{v.version}{v.version === p.currentVersion ? ' (current)' : ''}{approvedSet.has(v.version) ? ' · approved' : ''} — {v.summary.slice(0, 48)}</option>)}
          </select>
          <span className={`chip ${isApproved ? 'ok' : 'warn'}`}>{isApproved ? 'Approved' : 'Draft'}</span>
          <span className="save-status" title={busyJob || sending ? 'AI working…' : `Saved · v${p.currentVersion}`}><span className={`led ${busyJob || sending ? 'busy' : ''}`} /><span className="lbl">{busyJob || sending ? 'AI working…' : `Saved · v${p.currentVersion}`}</span></span>
          <span className="spacer" />
          <button className="btn sm" disabled={view.versions.length < 2} onClick={() => setModal({ kind: 'compare', a: Math.max(1, rec.version - 1), b: rec.version === 1 ? Math.min(2, p.currentVersion) : rec.version })} data-tip="Compare two versions side by side" data-tip-pos="below"><IconCompare size={16} /><span className="lbl">Compare</span></button>
          <button className="btn sm" disabled={!!exporting || !health?.pdf.available} onClick={() => exportDoc(rec.version, 'pdf')} data-tip={health?.pdf.available ? `Download v${rec.version} as PDF` : 'PDF export needs Google Chrome installed'} data-tip-pos="below">{exporting === `pdf-${rec.version}` ? <Spinner /> : <IconDownload size={16} />}<span className="lbl">{isApproved ? 'Approved PDF' : 'Draft PDF'}</span></button>
          <button className="btn sm ghost" disabled={!!exporting} onClick={() => exportDoc(rec.version, 'md')} data-tip="Download as Markdown" data-tip-pos="below"><IconFile size={16} /><span className="lbl">.md</span></button>
          {latestApproved && latestApproved !== rec.version && <button className="btn sm" disabled={!!exporting} onClick={() => exportDoc(latestApproved, 'pdf')} data-tip={`Download the approved snapshot v${latestApproved} as PDF`} data-tip-pos="below"><IconDownload size={16} />Approved v{latestApproved}</button>}
          {!isApproved && <button className="btn sm primary" disabled={!!busyJob || !!sending} onClick={() => setModal({ kind: 'approve' })}>Approve v{rec.version}</button>}
          {onPlan && <button className="btn sm" onClick={onPlan} data-tip={`Plan the engineering work from approved design v${latestApproved}`} data-tip-pos="below-end"><IconBacklog size={16} /><span className="lbl">Engineering plan</span></button>}
        </div>
        {historical && (
          <div className="change-banner" style={{ background: 'var(--info-soft)' }}>
            <span>Viewing <b>v{rec.version}</b> (history, read-only). The current version is v{p.currentVersion}.</span>
            <span className="spacer" />
            <button className="btn sm" onClick={() => setViewVer(null)}>Return to current</button>
          </div>
        )}
        {!historical && rec.kind === 'modification' && rec.changes && (
          <div className="change-banner">
            <span>✎ <b>v{rec.version}</b>: {rec.changes.summary} — {rec.changes.sectionsChanged.length} section(s), {rec.changes.componentsChanged.length} component(s), {rec.changes.decisionsChanged.length} decision(s) changed.</span>
            <span className="spacer" />
            <button className="btn sm" onClick={() => setModal({ kind: 'compare', a: rec.parentVersion ?? rec.version - 1, b: rec.version })}>Show changes</button>
          </div>
        )}
        <div className="doc-scroll" ref={scrollRef} onMouseUp={onMouseUp} onScroll={() => sel && setSel(null)}>
          <DiagramContext.Provider value={diagramInfo}>
          <article className="doc">
            <div className="doc-title">
              <div className="faint small" style={{ fontWeight: 600, letterSpacing: '0.05em', textTransform: 'uppercase' }}>System design document · v{rec.version}</div>
              <h1>{state.analysis.productName}</h1>
              <div className="muted">{state.architecture.style} · {state.architecture.platform.provider} · {state.requirements.length} requirements · {state.architecture.components.length} components · {state.decisions.length} decisions</div>
              {state.validation.warnings.length > 0 && (
                <details className="det" style={{ marginTop: 8 }}><summary className="small">{state.validation.warnings.length} validation warning(s)</summary><ul className="small">{state.validation.warnings.map((w, i) => <li key={i}>{w}</li>)}</ul></details>
              )}
            </div>
            {state.sections.map((s) => (
              <section key={s.id} id={`sec-${s.id}`} data-section={s.id} className={`section ${changed.has(s.id) && !historical ? 'changed' : ''}`}>
                <div className="section-actions">
                  <button className="btn sm" disabled={historical || !aiOk} onClick={() => setCtx({ sectionId: s.id })} title="Ask the AI Architect about this section">Ask</button>
                </div>
                <h2>
                  <span className="n">{String(s.number).padStart(2, '0')}</span>
                  {s.title}
                  {changed.has(s.id) && <span className="chip warn">Updated in v{rec.version}</span>}
                  <span className="chip outline" title={s.source === 'llm' ? 'Written by the AI model from the structured design' : s.source === 'hybrid' ? 'Rendered from the design model, with AI-written narrative' : 'Rendered deterministically from the design model'} style={{ marginLeft: 'auto', fontWeight: 500 }}>{s.source === 'llm' ? 'AI' : s.source === 'hybrid' ? 'AI + model' : 'model'}</span>
                </h2>
                {s.applicable ? s.blocks.map((b, i) => <BlockView key={i} b={b} model={undefined as never} onRef={onRef} />) : <p className="muted"><i>Not applicable: {s.notApplicableReason}</i></p>}
              </section>
            ))}
          </article>
          </DiagramContext.Provider>
        </div>
        {sel && !historical && (
          <div className="sel-pop" style={{ left: sel.x, top: sel.y - 40 }}>
            <button className="btn sm primary" onMouseDown={(e) => e.preventDefault()} onClick={() => { setCtx({ sectionId: sel.sectionId, selection: sel.text }); setSel(null); window.getSelection()?.removeAllRanges(); }}>Ask AI about selection</button>
          </div>
        )}
      </section>

      <div className="splitter" role="separator" aria-orientation="vertical" aria-label="Resize AI Studio panel" aria-valuenow={rightW} tabIndex={0} onPointerDown={drag(1)} onKeyDown={splitKey(1)} />
      <aside className="pane right" style={{ width: rightW, flexShrink: 0 }} aria-label="AI Architect conversation">
        <Chat view={view} rec={rec} job={busyJob} sending={sending} ctx={ctx} setCtx={setCtx} send={send} retry={retry} disabled={historical || !aiOk} health={health} onRef={onRef} onCompare={(a, b) => setModal({ kind: 'compare', a, b })} />
      </aside>

      {modal?.kind === 'compare' && <CompareModal projectId={p.id} versions={view.versions.map((v) => v.version)} a={modal.a} b={modal.b} onClose={() => setModal(null)} />}
      {modal?.kind === 'approve' && (
        <Modal title={`Approve design v${rec.version}?`} onClose={() => setModal(null)} footer={<><span className="spacer" /><button className="btn" onClick={() => setModal(null)}>Cancel</button><button className="btn primary" onClick={() => { setModal(null); action(() => local.approve(p.id, rec.version), `v${rec.version} approved`); }}>Approve v{rec.version}</button></>}>
          <p>Approval creates an immutable snapshot of <b>v{rec.version}</b> ({rec.summary}). You can keep editing afterwards; later changes become new draft versions and never alter the approved snapshot.</p>
          <p className="muted small">{HOSTED ? 'Approval records your decision. Nothing is created in Jira until you publish an approved engineering plan.' : 'Approval only records the decision locally. It does not create Jira issues, publish anything or contact any external service.'}</p>
          {state.validation.warnings.length > 0 && <div className="callout warning"><span>⚠️</span><div>This version has {state.validation.warnings.length} validation warning(s). Review them before approving.</div></div>}
        </Modal>
      )}
    </div>
  );
}

// ───────────────────────── Chat ─────────────────────────

function Chat({ view, rec, job, sending, ctx, setCtx, send, retry, disabled, health, onRef, onCompare }: { view: ProjectView; rec: VersionRecord; job: JobView | null; sending: string | null; ctx: Ctx; setCtx: (c: Ctx) => void; send: (t: string, c?: Ctx, apply?: string) => void; retry: (messageId: string) => void; disabled: boolean; health: Health | null; onRef: (id: string) => void; onCompare: (a: number, b: number) => void }) {
  const [text, setText] = useState('');
  const [menu, setMenu] = useState(false);
  const menuRef = useRef<HTMLDivElement>(null);
  const toggleRef = useRef<HTMLButtonElement>(null);
  const scroll = useRef<HTMLDivElement>(null);
  const ta = useRef<HTMLTextAreaElement>(null);
  const msgs = view.messages;
  const recs = view.project.meta.recommendations;
  const lastAssistant = [...msgs].reverse().find((m) => m.role === 'assistant');
  // Offer the approval shortcut only for a current proposal made in the latest reply.
  const pendingRec = recs.find((r) => r.status === 'pending' && r.version === view.project.currentVersion && (lastAssistant?.meta?.recommendationIds ?? []).includes(r.id));
  const s = rec.state;
  const idle = !job && !sending && !disabled;
  // The latest user message may be retried when its latest reply is a retryable failure.
  const lastUser = [...msgs].reverse().find((m) => m.role === 'user');
  const lastReply = lastUser ? msgs.slice(msgs.indexOf(lastUser) + 1).filter((m) => m.role === 'assistant').at(-1) : undefined;
  const retryId = lastUser && lastReply?.kind === 'error' && lastReply.meta?.retryable !== false && lastUser.version === view.project.currentVersion ? lastUser.id : null;
  // Failed attempts that a later reply to the same message supersedes are shown dimmed.
  const superseded = useMemo(() => new Set(msgs.filter((m) => m.kind === 'error' && m.replyTo && msgs.some((x) => x !== m && x.replyTo === m.replyTo && msgs.indexOf(x) > msgs.indexOf(m))).map((m) => m.id)), [msgs]);

  useEffect(() => { scroll.current?.scrollTo({ top: scroll.current.scrollHeight, behavior: 'smooth' }); }, [msgs.length, job?.stage, sending]);
  useEffect(() => { if (ctx.sectionId || ctx.selection) ta.current?.focus(); }, [ctx]);

  const suggestions = useMemo(() => {
    const out = [`Why ${s.architecture.platform.provider}? What would the alternatives change?`, 'What are the biggest risks in this design?'];
    const assumed = s.assumptions.find((a) => a.basis === 'assumption');
    if (assumed) out.push(`What if ${assumed.label.toLowerCase()} were 10× higher?`);
    out.push('Would Kubernetes be a better option here?');
    if (pendingRec) out.unshift('Yes, implement that.');
    return out.slice(0, 5);
  }, [s, pendingRec]);

  // Example prompts live in a pop-up menu above the composer; it closes on outside click, Escape or a choice.
  useEffect(() => {
    if (!menu) return;
    const first = menuRef.current?.querySelector<HTMLButtonElement>('[role="menuitem"]');
    first?.focus();
    const onDown = (e: PointerEvent) => {
      if (!menuRef.current?.contains(e.target as Node) && !toggleRef.current?.contains(e.target as Node)) setMenu(false);
    };
    window.addEventListener('pointerdown', onDown);
    return () => window.removeEventListener('pointerdown', onDown);
  }, [menu]);
  useEffect(() => { if (!idle) setMenu(false); }, [idle]);
  const menuKeys = (e: React.KeyboardEvent) => {
    const items = Array.from(menuRef.current?.querySelectorAll<HTMLButtonElement>('[role="menuitem"]') ?? []);
    const i = items.indexOf(document.activeElement as HTMLButtonElement);
    if (e.key === 'Escape') { e.preventDefault(); setMenu(false); toggleRef.current?.focus(); }
    else if (e.key === 'ArrowDown') { e.preventDefault(); items[(i + 1) % items.length]?.focus(); }
    else if (e.key === 'ArrowUp') { e.preventDefault(); items[(i - 1 + items.length) % items.length]?.focus(); }
  };

  const sectionTitle = ctx.sectionId ? s.sections.find((x) => x.id === ctx.sectionId)?.title : undefined;
  const submit = () => { if (text.trim()) { send(text); setText(''); } };

  return (
    <>
      <div className="pane-head">
        <span className="ai-mark" aria-hidden><IconSpark size={15} /></span>
        <h2 className="grow pane-title">AI Architect</h2>
        <span className="faint tiny" title={health?.ai.message}>{health?.ai.available ? health.ai.model : 'unavailable'}</span>
      </div>
      <div className="chat-scroll" ref={scroll}>
        {msgs.map((m) => <Message key={m.id} m={m} recs={recs} currentVersion={view.project.currentVersion} superseded={superseded.has(m.id)} canAct={idle} onApply={(r) => send(`Apply the recommendation: ${r.summary}`, {}, r.id)} onRetry={retryId && m === lastReply ? () => retry(retryId) : undefined} onRef={onRef} onCompare={onCompare} />)}
        {sending && !job && <div className="msg user">{sending}</div>}
        {(job || sending) && (
          <div className="thinking" aria-live="polite">
            <div className="row"><Spinner /> <b>{job?.stages.length === 1 ? job.stages[0].detail ?? `${job.stages[0].label}…` : job?.stages.find((x) => x.status === 'running')?.label ?? 'Sending…'}</b></div>
            {(job?.stages.length ?? 0) > 1 && job?.stages.filter((x) => x.status !== 'pending').map((x) => (
              <div key={x.id} className="trow small"><span className="tico">{x.status === 'done' ? '✓' : x.status === 'running' ? '…' : x.status === 'failed' ? '✕' : '–'}</span><span className="grow">{x.label}{x.detail ? <span className="faint"> — {x.detail}</span> : null}</span></div>
            ))}
            {job?.waiting && <div className="small" style={{ color: 'var(--warn)' }}>⏳ Waiting {job.waiting.seconds}s for {WAIT_REASON[job.waiting.reason ?? ''] ?? 'the provider rate limit'}.</div>}
            {job && <div className="row tiny faint"><span className="grow">{job.usage.requests ? `${job.usage.requests} request(s) · ${(job.usage.tokens / 1000).toFixed(1)}K tokens` : ''}</span><button className="btn sm ghost" onClick={() => local.cancel(job.id)}>Cancel</button></div>}
          </div>
        )}
      </div>
      <div className="composer">
        {menu && idle && (
          <div className="suggest-menu" role="menu" aria-label="Example prompts" ref={menuRef} onKeyDown={menuKeys}>
            <div className="suggest-menu-head">Example prompts</div>
            {suggestions.map((q) => <button key={q} role="menuitem" className="suggest-item" onClick={() => { setMenu(false); send(q); }}>{q}</button>)}
          </div>
        )}
        {(ctx.sectionId || ctx.selection) && (
          <div className="row small" style={{ marginBottom: 6, background: 'var(--accent-soft)', borderRadius: 6, padding: '4px 8px' }}>
            <span className="grow ellipsis">About {sectionTitle ? <b>{sectionTitle}</b> : 'the document'}{ctx.selection ? <>: “{ctx.selection.slice(0, 80)}{ctx.selection.length > 80 ? '…' : ''}”</> : null}</span>
            <button className="btn ghost sm icon-btn" style={{ width: 20, height: 20 }} onClick={() => setCtx({})} aria-label="Clear context">✕</button>
          </div>
        )}
        <div className="row" style={{ alignItems: 'flex-end' }}>
          <div className="composer-tools">
            <button ref={toggleRef} type="button" className={`btn ghost sm icon-btn composer-tool ${menu ? 'on' : ''}`} disabled={!idle} aria-haspopup="menu" aria-expanded={menu} aria-label="Show example prompts" data-tip="Example prompts" onClick={() => setMenu((v) => !v)}><IconChevronUp size={16} /></button>
            <button type="button" className="btn ghost sm icon-btn composer-tool composer-info" aria-label="How changes work" data-tip="Questions and what-ifs never change the design. Ask me to change something, or approve a recommendation, and it is saved as a new version; earlier versions stay in history." data-tip-wrap=""><IconInfo size={16} /></button>
          </div>
          <textarea ref={ta} className="textarea" rows={2} placeholder={disabled ? (health?.ai.available ? 'Return to the current version to chat' : 'AI unavailable — the design is read-only') : 'Ask why, explore a what-if, or request a change…'} value={text} disabled={disabled || !!job || !!sending} onChange={(e) => setText(e.target.value)} onKeyDown={(e) => { if (e.key === 'Enter' && !e.shiftKey) { e.preventDefault(); submit(); } }} />
          <button className="btn primary" disabled={disabled || !!job || !!sending || !text.trim()} onClick={submit}>Send</button>
        </div>
      </div>
    </>
  );
}

function Message({ m, recs, currentVersion, superseded, canAct, onApply, onRetry, onRef, onCompare }: { m: ChatTurn; recs: Recommendation[]; currentVersion: number; superseded: boolean; canAct: boolean; onApply: (r: Recommendation) => void; onRetry?: () => void; onRef: (id: string) => void; onCompare: (a: number, b: number) => void }) {
  if (m.role === 'user') {
    return (
      <div className="msg user">
        {m.context?.selection && <div className="msg-ctx">On: “{m.context.selection.slice(0, 120)}”</div>}
        {m.text}
      </div>
    );
  }
  const ids = m.meta?.recommendationIds ?? (m.meta?.recommendationId ? [m.meta.recommendationId] : []);
  const proposals = ids.map((id) => recs.find((r) => r.id === id)).filter((r): r is Recommendation => !!r);
  if (superseded) {
    return <div className="msg assistant error superseded small faint" title={m.text}>An earlier attempt failed and was retried. Nothing was changed.</div>;
  }
  const readOnly = m.kind === 'answer' || m.kind === 'clarify';
  return (
    <div className={`msg assistant ${m.kind ?? ''}`}>
      <div className="msg-meta">
        <b>AI Architect</b>
        {m.kind === 'change' && <span className="chip ok">v{m.createdVersion} created</span>}
        {m.kind === 'conflict' && <span className="chip bad">not applied</span>}
        {m.kind === 'error' && <span className="chip bad">not completed</span>}
        {readOnly && <span className="msg-status" title="This reply did not change the design">{m.kind === 'clarify' ? 'Question' : 'Answer'} · Design v{m.version} · No changes made</span>}
        <span className="spacer" />
        <span title={[m.meta?.model, m.meta?.tools?.length ? `tools: ${m.meta.tools.join(', ')}` : ''].filter(Boolean).join('\n')}>{m.meta?.requests ? `${m.meta.requests} req · ${((m.meta.tokens ?? 0) / 1000).toFixed(1)}K tok · ` : ''}{ago(m.at)}</span>
      </div>
      <div className="msg-body"><Markdown text={m.text} onRef={onRef} /></div>
      {proposals.length > 0 && (
        <div className="proposal" aria-label="Proposed recommendation">
          <div className="proposal-head">{proposals[0].origin === 'user' ? 'Awaiting your confirmation' : proposals.length > 1 ? 'Proposed options' : 'Proposed recommendation'} <span className="faint">· not applied</span></div>
          {proposals.map((r, i) => {
            const live = r.status === 'pending' && r.version === currentVersion;
            const label = r.origin === 'user' ? 'Yes, update the design' : proposals.length > 1 ? `Apply option ${r.option ?? i + 1}` : 'Apply recommendation';
            return (
              <div key={r.id} className="proposal-row">
                <span className="grow">{proposals.length > 1 && <b>{r.option ?? i + 1}. </b>}{r.summary}</span>
                {live ? (
                  <button className="btn sm" disabled={!canAct} onClick={(e) => { (e.currentTarget as HTMLButtonElement).disabled = true; onApply(r); }} data-tip={`Same as replying “Yes, implement that” — creates v${currentVersion + 1}`}>{label}</button>
                ) : (
                  <span className="chip outline">{r.status === 'applied' ? 'applied' : r.status === 'executing' ? 'applying…' : r.status === 'declined' ? 'declined' : r.status === 'pending' || r.status === 'stale' ? `made for v${r.version}` : 'superseded'}</span>
                )}
              </div>
            );
          })}
        </div>
      )}
      {m.kind === 'change' && m.createdVersion && (
        <div className="msg-actions"><button className="btn sm" onClick={() => onCompare(m.createdVersion! - 1, m.createdVersion!)}>Compare v{m.createdVersion - 1} → v{m.createdVersion}</button></div>
      )}
      {m.kind === 'error' && onRetry && (
        <div className="msg-actions"><button className="btn sm" disabled={!canAct} onClick={(e) => { (e.currentTarget as HTMLButtonElement).disabled = true; onRetry(); }}>Retry</button></div>
      )}
    </div>
  );
}

// ───────────────────────── Compare ─────────────────────────

function CompareModal({ projectId, versions, a: a0, b: b0, onClose }: { projectId: string; versions: number[]; a: number; b: number; onClose: () => void }) {
  const [a, setA] = useState(a0);
  const [b, setB] = useState(b0);
  const [d, setD] = useState<CompareView | null>(null);
  const [err, setErr] = useState<string | null>(null);
  useEffect(() => {
    setD(null);
    setErr(null);
    if (a === b) return;
    local.compare(projectId, a, b).then(setD).catch((e) => setErr(e.message));
  }, [projectId, a, b]);
  const sel = (v: number, set: (n: number) => void) => <select className="select" style={{ width: 'auto', height: 30 }} value={v} onChange={(e) => set(Number(e.target.value))}>{versions.map((x) => <option key={x} value={x}>v{x}</option>)}</select>;
  return (
    <Modal wide title={<span className="row">Compare {sel(a, setA)} → {sel(b, setB)}</span>} onClose={onClose}>
      {a === b && <div className="muted">Pick two different versions.</div>}
      {err && <div className="callout warning"><span>⚠️</span><div>{err}</div></div>}
      {a !== b && !d && !err && <div className="row"><Spinner /> Comparing…</div>}
      {d && (
        <div className="col" style={{ gap: 14 }}>
          <div className="small"><b>v{d.a}:</b> {d.summaryA}<br /><b>v{d.b}:</b> {d.summaryB}</div>
          {d.platform.from !== d.platform.to && <div><b>Platform:</b> {d.platform.from} → {d.platform.to}</div>}
          {d.style.from !== d.style.to && <div><b>Style:</b> {d.style.from} → {d.style.to}</div>}
          <DiffTable title="Organizational constraints" rows={d.constraintsChanged.map((c) => [c.category, c.from ?? '—', c.to ?? 'removed'])} />
          <DiffTable title="Assumptions" rows={d.assumptionsChanged.map((x) => [x.key, String(x.from ?? '—'), String(x.to)])} />
          <DiffTable title="Components" rows={d.componentsChanged.map((c) => [`${c.name} (${c.action})`, c.from ?? '—', c.to ?? '—'])} />
          <DiffTable title="Decisions" rows={d.decisionsChanged.map((x) => [`${x.id} ${x.title}`, x.from ?? '—', x.to ?? '—'])} />
          <div><b>Sections changed ({d.sectionsChanged.length})</b><div className="small muted">{d.sectionsChanged.map((s) => s.title).join(' · ') || 'None'}</div></div>
          {!d.componentsChanged.length && !d.decisionsChanged.length && !d.sectionsChanged.length && !d.assumptionsChanged.length && !d.constraintsChanged.length && <div className="muted">These versions have identical content.</div>}
        </div>
      )}
    </Modal>
  );
}

function DiffTable({ title, rows }: { title: string; rows: string[][] }) {
  if (!rows.length) return null;
  return (
    <div>
      <b>{title} ({rows.length})</b>
      <table className="tbl"><thead><tr><th>Item</th><th>Before</th><th>After</th></tr></thead><tbody>{rows.map((r, i) => <tr key={i}><td>{r[0]}</td><td className="diff-del">{r[1]}</td><td className="diff-add">{r[2]}</td></tr>)}</tbody></table>
    </div>
  );
}
