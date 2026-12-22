import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import type { PlanDoc, PlanRecord, WorkItem } from '@agent/plan/types';
import { IconArrowLeft, IconCollapseAll, IconDownload, IconExpandAll, IconSearch, IconType } from '../../icons';
import { ago, Modal, Spinner, useLocal, useToast } from '../../ui';
import { local, WAIT_REASON, type Health, type JobView, type PlanView } from '../client';
import { BacklogTree, indexDoc } from './BacklogTree';
import { PlanChat } from './PlanChat';
import { RawJson } from './RawJson';
import { WorkItemIcon } from './WorkItemIcon';
import { HOSTED, JOB_POLL_MS, openJira } from '../transport';

/**
 * Engineering Planning stage of the AI Studio: same three-panel workspace as the Design Studio (Contents · Engineering
 * Backlog · AI Architect). The Visual tree and the Raw JSON view render the same persisted plan document; switching is
 * local and instant (no AI call) and preserves selection, scroll, expansion, search and font size.
 */

const FONT_SIZES = [{ px: 14, label: 'Small' }, { px: 16, label: 'Medium' }, { px: 18, label: 'Large' }, { px: 20, label: 'Extra large' }];
const STATUS: Record<PlanView['status'], { label: string; tone: string }> = {
  'not-started': { label: 'Not started', tone: 'outline' },
  generating: { label: 'Generating', tone: 'info' },
  incomplete: { label: 'Incomplete', tone: 'warn' },
  draft: { label: 'Draft', tone: 'warn' },
  approved: { label: 'Approved', tone: 'ok' },
  'ready-for-jira-publishing': { label: 'Ready for Jira Publishing', tone: 'ok' },
};

const NEEDS_REVIEW = { label: 'Needs review', tone: 'warn' };

const defaultExpanded = (doc: PlanDoc) => new Set([doc.initiative.ref, ...doc.initiative.children.map((e) => e.ref)]);

