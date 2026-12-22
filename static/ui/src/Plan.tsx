import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import type { GapTest, RunView } from '@app/service';
import type { CoverageResult, Discipline, EngineeringPlan, Obligation, PublishState, WorkItem } from '@core/types';
import { DISCIPLINE_LABEL } from '@core/obligations';
import { MODE, call } from './api';
import { TraceGraph } from './TraceGraph';
import { Spinner, download, fmt, useToast } from './ui';

type Tab = 'hierarchy' | 'coverage' | 'trace' | 'deps' | 'gaps';

async function openIssue(key: string) {
  if (MODE !== 'forge') return;
  const { router } = await import('@forge/bridge');
  await router.open(`/browse/${key}`);
}

export function PlanScreen({ run, reload, onOpenStudio }: { run: RunView; reload: () => Promise<RunView>; onOpenStudio: () => void }) {
  const toast = useToast();
  const [tab, setTab] = useState<Tab>('hierarchy');
  const [publish, setPublish] = useState<PublishState | null>(run.publish);
  const [publishing, setPublishing] = useState(false);
  const [blocked, setBlocked] = useState<{ message: string; detail: string[] } | null>(null);
  const [selected, setSelected] = useState<string | null>(null);
  const loopRef = useRef(false);
  const plan = run.plan;

  useEffect(() => setPublish(run.publish), [run.publish]);

  const loop = useCallback(async () => {
    if (loopRef.current) return;
    loopRef.current = true;
    setPublishing(true);
    setBlocked(null);
    try {
      let done = false;
      let guard = 0;
      let lastCount = -1;
      let stalls = 0;
      while (!done && guard++ < 400) {
        const r = await call<{ publish: PublishState; done: boolean }>('publishStep', { runId: run.summary.id });
        setPublish(r.publish);
        done = r.done;
        const count = Object.keys(r.publish.mapping).length + r.publish.links.length;
        stalls = count === lastCount ? stalls + 1 : 0;
        lastCount = count;
        if (stalls >= 3) await new Promise((res) => setTimeout(res, Math.min(8000, 1000 * 2 ** (stalls - 3)))); // back off on rate limits
        if (stalls > 8) throw new Error('Publishing is not making progress (Jira may be rate-limiting). Your progress is saved; resume later.');
      }
      await reload();
    } catch (e) {
      const err = e as { message: string; detail?: string[]; code?: string };
      if (err.code === 'blocked') setBlocked({ message: err.message, detail: err.detail ?? [] });
      else toast(err.message, 'error');
    } finally {
      loopRef.current = false;
      setPublishing(false);
    }
  }, [run.summary.id, reload, toast]);

  // Start/continue publishing automatically after approval.
  useEffect(() => {
    if (publish && publish.phase !== 'done' && !loopRef.current && !blocked) loop();
  }, [publish?.phase]); // eslint-disable-line react-hooks/exhaustive-deps

  const retry = async () => {
    try {
      setPublish(await call<PublishState>('retryPublish', { runId: run.summary.id }));
      loop();
    } catch (e) {
      toast((e as Error).message, 'error');
    }
  };

  if (!plan) return <div className="empty">No engineering plan yet. <button className="linklike" onClick={onOpenStudio}>Back to the design</button></div>;
  const items = plan.items;
  const cov = plan.coverage;
  const mapping = publish?.mapping ?? {};
  const created = items.filter((i) => mapping[i.id]).length;
  const total = items.length;
  const pct = Math.round((created / Math.max(1, total)) * 100);
  const root = items.find((i) => i.type === 'Initiative');
  const rootKey = root ? mapping[root.id] : undefined;
  const sel = items.find((i) => i.id === selected) ?? null;

  const dl = async () => {
    const f = await call<{ name: string; mime: string; b64: string }>('download', { runId: run.summary.id, format: 'pdf', version: plan.designVersion });
    download(f.name, f.mime, f.b64);
  };

  return (
    <div className="plan">
      <div className="plan-head">
        <div className="row wrap">
          <div className="grow">
            <div className="faint small" style={{ fontWeight: 600, letterSpacing: '0.05em', textTransform: 'uppercase' }}>Engineering plan · from approved design v{plan.designVersion}{run.approval ? ` · fingerprint ${run.approval.contentHash}` : ''}</div>
            <h2 style={{ fontSize: 20 }}>{run.revision.model.systemName}</h2>
          </div>
          <button className="btn" onClick={onOpenStudio}>View approved design</button>
          <button className="btn" onClick={dl}>⇩ Design PDF</button>
          {rootKey && MODE === 'forge' && <button className="btn primary" onClick={() => openIssue(rootKey)}>Open {rootKey} in Jira ↗</button>}
        </div>
        <div className="metrics">
          <div className="metric"><div className="l">Obligation coverage</div><div className="v" style={{ color: cov.overall.percent >= 100 ? 'var(--ok)' : cov.overall.percent >= 90 ? 'var(--warn)' : 'var(--bad)' }}>{cov.overall.percent}%</div><div className="s">{cov.overall.full} of {cov.overall.applicable} applicable fully covered</div></div>
          <div className="metric"><div className="l">Risk-weighted coverage</div><div className="v">{cov.overall.riskWeightedPercent}%</div><div className="s">critical ×4 · high ×2 · medium ×1</div></div>
          <div className="metric"><div className="l">Functional / non-functional</div><div className="v">{cov.functional.percent}% <span className="faint small">/ {cov.nonFunctional.percent}%</span></div><div className="s">{cov.functional.applicable} FR · {cov.nonFunctional.applicable} NFR obligations</div></div>
          <div className="metric"><div className="l">Refinement loop</div><div className="v" style={{ fontSize: 15 }}>{cov.iterations.map((i) => `${i.percent}%`).join(' → ')}</div><div className="s">{cov.iterations.reduce((a, i) => a + i.added, 0)} corrective items added by the auditor</div></div>
          <div className="metric"><div className="l">Work items</div><div className="v">{fmt(total)}</div><div className="s">{Object.entries(plan.totals.byType).map(([k, v]) => `${v} ${k}`).join(' · ')}</div></div>
          <div className="metric"><div className="l">Estimate</div><div className="v">{plan.totals.points} <span className="faint small">pts</span></div><div className="s">{fmt(plan.totals.hours.low)}–{fmt(plan.totals.hours.high)} hours (sub-tasks not double-counted)</div></div>
        </div>
        {publish && (
          <div className="publish-box">
            <div style={{ width: 280 }}>
              <div className="row small" style={{ marginBottom: 4 }}>
                <b>{publish.phase === 'done' ? (publish.status === 'complete' ? 'Published to Jira' : 'Published with issues') : publishing ? 'Publishing to Jira…' : 'Publishing paused'}</b>
                <span className="spacer" />
                <span className="mono">{created}/{total}</span>
              </div>
              <div className={`progress ${publish.phase === 'done' && publish.status === 'complete' ? 'ok' : ''}`}><div style={{ width: `${pct}%` }} /></div>
            </div>
            <div className="grow small muted ellipsis" title={publish.log.at(-1)?.message}>
              {publishing && publish.phase !== 'done' && <Spinner />} {publish.log.at(-1)?.message}
              {publish.hierarchy && <> · {publish.hierarchy.containerStrategy === 'native-parent' ? `native ${publish.hierarchy.initiativeType?.name}` : 'initiative as linked container (no level above Epic)'}</>}
              {MODE === 'preview' && <> · <b>simulated Jira</b></>}
            </div>
            {publish.failures.length > 0 && <span className="chip bad">{publish.failures.length} failed</span>}
            {publish.attachments.map((a) => <span key={a.name} className={`chip ${a.status === 'attached' ? 'ok' : a.status === 'failed' ? 'bad' : ''}`} title={a.note}>📎 {a.name.length > 28 ? `${a.name.slice(0, 26)}…` : a.name}</span>)}
            {!publishing && publish.phase !== 'done' && !blocked && <button className="btn sm" onClick={loop}>Resume</button>}
            {!publishing && (publish.failures.length > 0 || publish.status === 'partial') && <button className="btn sm primary" onClick={retry}>Retry failed items</button>}
          </div>
        )}
        {blocked && <div className="callout critical" style={{ margin: 0 }}><span>⛔</span><div><b>{blocked.message}</b>{blocked.detail.map((d) => <div key={d} className="small">{d}</div>)}</div></div>}
      </div>
      <div className="tabs" role="tablist" style={{ paddingLeft: 16 }}>
        {([['hierarchy', 'Hierarchy'], ['coverage', 'Coverage'], ['trace', 'Traceability graph'], ['deps', 'Dependencies'], ['gaps', 'Gaps & risks']] as [Tab, string][]).map(([k, l]) => (
          <button key={k} role="tab" aria-selected={tab === k} className={`tab ${tab === k ? 'active' : ''}`} onClick={() => setTab(k)}>
            {l}{k === 'gaps' && cov.criticalGaps.length > 0 && <span className="count" style={{ background: 'var(--bad-soft)', color: 'var(--bad)' }}>{cov.criticalGaps.length}</span>}
          </button>
        ))}
      </div>
      <div className="plan-body">
        {tab === 'hierarchy' && <Hierarchy plan={plan} mapping={mapping} selected={selected} setSelected={setSelected} failures={publish?.failures ?? []} />}
        {tab === 'coverage' && <Coverage run={run} plan={plan} mapping={mapping} reload={reload} onSelectItem={(id) => { setSelected(id); setTab('hierarchy'); }} />}
        {tab === 'trace' && <TraceGraph runId={run.summary.id} onSelectItem={(id) => setSelected(id)} />}
        {tab === 'deps' && <Dependencies plan={plan} mapping={mapping} onSelect={(id) => { setSelected(id); setTab('hierarchy'); }} />}
        {tab === 'gaps' && <Gaps run={run} plan={plan} />}
      </div>
      {sel && tab === 'trace' && (
        <div className="overlay" onMouseDown={(e) => e.target === e.currentTarget && setSelected(null)} style={{ placeItems: 'center end', padding: 0 }}>
          <div className="drawer" style={{ width: 480, height: '100%' }}><ItemDetail item={sel} plan={plan} mapping={mapping} onClose={() => setSelected(null)} onSelect={setSelected} /></div>
        </div>
      )}
    </div>
  );
}

// ───────── Hierarchy ─────────
function Hierarchy({ plan, mapping, selected, setSelected, failures }: { plan: EngineeringPlan; mapping: Record<string, string>; selected: string | null; setSelected: (id: string | null) => void; failures: { id: string; error: string }[] }) {
  const [collapsed, setCollapsed] = useState<Set<string>>(() => new Set(plan.items.filter((i) => i.type === 'Story' || i.type === 'Task').map((i) => i.id)));
  const [q, setQ] = useState('');
  const [disc, setDisc] = useState<string>('');
  const children = useMemo(() => {
    const m = new Map<string | null, WorkItem[]>();
    plan.items.forEach((i) => (m.get(i.parentId) ?? m.set(i.parentId, []).get(i.parentId)!).push(i));
    return m;
  }, [plan.items]);
  const failed = new Map(failures.map((f) => [f.id, f.error]));
  const ql = q.toLowerCase();
  const matches = (i: WorkItem): boolean => (!ql || `${i.title} ${mapping[i.id] ?? ''} ${i.requirementIds.join(' ')}`.toLowerCase().includes(ql)) && (!disc || i.discipline === disc);
  const subtreeMatches = (i: WorkItem): boolean => matches(i) || (children.get(i.id) ?? []).some(subtreeMatches);
  const rows: { item: WorkItem; depth: number }[] = [];
  const walk = (parent: string | null, depth: number) => {
    for (const i of children.get(parent) ?? []) {
      if (!subtreeMatches(i)) continue;
      rows.push({ item: i, depth });
      if (!collapsed.has(i.id) || ql || disc) walk(i.id, depth + 1);
    }
  };
  walk(null, 0);
  const sel = plan.items.find((i) => i.id === selected);
  return (
    <div className="row grow" style={{ alignItems: 'stretch', minHeight: 0, gap: 0 }}>
      <div className="col grow" style={{ minHeight: 0, gap: 0 }}>
        <div className="row" style={{ padding: '8px 14px', borderBottom: '1px solid var(--border)', background: 'var(--surface)' }}>
          <input className="input" style={{ maxWidth: 320 }} placeholder="Search title, key or requirement ID" value={q} onChange={(e) => setQ(e.target.value)} />
          <select className="select" style={{ width: 220 }} value={disc} onChange={(e) => setDisc(e.target.value)}>
            <option value="">All disciplines</option>
            {Object.entries(DISCIPLINE_LABEL).map(([k, v]) => <option key={k} value={k}>{v}</option>)}
          </select>
          <button className="btn sm" onClick={() => setCollapsed(new Set())}>Expand all</button>
          <button className="btn sm" onClick={() => setCollapsed(new Set(plan.items.filter((i) => i.type !== 'Initiative').map((i) => i.id)))}>Collapse</button>
        </div>
        <div className="scroll grow tree" style={{ background: 'var(--surface)' }}>
          {rows.map(({ item: i, depth }) => {
            const kids = children.get(i.id)?.length ?? 0;
            return (
              <div key={i.id} className={`tree-row ${selected === i.id ? 'sel' : ''}`} style={{ paddingLeft: 10 + depth * 20 }} onClick={() => setSelected(i.id)}>
                <button className="tw" onClick={(e) => { e.stopPropagation(); const n = new Set(collapsed); if (n.has(i.id)) n.delete(i.id); else n.add(i.id); setCollapsed(n); }} aria-label={collapsed.has(i.id) ? 'Expand' : 'Collapse'}>{kids ? (collapsed.has(i.id) && !ql && !disc ? '▸' : '▾') : ''}</button>
                <span className={`type-ico t-${i.type}`} title={i.type}>{i.type[0]}</span>
                {mapping[i.id] ? <span className="jira-key">{mapping[i.id]}</span> : <span className="faint tiny mono">{failed.has(i.id) ? 'failed' : 'pending'}</span>}
                <span className="grow ellipsis">{i.title}</span>
                {i.origin === 'corrective' && <span className="chip warn" style={{ height: 18 }}>corrective</span>}
                {i.requirementIds.slice(0, 2).map((r) => <span key={r} className="chip outline mono" style={{ height: 18 }}>{r}</span>)}
                {i.points && <span className="chip" style={{ height: 18 }}>{i.points} pt</span>}
                <span className="faint tiny ellipsis" style={{ width: 150, textAlign: 'right', flexShrink: 0 }}>{DISCIPLINE_LABEL[i.discipline]}</span>
              </div>
            );
          })}
        </div>
      </div>
      {sel && <div className="drawer" style={{ width: 460, flexShrink: 0 }}><ItemDetail item={sel} plan={plan} mapping={mapping} onClose={() => setSelected(null)} onSelect={setSelected} error={failed.get(sel.id)} /></div>}
    </div>
  );
}