export function PlanStudio({ projectId, health, onDesign, onPlanInfo, onPublish }: { projectId: string; health: Health | null; onDesign: () => void; onPlanInfo: (pv: PlanView) => void; onPublish?: () => void }) {
  const [pv, setPv] = useState<PlanView | null>(null);
  const [hist, setHist] = useState<PlanRecord | null>(null);
  const [job, setJob] = useState<JobView | null>(null);
  const [sending, setSending] = useState<string | null>(null);
  const [mode, setMode] = useLocal<'visual' | 'raw'>('tf-plan-mode', 'visual');
  const [fontSize, setFontSize] = useLocal<number>('tf-plan-font', 16);
  const [fontMenu, setFontMenu] = useState(false);
  const [query, setQuery] = useState('');
  const [expanded, setExpanded] = useState<Set<string>>(new Set());
  const [selected, setSelected] = useState<string | null>(null);
  const [scrollReq, setScrollReq] = useState<{ ref: string; n: number } | null>(null);
  const [text, setText] = useState('');
  const [modal, setModal] = useState<'approve' | null>(null);
  const [showGaps, setShowGaps] = useState(false);
  const [ackGaps, setAckGaps] = useState(false);
  const ta = useRef<HTMLTextAreaElement>(null);
  const fontRef = useRef<HTMLDivElement>(null);
  const toast = useToast();

  const reload = useCallback(async () => {
    const v = await local.plan(projectId);
    setPv(v);
    onPlanInfo(v);
    return v;
  }, [projectId, onPlanInfo]);
  useEffect(() => { reload().catch((e) => toast((e as Error).message, 'error')); }, [reload, toast]);

  const doc = hist?.doc ?? pv?.plan ?? null;
  // Jira keys of already published items, shown next to the original references (hosted app only).
  const [jira, setJira] = useState<{ version: number; byRef: Map<string, { key: string; url: string }> } | null>(null);
  const shownVersion = doc?.planVersion;
  useEffect(() => {
    if (!HOSTED || !shownVersion) return;
    let alive = true;
    setJira(null);
    local.publications(projectId).then(async ({ publications }) => {
      const last = publications.filter((x) => x.planVersion === shownVersion && x.created).at(-1);
      if (!last) return;
      const p = await local.publication(projectId, last.id);
      if (alive) setJira({ version: shownVersion, byRef: new Map(p.items.filter((i) => i.key).map((i) => [i.ref, { key: i.key!, url: `${p.site}/browse/${i.key}` }])) });
    }).catch(() => undefined);
    return () => { alive = false; };
  }, [projectId, shownVersion]);
  const latest = pv?.plan ?? null;
  const historical = !!hist && hist.version !== latest?.planVersion;
  const idx = useMemo(() => (doc ? indexDoc(doc) : null), [doc]);
  const busyJob = job && (job.status === 'running' || job.status === 'queued') ? job : null;
  const aiOk = !!health?.ai.available;

  // Expansion defaults once per plan; kept across versions so the view does not jump after a change.
  const initFor = useRef<string | null>(null);
  useEffect(() => {
    if (doc && initFor.current !== doc.planId) { initFor.current = doc.planId; setExpanded(defaultExpanded(doc)); }
  }, [doc]);

  // ── job polling (generation and chat) ──
  const jobId = pv?.job?.id;
  useEffect(() => {
    if (!jobId) return;
    let alive = true;
    const tick = async () => {
      try {
        const j = await local.job(jobId);
        if (!alive) return;
        setJob(j);
        if (j.status !== 'running' && j.status !== 'queued') {
          const v = await reload();
          setSending(null);
          if (j.kind === 'plan' && j.status === 'succeeded' && v.plan) { setMode('visual'); setHist(null); setExpanded(defaultExpanded(v.plan)); toast(v.coverage?.needsReview ? `Engineering plan v${v.plan.planVersion} saved; it needs review` : `Engineering plan v${v.plan.planVersion} ready`); }
        }
      } catch { /* retry */ }
    };
    tick();
    const t = setInterval(tick, JOB_POLL_MS);
    return () => { alive = false; clearInterval(t); };
  }, [jobId, reload]); // eslint-disable-line react-hooks/exhaustive-deps

  /** Select an item, expand its ancestors and scroll it into view in whichever view is showing. */
  const reveal = useCallback((ref: string) => {
    if (!idx) return;
    const r = ref.replace(/^@/, '').toUpperCase();
    if (!idx.byRef.has(r)) return toast(`${r} is not in plan v${doc?.planVersion}${doc?.history.retired.some((x) => x.ref === r) ? ' (it was removed or merged)' : ''}.`, 'error');
    setExpanded((e) => new Set([...e, ...idx.ancestors(r)]));
    setSelected(r);
    setScrollReq({ ref: r, n: Date.now() });
  }, [idx, doc, toast]);

  // After a change: highlight added (green) and modified (amber) items, expand to them and navigate to the first.
  const info = pv?.info;
  const changes = !historical && info?.changes ? info.changes : null;
  const added = useMemo(() => new Set(changes?.added ?? []), [changes]);
  const modified = useMemo(() => new Set(changes?.modified ?? []), [changes]);
  const seenVersion = useRef<number | null>(null);
  useEffect(() => {
    if (!latest || !idx) return;
    if (seenVersion.current !== null && latest.planVersion > seenVersion.current && changes) {
      const refs = [...changes.added, ...changes.modified].filter((r) => idx.byRef.has(r));
      setExpanded((e) => new Set([...e, ...refs.flatMap((r) => idx.ancestors(r))]));
      if (refs[0]) { setSelected(refs[0]); setScrollReq({ ref: refs[0], n: Date.now() }); }
    }
    seenVersion.current = latest.planVersion;
  }, [latest?.planVersion]); // eslint-disable-line react-hooks/exhaustive-deps

  // Clicking an ID inserts "@REF" at the cursor, keeping any text already typed; nothing is sent.
  const insertRef = (ref: string) => {
    const el = ta.current;
    const token = `@${ref}`;
    const pos = el && document.activeElement === el ? el.selectionStart : text.length;
    const before = text.slice(0, pos);
    const after = text.slice(pos);
    const pre = before && !/\s$/.test(before) ? ' ' : '';
    const post = after.startsWith(' ') ? '' : ' ';
    const next = `${before}${pre}${token}${post}${after}`;
    setText(next);
    requestAnimationFrame(() => { if (!el) return; el.focus(); const c = before.length + pre.length + token.length + post.length; el.setSelectionRange(c, c); });
  };

  const send = async (t0: string) => {
    const t = t0.trim();
    if (!t || busyJob || sending || !latest) return;
    if (historical) return toast(`You are viewing plan v${hist!.version}. Return to the latest version (v${latest.planVersion}) to continue.`, 'error');
    setSending(t);
    setText('');
    try {
      await local.planChat(projectId, t, latest.planVersion, crypto.randomUUID());
      const v = await reload();
      if (!v.job) setSending(null);
    } catch (e) {
      setSending(null);
      setText(t);
      toast((e as Error).message, 'error');
      if ((e as { code?: string }).code === 'stale') await reload();
    }
  };
  const retry = async (messageId: string) => {
    if (busyJob || sending) return;
    setSending('…');
    try { await local.planRetry(projectId, messageId); const v = await reload(); if (!v.job) setSending(null); } catch (e) { setSending(null); toast((e as Error).message, 'error'); await reload(); }
  };
  const run = async (fn: () => Promise<unknown>, ok?: string) => {
    try { await fn(); setHist(null); await reload(); if (ok) toast(ok); } catch (e) { toast((e as Error).message, 'error'); }
  };
  const viewVersion = async (v: number) => {
    if (v === latest?.planVersion) return setHist(null);
    try { setHist(await local.planVersion(projectId, v)); } catch (e) { toast((e as Error).message, 'error'); }
  };
  const download = async () => {
    if (!doc) return;
    try { toast(`Downloaded ${await local.planDownload(projectId, doc.planVersion)}`); } catch (e) { toast((e as Error).message, 'error'); }
  };
  const copy = async (t: string) => {
    try { await navigator.clipboard.writeText(t); toast('Engineering plan JSON copied'); } catch { toast('Copy failed: the browser blocked clipboard access.', 'error'); }
  };

  useEffect(() => {
    if (!fontMenu) return;
    const on = (e: PointerEvent) => { if (!fontRef.current?.contains(e.target as Node)) setFontMenu(false); };
    window.addEventListener('pointerdown', on);
    return () => window.removeEventListener('pointerdown', on);
  }, [fontMenu]);

  const panes = usePanes();
  if (!pv) return <div className="empty"><Spinner /> Loading engineering plan…</div>;
  // Absent on servers that predate coverage checking.
  const gaps = !historical && pv.coverage?.needsReview ? pv.coverage.open : [];
  const mustAck = !!pv.coverage?.checked && gaps.length > 0;
  const st = historical ? STATUS[hist!.doc.status] : pv.status === 'draft' && mustAck ? NEEDS_REVIEW : STATUS[pv.status];
  const toggle = (ref: string, open?: boolean) => setExpanded((e) => { const n = new Set(e); (open ?? !n.has(ref)) ? n.add(ref) : n.delete(ref); return n; });
  const allParents = () => { const out: string[] = []; const w = (i: WorkItem) => { if (i.children.length) { out.push(i.ref); i.children.forEach(w); } }; if (doc) w(doc.initiative); return out; };
  const s = doc?.summary;
  const summaryLine = s && doc ? [
    `${s.counts.epic} Epic${s.counts.epic === 1 ? '' : 's'}`,
    `${s.counts.story} Stor${s.counts.story === 1 ? 'y' : 'ies'}`,
    `${s.counts.task} Task${s.counts.task === 1 ? '' : 's'}`,
    ...(s.counts.bug ? [`${s.counts.bug} Bug${s.counts.bug === 1 ? '' : 's'}`] : []),
    `${s.counts.subtask} Subtask${s.counts.subtask === 1 ? '' : 's'}`,
    `${s.storyPoints} SP`,
    `${doc.schedule.delivery.sprintsExpected} Estimated Sprint${doc.schedule.delivery.sprintsExpected === 1 ? '' : 's'}`,
  ].join(' · ') : '';

  return (
    <div className="studio plan-studio" ref={panes.ref}>
      <aside className="pane left" style={{ width: panes.leftW, flexShrink: 0 }} aria-label="Backlog contents">
        <div className="pane-head contents-head"><h2>Contents</h2>{doc && <span className="faint small">{s!.counts.epic} epics</span>}</div>
        <nav className="pane-scroll contents plan-contents" aria-label="Epics">
          {!doc && <div className="faint small" style={{ padding: '12px 16px' }}>The backlog appears here once the engineering plan is generated.</div>}
          {doc && (
            <ul>
              <li><a href="#" className={`toc-item ${!selected ? 'active' : ''}`} onClick={(e) => { e.preventDefault(); setSelected(null); setQuery(''); setScrollReq({ ref: doc.initiative.ref, n: Date.now() }); }}><span className="grow toc-title">All work items</span><span className="toc-count">{Object.values(s!.counts).reduce((a, b) => a + b, 0)}</span></a></li>
              <li><a href="#" className={`toc-item ${selected === doc.initiative.ref ? 'active' : ''}`} onClick={(e) => { e.preventDefault(); reveal(doc.initiative.ref); }}><WorkItemIcon type="initiative" size={14} /><span className="grow toc-title">{doc.initiative.title}</span></a></li>
              <li className="toc-group-label">Epics</li>
              {doc.initiative.children.map((ep) => {
                const inEpic = selected && (selected === ep.ref || idx?.ancestors(selected).includes(ep.ref));
                return (
                  <li key={ep.uuid}>
                    <a href="#" className={`toc-item ${inEpic ? 'active' : ''} ${added.has(ep.ref) ? 'added' : modified.has(ep.ref) ? 'modified' : ''}`} aria-current={inEpic ? 'location' : undefined} onClick={(e) => { e.preventDefault(); setExpanded((x) => new Set([...x, ep.ref])); reveal(ep.ref); }}>
                      <WorkItemIcon type="epic" size={14} />
                      <span className="grow toc-title"><span className="toc-ref">{ep.ref}</span> {ep.title}</span>
                      <span className="toc-count" title={`${ep.children.length} child items · ${ep.rollup.storyPoints} SP`}>{ep.children.length}</span>
                    </a>
                  </li>
                );
              })}
            </ul>
          )}
        </nav>
      </aside>
      <div className="splitter" role="separator" aria-orientation="vertical" aria-label="Resize contents panel" tabIndex={0} {...panes.split(0)} />

      <section className="pane center" style={{ ['--plan-fs' as string]: `${fontSize}px` }}>
        <div className="doc-toolbar plan-toolbar">
          <h2 className="pane-title">Engineering Backlog</h2>
          <span className="spacer" />
          {doc && (
            <>
              <label className="plan-search">
                <IconSearch size={15} />
                <input className="input" type="search" placeholder="Search ID or title" value={query} onChange={(e) => setQuery(e.target.value)} aria-label="Search work items by ID or title" />
              </label>
              <button className="btn ghost sm icon-btn" onClick={() => setExpanded(new Set(allParents()))} aria-label="Expand all" data-tip="Expand all" data-tip-pos="below"><IconExpandAll size={16} /></button>
              <button className="btn ghost sm icon-btn" onClick={() => setExpanded(new Set([doc.initiative.ref]))} aria-label="Collapse all" data-tip="Collapse all" data-tip-pos="below"><IconCollapseAll size={16} /></button>
              <div className="font-menu" ref={fontRef}>
                <button className={`btn ghost sm icon-btn ${fontMenu ? 'on' : ''}`} aria-haspopup="menu" aria-expanded={fontMenu} aria-label={`Text size: ${FONT_SIZES.find((f) => f.px === fontSize)?.label ?? 'Medium'}`} data-tip="Text size" data-tip-pos="below" onClick={() => setFontMenu((v) => !v)}><IconType size={17} /></button>
                {fontMenu && (
                  <div className="font-pop" role="menu" aria-label="Text size">
                    {FONT_SIZES.map((f) => <button key={f.px} role="menuitemradio" aria-checked={f.px === fontSize} className={`suggest-item ${f.px === fontSize ? 'on' : ''}`} onClick={() => { setFontSize(f.px); setFontMenu(false); }}><span style={{ fontSize: f.px }}>{f.label}</span><span className="faint tiny">{f.px}px</span></button>)}
                  </div>
                )}
              </div>
              <div className="seg" role="radiogroup" aria-label="Backlog view">
                <button role="radio" aria-checked={mode === 'visual'} className={mode === 'visual' ? 'on' : ''} onClick={() => setMode('visual')}>Visual</button>
                <button role="radio" aria-checked={mode === 'raw'} className={mode === 'raw' ? 'on' : ''} onClick={() => setMode('raw')}>Raw</button>
              </div>
              <button className="btn ghost sm icon-btn" onClick={download} aria-label={`Download plan v${doc.planVersion} as JSON`} data-tip={`Download plan v${doc.planVersion} (.json)`} data-tip-pos="below-end"><IconDownload size={16} /></button>
            </>
          )}
        </div>
        {doc && (
          <div className="plan-summary">
            <span className="grow plan-summary-text">{summaryLine}</span>
            <span className="faint small" title={`Planning source: approved design v${doc.source.designVersion}${pv.design.draftNewer ? `; the newer draft v${pv.design.currentVersion} is not used` : ''}`}>Design v{doc.source.designVersion} approved{pv.design.draftNewer ? ` · v${pv.design.currentVersion} draft → v${doc.source.designVersion} used` : ''}</span>
            <select className="select plan-version" value={doc.planVersion} onChange={(e) => viewVersion(Number(e.target.value))} aria-label="Engineering plan version">
              {[...pv.versions].reverse().map((v) => <option key={v.version} value={v.version}>Plan v{v.version}{v.version === latest?.planVersion ? ' (latest)' : ''}{pv.approvals.some((a) => a.version === v.version) ? ' · approved' : ''} — {v.summary.slice(0, 40)}</option>)}
            </select>
            <span className={`chip ${st.tone}`}>{st.label}</span>
            {!historical && pv.status === 'draft' && <button className="btn sm primary" disabled={!!busyJob || !!sending || doc.validation.errors.length > 0} onClick={() => { setAckGaps(false); setModal('approve'); }}>Approve Engineering Plan</button>}
            {!historical && onPublish && pv.status !== 'draft' && pv.approvals.some((a) => a.version === doc.planVersion) && <button className="btn sm primary" disabled={!!busyJob || !!sending} onClick={onPublish}>{jira ? 'View in Jira' : 'Publish to Jira'}</button>}
          </div>
        )}
        {historical && (
          <div className="change-banner" style={{ background: 'var(--info-soft)' }}>
            <span>Viewing <b>plan v{hist!.version}</b> (history, read-only). The latest version is v{latest?.planVersion}.</span>
            <span className="spacer" />
            <button className="btn sm" onClick={() => setHist(null)}>Return to latest</button>
          </div>
        )}
        {!historical && pv.newerApprovedDesign && (
          <div className="change-banner">
            <span>Design <b>v{pv.newerApprovedDesign}</b> was approved after this plan was generated from v{doc?.source.designVersion}. The plan does not change automatically.</span>
            <span className="spacer" />
            <button className="btn sm" disabled={!aiOk || !!busyJob} onClick={() => run(() => local.planGenerate(projectId, true), 'Regenerating the engineering plan…')}>Regenerate from v{pv.newerApprovedDesign}</button>
          </div>
        )}
        {gaps.length > 0 && busyJob?.kind !== 'plan' && (
          <div className="change-banner">
            <span>⚠️ <b>{gaps.length} must-have item{gaps.length === 1 ? '' : 's'}</b> still need{gaps.length === 1 ? 's' : ''} engineering work{pv.coverage!.checked ? '' : ' (rule-based check of a plan made before coverage checking)'}: {gaps.slice(0, 5).map((g) => g.id).join(', ')}{gaps.length > 5 ? '…' : ''}</span>
            <span className="spacer" />
            <button className="btn sm" aria-expanded={showGaps} onClick={() => setShowGaps((v) => !v)}>{showGaps ? 'Hide' : 'Show'}</button>
            <button className="btn sm" disabled={!aiOk || !!busyJob || !!sending} title="Plans only the missing work and saves it as a new plan version" onClick={() => run(() => local.planRepair(projectId))}>Plan missing work</button>
          </div>
        )}
        {gaps.length > 0 && showGaps && busyJob?.kind !== 'plan' && <GapList gaps={gaps} />}
        {!historical && changes && (changes.added.length + changes.modified.length + changes.removed.length > 0) && (
          <div className="change-banner plan-change">
            <span>✎ <b>Plan v{info!.version}</b>: {changes.summary.slice(0, 160)}</span>
            <span className="spacer" />
            {changes.added.length > 0 && <span className="chip ok">{changes.added.length} added</span>}
            {changes.modified.length > 0 && <span className="chip warn">{changes.modified.length} modified</span>}
            {changes.removed.length > 0 && <span className="chip bad" title={changes.removed.join(', ')}>{changes.removed.length} removed</span>}
          </div>
        )}
        {!doc || (busyJob?.kind === 'plan') ? (
          <GeneratePanel pv={pv} job={busyJob?.kind === 'plan' ? busyJob : job?.kind === 'plan' ? job : null} health={health} onDesign={onDesign} start={() => run(() => local.planGenerate(projectId, !!latest))} resume={() => run(() => local.planResume(projectId))} />
        ) : (
          <div className="plan-views">
            <div className="tree-scroll" hidden={mode !== 'visual'}>
              <BacklogTree doc={doc} expanded={expanded} toggle={toggle} setExpandedMany={(refs) => setExpanded((e) => new Set([...e, ...refs]))} selected={selected} onSelect={setSelected} onRefClick={insertRef} query={query} added={added} modified={modified} scrollReq={mode === 'visual' ? scrollReq : null} jira={jira?.version === doc.planVersion ? jira.byRef : undefined} onJira={openJira} />
            </div>
            <div className="raw-wrap" hidden={mode !== 'raw'}>
              <RawJson doc={doc} selected={selected} onSelect={setSelected} query={query} fontSize={fontSize} active={mode === 'raw'} scrollReq={scrollReq} onCopy={copy} />
            </div>
          </div>
        )}
      </section>

      <div className="splitter" role="separator" aria-orientation="vertical" aria-label="Resize AI Architect panel" tabIndex={0} {...panes.split(1)} />
      <aside className="pane right" style={{ width: panes.rightW, flexShrink: 0 }} aria-label="AI Architect conversation">
        <PlanChat pv={pv} job={busyJob} sending={sending} text={text} setText={setText} ta={ta} send={send} retry={retry} disabled={!latest || historical || !aiOk} health={health} onRef={reveal} />
      </aside>

      {modal === 'approve' && latest && (
        <Modal title={`Approve engineering plan v${latest.planVersion}?`} onClose={() => setModal(null)} footer={<><span className="spacer" /><button className="btn" onClick={() => setModal(null)}>Cancel</button><button className="btn primary" disabled={mustAck && !ackGaps} onClick={() => { setModal(null); run(() => local.planApprove(projectId, latest.planVersion, mustAck && ackGaps), `Engineering plan v${latest.planVersion} approved`); }}>Approve plan v{latest.planVersion}</button></>}>
          <p>Approval creates an immutable snapshot of <b>plan v{latest.planVersion}</b> ({summaryLine}). Later changes create a new draft version and never alter the approved snapshot.</p>
          <p className="muted small">Approval only records the decision{HOSTED ? '' : ' locally'}{mustAck ? '. With open gaps the plan is marked Approved, not Ready for Jira Publishing.' : ' and marks the plan Ready for Jira Publishing.'} {HOSTED ? 'Nothing is created in Jira until you publish it in the next step.' : 'It does not create Jira issues or contact any external service.'}</p>
          {mustAck && (
            <>
              <div className="callout warning"><span>⚠️</span><div><b>{gaps.length} must-have item{gaps.length === 1 ? '' : 's'}</b> still without the engineering work the checks look for:<GapList gaps={gaps} /></div></div>
              <label className="row small" style={{ marginTop: 10 }}><input type="checkbox" checked={ackGaps} onChange={(e) => setAckGaps(e.target.checked)} /> Approve with these gaps acknowledged</label>
            </>
          )}
          {!mustAck && latest.validation.warnings.length > 0 && <div className="callout warning"><span>⚠️</span><div>This plan has {latest.validation.warnings.length} planning warning(s), for example: {latest.validation.warnings[0]}</div></div>}
        </Modal>
      )}
    </div>
  );
}