function ItemDetail({ item: i, plan, mapping, onClose, onSelect, error }: { item: WorkItem; plan: EngineeringPlan; mapping: Record<string, string>; onClose: () => void; onSelect: (id: string) => void; error?: string }) {
  const covers = plan.coverage.results.filter((r) => r.itemIds.includes(i.id));
  const name = (id: string) => plan.items.find((x) => x.id === id);
  const list = (label: string, xs: string[]) => xs.length ? <><div className="field-label">{label}</div><ul style={{ margin: 0, paddingLeft: 18 }} className="small">{xs.map((x, k) => <li key={k}>{x}</li>)}</ul></> : null;
  return (
    <div style={{ padding: 16 }}>
      <div className="row">
        <span className={`type-ico t-${i.type}`}>{i.type[0]}</span>
        {mapping[i.id] ? <button className="linklike jira-key" onClick={() => openIssue(mapping[i.id])}>{mapping[i.id]}{MODE === 'forge' ? ' ↗' : ''}</button> : <span className="faint small">not yet in Jira</span>}
        <span className="faint tiny mono">{i.id}</span>
        <span className="spacer" />
        <button className="btn ghost icon-btn" onClick={onClose} aria-label="Close">✕</button>
      </div>
      <h3 style={{ marginTop: 6 }}>{i.title}</h3>
      {error && <div className="callout critical" style={{ marginTop: 8 }}><span>⛔</span><div>{error}</div></div>}
      <div className="row wrap" style={{ marginTop: 8 }}>
        <span className="chip">{i.type}</span><span className="chip">{DISCIPLINE_LABEL[i.discipline]}</span><span className={`chip ${i.priority === 'Highest' ? 'bad' : i.priority === 'High' ? 'warn' : ''}`}>{i.priority}</span><span className="chip">{i.role}</span>
        {i.points && <span className="chip accent">{i.points} pts · {i.hours?.low}–{i.hours?.high} h</span>}
        {i.origin !== 'generated' && <span className="chip warn">{i.origin}</span>}
      </div>
      {i.parentId && <div className="small muted" style={{ marginTop: 8 }}>Parent: <button className="linklike" onClick={() => onSelect(i.parentId!)}>{mapping[i.parentId] ?? ''} {name(i.parentId)?.title}</button></div>}
      <div className="field-label">Business context</div><div className="small">{i.businessContext}</div>
      <div className="field-label">Technical objective</div><div className="small">{i.objective}</div>
      {list('Scope', i.scope)}
      {list('Acceptance criteria', i.acceptanceCriteria)}
      {list('Definition of done', i.definitionOfDone)}
      {list('Testing', i.testing)}
      {list('Operations', i.operations)}
      <div className="field-label">Traceability</div>
      <div className="row wrap small">{[...i.requirementIds, ...i.decisionIds].map((r) => <span key={r} className="ref">{r}</span>)}{i.componentIds.map((c) => <span key={c} className="chip outline" style={{ height: 18 }}>{c}</span>)}<span className="faint">design v{i.sourceVersion}</span></div>
      {i.dependsOn.length > 0 && <><div className="field-label">Blocked by</div>{i.dependsOn.map((d) => <div key={d} className="small"><button className="linklike" onClick={() => onSelect(d)}>{mapping[d] ?? d}</button> {name(d)?.title}</div>)}</>}
      {covers.length > 0 && <><div className="field-label">Evidences obligations</div>{covers.map((c) => <div key={c.obligationId} className="small"><span className={`status ${c.status}`}>{c.status}</span> <span className="mono">{c.obligationId}</span> — {plan.obligations.find((o) => o.id === c.obligationId)?.statement}</div>)}</>}
      {i.estimateRationale && <><div className="field-label">Estimate rationale</div><div className="small muted">{i.estimateRationale}</div></>}
      {i.evidence && <><div className="field-label">Evidence</div><div className="small">Expected: {i.evidence.expected}<br />Actual: {i.evidence.actual}</div></>}
    </div>
  );
}