function GapList({ gaps }: { gaps: { id: string; statement: string; gap: string }[] }) {
  return (
    <ul className="small" style={{ margin: 0, padding: '8px 16px 8px 34px', maxHeight: 220, overflow: 'auto' }}>
      {gaps.map((g) => <li key={g.id}><b>{g.id}</b> {g.statement} <span className="muted">{g.gap}</span></li>)}
    </ul>
  );
}

function GeneratePanel({ pv, job, health, onDesign, start, resume }: { pv: PlanView; job: JobView | null; health: Health | null; onDesign: () => void; start: () => void; resume: () => void }) {
  const d = pv.design;
  const j = job ?? (pv.lastJob as JobView | null);
  const active = !!job && (job.status === 'running' || job.status === 'queued');
  const done = j?.stages.filter((s) => s.status === 'done' || s.status === 'skipped').length ?? 0;
  const est = pv.estimate;
  const aiOk = !!health?.ai.available;
  return (
    <div className="plan-gen">
      <div className="card panel-card">
        <div className="faint small" style={{ fontWeight: 600, letterSpacing: '0.05em', textTransform: 'uppercase' }}>Engineering planning</div>
        <h2 style={{ margin: '4px 0 6px' }}>{active ? (job.input?.mode === 'repair' ? 'Planning the missing engineering work…' : 'Generating the engineering plan…') : pv.status === 'incomplete' ? 'Plan generation is incomplete' : 'Generate Engineering Plan'}</h2>
        {d.approvedVersion ? (
          <div className="plan-source">
            <span className="chip ok">Design v{d.approvedVersion} approved</span>
            {d.draftNewer && <span className="chip warn">v{d.currentVersion} draft</span>}
            <span className="small">{d.draftNewer ? <>→ <b>v{d.approvedVersion} used</b>. The newer draft v{d.currentVersion} is not approved and will not be used.</> : <>The approved design v{d.approvedVersion}{d.approvedAt ? ` (approved ${ago(d.approvedAt)})` : ''} is the planning source.</>}</span>
          </div>
        ) : (
          <div className="callout warning"><span>⚠️</span><div>Engineering planning starts from an explicitly approved system design. Approve a design version in the Design Studio first.<div style={{ marginTop: 8 }}><button className="btn sm" onClick={onDesign}><IconArrowLeft size={15} />Back to the Design Studio</button></div></div></div>
        )}
        {!active && d.approvedVersion && (
          <>
            <p className="muted small" style={{ marginTop: 10 }}>The AI Architect decomposes the approved design into an initiative, epics, stories, tasks and subtasks with story points, hour ranges, dependencies and a sprint schedule. Identifiers, arithmetic, scheduling and validation are computed by the application, not the model. {HOSTED ? 'Nothing is published to Jira until you approve the plan and confirm.' : 'Nothing is published to Jira.'}</p>
            {est && <p className="faint small">Expected usage: about {est.requests[0]}–{est.requests[1]} AI requests and {Math.round(est.tokens[0] / 1000)}K–{Math.round(est.tokens[1] / 1000)}K tokens ({est.minutes[0]}–{est.minutes[1]} min on the free tier's per-minute limits). Completed stages are saved, so an interrupted run resumes where it stopped.</p>}
            <div className="row" style={{ marginTop: 10 }}>
              {pv.status === 'incomplete' ? (
                <button className="btn primary" disabled={!aiOk} onClick={resume}>Resume plan generation</button>
              ) : (
                <button className="btn primary" disabled={!aiOk} onClick={start}>Generate Engineering Plan</button>
              )}
              {!aiOk && <span className="faint small">AI is unavailable: {health?.ai.message ?? 'server offline'}</span>}
            </div>
          </>
        )}
        {j && j.kind === 'plan' && (active || pv.status === 'incomplete') && (
          <>
            <div className="progress" style={{ margin: '16px 0 6px' }}><div style={{ width: `${Math.round((100 * done) / Math.max(1, j.stages.length))}%` }} /></div>
            <div className="row small muted">
              <span className="grow">{done} of {j.stages.length} stages{j.usage.requests ? ` · ${j.usage.requests} AI requests · ${(j.usage.tokens / 1000).toFixed(1)}K tokens` : ''}</span>
              {active && <button className="btn sm" onClick={() => local.cancel(j.id)}>Cancel</button>}
            </div>
            {job?.waiting && <div className="callout assumption" style={{ marginTop: 10 }}><span>⏳</span><div><b>Waiting {job.waiting.seconds}s</b> for {WAIT_REASON[job.waiting.reason ?? ''] ?? 'the provider rate limit'}. Nothing is lost while waiting.</div></div>}
            {!active && j.error && <div className="callout warning" style={{ marginTop: 10 }}><span>⚠️</span><div><b>{j.status === 'cancelled' ? 'Cancelled.' : 'Stopped.'}</b> {j.detail ?? j.error.message} The incomplete plan is not shown as a plan.</div></div>}
            <ol className="stage-list">
              {j.stages.map((s) => (
                <li key={s.id} className={`stage ${s.status}`}>
                  <span className="ico">{s.status === 'done' ? '✓' : s.status === 'running' ? <Spinner /> : s.status === 'failed' ? '✕' : s.status === 'skipped' ? '–' : '○'}</span>
                  <span className="grow"><b>{s.label}</b>{s.detail && <span className="faint small"> — {s.detail}</span>}</span>
                </li>
              ))}
            </ol>
          </>
        )}
      </div>
    </div>
  );
}

/** Pane widths shared with the Design Studio (same persisted fractions), with pointer and keyboard resizing. */
function usePanes() {
  const [frac, setFrac] = useLocal<[number, number]>('tf-ai-panes-v2', [0.175, 0.26]);
  const [w, setW] = useState(() => window.innerWidth);
  const ro = useRef<ResizeObserver | null>(null);
  const ref = useCallback((el: HTMLDivElement | null) => {
    ro.current?.disconnect();
    if (!el) return;
    ro.current = new ResizeObserver(() => setW(el.clientWidth));
    ro.current.observe(el);
  }, []);
  const clamp = (v: number, lo: number, hi: number) => Math.round(Math.min(hi, Math.max(lo, v)));
  const leftW = clamp(frac[0] * w, 220, 380);
  const rightW = clamp(frac[1] * w, 340, 580);
  const set = (which: 0 | 1, px: number) => {
    const f = px / Math.max(1, w);
    setFrac(which === 0 ? [Math.min(0.3, Math.max(0.12, f)), frac[1]] : [frac[0], Math.min(0.4, Math.max(0.18, f))]);
  };
  const split = (which: 0 | 1) => ({
    'aria-valuenow': which === 0 ? leftW : rightW,
    onPointerDown: (e: React.PointerEvent) => {
      const x0 = e.clientX;
      const s0 = [leftW, rightW];
      const el = e.currentTarget as HTMLElement;
      el.classList.add('dragging');
      el.setPointerCapture(e.pointerId);
      const move = (ev: PointerEvent) => { const dx = ev.clientX - x0; set(which, which === 0 ? clamp(s0[0] + dx, 220, 380) : clamp(s0[1] - dx, 340, 580)); };
      const up = () => { el.classList.remove('dragging'); window.removeEventListener('pointermove', move); window.removeEventListener('pointerup', up); };
      window.addEventListener('pointermove', move);
      window.addEventListener('pointerup', up);
    },
    onKeyDown: (e: React.KeyboardEvent) => {
      if (e.key !== 'ArrowLeft' && e.key !== 'ArrowRight') return;
      e.preventDefault();
      const d = (e.key === 'ArrowRight' ? 1 : -1) * (which === 0 ? 16 : -16);
      set(which, which === 0 ? clamp(leftW + d, 220, 380) : clamp(rightW + d, 340, 580));
    },
  });
  return { ref, leftW, rightW, split };
}