// ───────── Coverage ─────────
function Coverage({ run, plan, mapping, reload, onSelectItem }: { run: RunView; plan: EngineeringPlan; mapping: Record<string, string>; reload: () => Promise<RunView>; onSelectItem: (id: string) => void }) {
  const toast = useToast();
  const [status, setStatus] = useState<string>('');
  const [q, setQ] = useState('');
  const [busy, setBusy] = useState(false);
  const cov = plan.coverage;
  const res = new Map(cov.results.map((r) => [r.obligationId, r]));
  const obls = plan.obligations.filter((o) => (!status || res.get(o.id)?.status === status) && (!q || `${o.id} ${o.statement}`.toLowerCase().includes(q.toLowerCase())));
  const gap: GapTest | null = run.gapTest;

  const doGap = async (fn: string) => {
    setBusy(true);
    try {
      await call(fn, { runId: run.summary.id });
      await reload();
    } catch (e) {
      toast((e as Error).message, 'error');
    } finally {
      setBusy(false);
    }
  };

  return (
    <div className="scroll grow" style={{ padding: 18 }}>
      <div className="row" style={{ alignItems: 'stretch', gap: 16, flexWrap: 'wrap' }}>
        <div className="card" style={{ padding: 16, flex: '1 1 460px' }}>
          <h3 style={{ fontSize: 15, marginBottom: 2 }}>Coverage by discipline</h3>
          <div className="faint small" style={{ marginBottom: 8 }}>Coverage % = fully covered applicable obligations ÷ applicable obligations. An obligation is “full” only when a work item’s acceptance criteria evidence every required element.</div>
          {(Object.entries(cov.byDiscipline) as [Discipline, EngineeringPlan['coverage']['byDiscipline'][Discipline]][]).map(([d, v]) => (
            <div key={d} className="bar-row">
              <span>{DISCIPLINE_LABEL[d]}</span>
              <div className="bar" title={`${v.full} full · ${v.partial} partial · ${v.missing} missing`}>
                <div className="full" style={{ width: `${(v.full / Math.max(1, v.applicable)) * 100}%` }} />
                <div className="partial" style={{ width: `${(v.partial / Math.max(1, v.applicable)) * 100}%` }} />
                <div className="missing" style={{ width: `${(v.missing / Math.max(1, v.applicable)) * 100}%` }} />
              </div>
              <span className="small"><b>{v.applicable ? `${v.percent}%` : 'N/A'}</b> <span className="faint">{v.full}/{v.applicable}{v.na ? ` · ${v.na} N/A` : ''}</span></span>
            </div>
          ))}
        </div>
        <div className="card" style={{ padding: 16, flex: '1 1 340px' }}>
          <h3 style={{ fontSize: 15, marginBottom: 6 }}>Controlled gap test</h3>
          <div className="small muted" style={{ marginBottom: 10 }}>Proves the auditor works: removes the work that evidences one critical obligation from the plan, shows the gap, then generates a corrective item and recalculates. It never deletes anything in Jira; if the removed items were already published they stay in Jira and are only excluded from this audit.</div>
          {!gap && <button className="btn primary" disabled={busy} onClick={() => doGap('gapTest')}>{busy ? <Spinner /> : null} Run controlled gap test</button>}
          {gap && (
            <div className="col">
              <div className="small"><b className="mono">{gap.obligationId}</b> — {gap.statement}</div>
              <div className="small">Removed: {gap.removed.map((r) => `${r.jiraKey ? `${r.jiraKey} ` : ''}${r.title}`).join('; ')}</div>
              <div className="row" style={{ fontSize: 18, fontWeight: 700 }}>
                <span>{gap.beforePercent}%</span><span className="faint">→</span><span style={{ color: 'var(--bad)' }}>{gap.afterPercent}%</span>
                {gap.correctedPercent !== undefined && <><span className="faint">→</span><span style={{ color: 'var(--ok)' }}>{gap.correctedPercent}%</span></>}
              </div>
              <div className="row wrap">
                {gap.correctedPercent === undefined && <button className="btn primary" disabled={busy} onClick={() => doGap('correctGap')}>Generate corrective item</button>}
                {gap.correctiveId && <button className="btn" onClick={() => onSelectItem(gap.correctiveId!)}>View corrective item {mapping[gap.correctiveId] ?? ''}</button>}
                <button className="btn" disabled={busy} onClick={() => doGap('endGapTest')}>End test</button>
              </div>
              {gap.correctiveId && !mapping[gap.correctiveId] && <div className="small muted">The corrective item is queued and will be created in Jira (only that item — existing issues are not re-created).</div>}
            </div>
          )}
          <h3 style={{ fontSize: 15, margin: '18px 0 6px' }}>Independent review findings</h3>
          {cov.review.length === 0 && <div className="small faint">No findings.</div>}
          {Object.entries(cov.review.reduce<Record<string, number>>((a, f) => ((a[f.type] = (a[f.type] ?? 0) + 1), a), {})).map(([t, n]) => <div key={t} className="small"><span className="chip" style={{ height: 18 }}>{n}</span> {t.replace(/-/g, ' ')}</div>)}
        </div>
      </div>
      <div className="card" style={{ marginTop: 16 }}>
        <div className="row wrap" style={{ padding: '10px 14px', borderBottom: '1px solid var(--border)' }}>
          <h3 style={{ fontSize: 15 }} className="grow">Obligation inventory ({plan.obligations.length})</h3>
          <input className="input" style={{ width: 240 }} placeholder="Search obligations" value={q} onChange={(e) => setQ(e.target.value)} />
          <select className="select" style={{ width: 170 }} value={status} onChange={(e) => setStatus(e.target.value)}>
            <option value="">All statuses</option>
            {['full', 'partial', 'missing', 'unverifiable', 'not-applicable'].map((s) => <option key={s} value={s}>{s}</option>)}
          </select>
        </div>
        <div className="tbl-wrap" style={{ border: 'none', margin: 0 }}>
          <table className="tbl">
            <thead><tr><th>Obligation</th><th>Discipline</th><th>Criticality</th><th>Status</th><th>Evidence / reason</th><th>Work items</th></tr></thead>
            <tbody>
              {obls.slice(0, 400).map((o) => {
                const r = res.get(o.id) as CoverageResult;
                return (
                  <tr key={o.id}>
                    <td><div className="mono tiny faint">{o.id}</div>{o.statement}</td>
                    <td className="small">{DISCIPLINE_LABEL[o.discipline]}</td>
                    <td><span className={`chip ${o.criticality === 'critical' ? 'bad' : o.criticality === 'high' ? 'warn' : ''}`} style={{ height: 18 }}>{o.criticality}</span></td>
                    <td><span className={`status ${r?.status}`}>{r?.status}</span></td>
                    <td className="small muted">{o.applicability === 'not-applicable' ? o.naReason : r?.reason}</td>
                    <td className="small">{r?.itemIds.slice(0, 3).map((id) => <div key={id}><button className="linklike" onClick={() => onSelectItem(id)}>{mapping[id] ?? id}</button></div>)}</td>
                  </tr>
                );
              })}
            </tbody>
          </table>
        </div>
      </div>
    </div>
  );
}

// ───────── Dependencies ─────────
function Dependencies({ plan, mapping, onSelect }: { plan: EngineeringPlan; mapping: Record<string, string>; onSelect: (id: string) => void }) {
  const byId = new Map(plan.items.map((i) => [i.id, i]));
  const withDeps = plan.items.filter((i) => i.dependsOn.length && i.type !== 'Sub-task');
  // Longest chain by story points (critical path through declared dependencies).
  const memo = new Map<string, { pts: number; path: string[] }>();
  const longest = (id: string, seen = new Set<string>()): { pts: number; path: string[] } => {
    if (memo.has(id)) return memo.get(id)!;
    if (seen.has(id)) return { pts: 0, path: [] };
    seen.add(id);
    const i = byId.get(id);
    if (!i) return { pts: 0, path: [] };
    let best = { pts: 0, path: [] as string[] };
    for (const d of i.dependsOn) {
      const r = longest(d, seen);
      if (r.pts > best.pts) best = r;
    }
    const out = { pts: best.pts + (i.points ?? 0), path: [...best.path, id] };
    memo.set(id, out);
    return out;
  };
  const critical = plan.items.map((i) => longest(i.id)).sort((a, b) => b.pts - a.pts)[0];
  const blocks = (id: string) => plan.items.filter((x) => x.dependsOn.includes(id));
  return (
    <div className="scroll grow" style={{ padding: 18 }}>
      {critical && critical.path.length > 1 && (
        <div className="card" style={{ padding: 16, marginBottom: 16 }}>
          <h3 style={{ fontSize: 15 }}>Longest dependency chain · {critical.pts} points</h3>
          <div className="row wrap" style={{ marginTop: 10 }}>
            {critical.path.map((id, k) => (
              <React.Fragment key={id}>
                {k > 0 && <span className="faint">→</span>}
                <button className="chip outline" style={{ height: 'auto', padding: '4px 10px', whiteSpace: 'normal', textAlign: 'left' }} onClick={() => onSelect(id)}>
                  <span className="mono">{mapping[id] ?? byId.get(id)?.type}</span>&nbsp;{byId.get(id)?.title}
                </button>
              </React.Fragment>
            ))}
          </div>
        </div>
      )}
      <div className="card">
        <div className="tbl-wrap" style={{ border: 'none', margin: 0 }}>
          <table className="tbl">
            <thead><tr><th>Work item</th><th>Blocked by</th><th>Blocks</th></tr></thead>
            <tbody>
              {withDeps.map((i) => (
                <tr key={i.id}>
                  <td><button className="linklike" onClick={() => onSelect(i.id)}>{mapping[i.id] ?? i.type}</button> {i.title}</td>
                  <td className="small">{i.dependsOn.map((d) => <div key={d}>{mapping[d] ?? ''} {byId.get(d)?.title}</div>)}</td>
                  <td className="small">{blocks(i.id).slice(0, 4).map((b) => <div key={b.id}>{mapping[b.id] ?? ''} {b.title}</div>)}{blocks(i.id).length > 4 ? <div className="faint">+{blocks(i.id).length - 4} more</div> : null}</td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      </div>
    </div>
  );
}

// ───────── Gaps & risks ─────────
function Gaps({ run, plan }: { run: RunView; plan: EngineeringPlan }) {
  const cov = plan.coverage;
  const res = new Map(cov.results.map((r) => [r.obligationId, r]));
  const open = plan.obligations.filter((o) => ['partial', 'missing', 'unverifiable'].includes(res.get(o.id)?.status ?? ''));
  const na: Obligation[] = plan.obligations.filter((o) => o.applicability !== 'applicable');
  const m = run.revision.model;
  return (
    <div className="scroll grow" style={{ padding: 18 }}>
      <div className="row" style={{ alignItems: 'stretch', gap: 16, flexWrap: 'wrap' }}>
        <div className="card" style={{ padding: 16, flex: '1 1 420px' }}>
          <h3 style={{ fontSize: 15, marginBottom: 6 }}>Critical gaps ({cov.criticalGaps.length})</h3>
          {cov.criticalGaps.length === 0 ? <div className="small muted">No critical obligation is missing or partial in the current plan.</div> : cov.criticalGaps.map((g) => <div key={g} className="callout critical" style={{ marginBottom: 6 }}><span>⛔</span><div className="small"><b className="mono">{g}</b> — {plan.obligations.find((o) => o.id === g)?.statement} <span className="faint">({res.get(g)?.status}: {res.get(g)?.reason})</span></div></div>)}
          <h3 style={{ fontSize: 15, margin: '14px 0 6px' }}>Open obligations ({open.length})</h3>
          {open.length === 0 ? <div className="small muted">None.</div> : open.map((o) => <div key={o.id} className="small" style={{ marginBottom: 4 }}><span className={`status ${res.get(o.id)?.status}`}>{res.get(o.id)?.status}</span> <span className="mono">{o.id}</span> {o.statement}<div className="faint">{res.get(o.id)?.reason}</div></div>)}
          <h3 style={{ fontSize: 15, margin: '14px 0 6px' }}>Not applicable / unknown — with justification</h3>
          {na.map((o) => <div key={o.id} className="small" style={{ marginBottom: 4 }}><span className="mono">{o.id}</span> <span className="faint">({o.applicability})</span> — {o.naReason}</div>)}
          {m.notApplicable.map((n) => <div key={n.slot} className="small" style={{ marginBottom: 4 }}><b>{n.slot}</b> — {n.reason}</div>)}
        </div>
        <div className="card" style={{ padding: 16, flex: '1 1 420px' }}>
          <h3 style={{ fontSize: 15, marginBottom: 6 }}>Design risks ({m.risks.length})</h3>
          {m.risks.map((r) => (
            <div key={r.id} className="list-item" style={{ padding: '8px 0' }}>
              <div className="head"><span className="id">{r.id}</span><b className="grow">{r.title}</b><span className={`chip ${r.severity === 'high' || r.severity === 'critical' ? 'bad' : 'warn'}`} style={{ height: 18 }}>{r.severity}</span></div>
              <div className="small">{r.description}</div>
              <div className="small muted">Mitigation: {r.mitigation}</div>
            </div>
          ))}
          <h3 style={{ fontSize: 15, margin: '14px 0 6px' }}>Review findings</h3>
          {cov.review.slice(0, 40).map((f) => <div key={f.id} className="small" style={{ marginBottom: 4 }}><span className={`chip ${f.severity === 'critical' ? 'bad' : f.severity === 'warning' ? 'warn' : ''}`} style={{ height: 18 }}>{f.type.replace(/-/g, ' ')}</span> {f.message}</div>)}
        </div>
      </div>
    </div>
  );
}
