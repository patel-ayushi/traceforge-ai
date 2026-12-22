import React, { useEffect, useState } from 'react';
import type { RevisionInfo, RunView } from '@app/service';
import type { DesignSection, HierarchyPlan } from '@core/types';
import { call } from './api';
import { Modal, Spinner, ago, fmt, usd, useToast } from './ui';

// ───────── Compare ─────────
type Cmp = { a: number; b: number; sections: { id: string; title: string; diff: { type: 'same' | 'add' | 'del'; text: string }[] }[]; decisions: { id: string; title: string; from: string; to: string }[] };

export function CompareModal({ runId, history, a: a0, b: b0, onClose }: { runId: string; history: RevisionInfo[]; a: number; b: number; onClose: () => void }) {
  const [a, setA] = useState(a0);
  const [b, setB] = useState(b0);
  const [data, setData] = useState<Cmp | null>(null);
  const [err, setErr] = useState<string | null>(null);
  useEffect(() => {
    setData(null);
    call<Cmp>('compare', { runId, a, b }).then(setData).catch((e) => setErr(e.message));
  }, [runId, a, b]);
  const info = history.find((h) => h.version === b);
  return (
    <Modal wide title="Compare versions" onClose={onClose}>
      <div className="row" style={{ marginBottom: 12 }}>
        <select className="select" style={{ width: 'auto' }} value={a} onChange={(e) => setA(Number(e.target.value))}>{history.map((h) => <option key={h.version} value={h.version}>v{h.version}</option>)}</select>
        <span>→</span>
        <select className="select" style={{ width: 'auto' }} value={b} onChange={(e) => setB(Number(e.target.value))}>{history.map((h) => <option key={h.version} value={h.version}>v{h.version}</option>)}</select>
        <span className="muted small grow">{info?.request ? `Request: “${info.request}”` : info?.summary}</span>
      </div>
      {err && <div className="callout critical"><span>⛔</span><div>{err}</div></div>}
      {!data && !err && <div className="row"><Spinner /> Comparing…</div>}
      {data && (
        <>
          {data.decisions.length > 0 && (
            <div className="tbl-wrap"><table className="tbl"><thead><tr><th>Decision</th><th>v{a}</th><th>v{b}</th></tr></thead><tbody>{data.decisions.map((d) => <tr key={d.id}><td><b className="mono">{d.id}</b> {d.title}</td><td>{d.from}</td><td><b>{d.to}</b></td></tr>)}</tbody></table></div>
          )}
          <div className="muted small" style={{ margin: '6px 0 10px' }}>{data.sections.length} section{data.sections.length === 1 ? '' : 's'} differ.</div>
          {data.sections.map((s) => (
            <details key={s.id} className="det" open={data.sections.length <= 4}>
              <summary>{s.title} <span className="faint small">(+{s.diff.filter((d) => d.type === 'add').length} / −{s.diff.filter((d) => d.type === 'del').length})</span></summary>
              <div style={{ padding: 0 }}>
                {s.diff.map((d, i) => <div key={i} className={`diff-line ${d.type}`}>{d.type === 'add' ? '+ ' : d.type === 'del' ? '− ' : '  '}{d.text}</div>)}
              </div>
            </details>
          ))}
        </>
      )}
    </Modal>
  );
}

// ───────── History ─────────
export function HistoryModal({ history, latest, frozen, onClose, onView, onRestore, onCompare }: { history: RevisionInfo[]; latest: number; frozen: boolean; onClose: () => void; onView: (v: number) => void; onRestore: (v: number) => void; onCompare: (a: number, b: number) => void }) {
  return (
    <Modal title="Version history" onClose={onClose}>
      <div className="muted small" style={{ marginBottom: 10 }}>Every change is an immutable version. Restoring creates a new version — nothing is ever deleted.</div>
      {[...history].reverse().map((h) => (
        <div key={h.version} className="list-item" style={{ borderRadius: 8 }}>
          <div className="head">
            <b className="mono">v{h.version}</b>
            {h.version === latest && <span className="chip accent" style={{ height: 18 }}>latest</span>}
            <span className="chip" style={{ height: 18 }}>{h.author === 'system' ? 'initial' : h.author === 'ai' ? (h.mode === 'ai' ? 'AI' : 'architect') : 'you'}</span>
            <span className="faint tiny">{ago(h.createdAt)}</span>
            <span className="spacer" />
            <button className="btn sm" onClick={() => onView(h.version)}>View</button>
            {h.version > 1 && <button className="btn sm" onClick={() => onCompare(h.version - 1, h.version)}>Changes</button>}
            {!frozen && h.version !== latest && <button className="btn sm" onClick={() => onRestore(h.version)}>Restore</button>}
          </div>
          <div className="small">{h.summary}</div>
          {h.request && <div className="small faint">“{h.request}”</div>}
          {h.conflicts.length > 0 && <div className="small" style={{ color: 'var(--bad)' }}>⚠ {h.conflicts.join(' · ')}</div>}
        </div>
      ))}
    </Modal>
  );
}

// ───────── Manual edit ─────────
export function EditSectionModal({ section, initial, onClose, onSave }: { section: DesignSection; initial: string; onClose: () => void; onSave: (text: string | null) => void }) {
  const [text, setText] = useState(initial);
  return (
    <Modal title={`Edit “${section.title}”`} onClose={onClose} footer={
      <>
        {section.manual && <button className="btn danger" onClick={() => onSave(null)}>Remove manual edit</button>}
        <span className="spacer" />
        <button className="btn" onClick={onClose}>Cancel</button>
        <button className="btn primary" disabled={!text.trim() || text === initial} onClick={() => onSave(text)}>Save as new version</button>
      </>
    }>
      <div className="muted small" style={{ marginBottom: 8 }}>Your text replaces the generated section and is never silently overwritten. If later changes affect this section, TraceForge keeps your edit and flags it for review.</div>
      <textarea className="textarea mono" style={{ minHeight: 360, fontSize: 12.5 }} value={text} onChange={(e) => setText(e.target.value)} aria-label="Section text" />
    </Modal>
  );
}

// ───────── Approve ─────────
type Summary = {
  version: number; systemName: string; stack: { slot: string; label: string; tech: string }[]; decisions: number; conflicts: string[];
  openIssues: { id: string; severity: string; description: string }[]; lowConfidenceAssumptions: string[]; cost: { low: number; high: number }; risks: string[]; manualSections: string[];
  planPreview: { totals: { byType: Record<string, number>; points: number; hours: { low: number; high: number } }; coverage: { full: number; applicable: number; percent: number; riskWeightedPercent: number }; iterations: { iteration: number; percent: number; added: number }[]; obligations: number };
  simulatedJira: boolean;
};
type Check = { ok: boolean; projectKey: string; projectName?: string; hierarchy?: HierarchyPlan; permissions?: Record<string, boolean>; error?: string; detail?: string[] };

export function ApproveModal({ run, onClose, onApproved, onRejected, onDownload }: { run: RunView; onClose: () => void; onApproved: () => void; onRejected: () => void; onDownload: (f: 'pdf' | 'md') => void }) {
  const toast = useToast();
  const [sum, setSum] = useState<Summary | null>(null);
  const [projects, setProjects] = useState<{ key: string; name: string }[] | null>(null);
  const [key, setKey] = useState('');
  const [check, setCheck] = useState<Check | null>(null);
  const [checking, setChecking] = useState(false);
  const [busy, setBusy] = useState(false);
  const [rejecting, setRejecting] = useState(false);
  const [reason, setReason] = useState('');

  useEffect(() => {
    call<Summary>('approvalSummary', { runId: run.summary.id }).then(setSum).catch((e) => toast(e.message, 'error'));
    call<{ key: string; name: string }[]>('projects').then((p) => {
      setProjects(p);
      if (p.length === 1) setKey(p[0].key);
    }).catch(() => setProjects([]));
  }, [run.summary.id, toast]);

  useEffect(() => {
    if (!key) return setCheck(null);
    setChecking(true);
    const t = setTimeout(() => {
      call<Check>('checkProject', { projectKey: key }).then(setCheck).catch((e) => setCheck({ ok: false, projectKey: key, error: e.message })).finally(() => setChecking(false));
    }, 300);
    return () => clearTimeout(t);
  }, [key]);

  const approve = async () => {
    setBusy(true);
    try {
      await call('approve', { runId: run.summary.id, version: run.revision.version, projectKey: key });
      onApproved();
    } catch (e) {
      toast((e as Error).message, 'error');
      setBusy(false);
    }
  };
  const reject = async () => {
    setBusy(true);
    try {
      await call('reject', { runId: run.summary.id, reason });
      toast('Draft rejected. Nothing was created in Jira.', 'ok');
      onRejected();
    } catch (e) {
      toast((e as Error).message, 'error');
      setBusy(false);
    }
  };

  const p = sum?.planPreview;
  return (
    <Modal wide title={`Approve design v${run.revision.version}`} onClose={onClose} footer={
      rejecting ? (
        <>
          <input className="input grow" placeholder="Reason (optional)" value={reason} onChange={(e) => setReason(e.target.value)} />
          <button className="btn" onClick={() => setRejecting(false)}>Back</button>
          <button className="btn danger" disabled={busy} onClick={reject}>Reject draft</button>
        </>
      ) : (
        <>
          <button className="btn" onClick={() => onDownload('pdf')}>⇩ Download design</button>
          <button className="btn danger" onClick={() => setRejecting(true)}>Reject draft</button>
          <span className="spacer" />
          <button className="btn" onClick={onClose}>Continue editing</button>
          <button className="btn primary lg" disabled={!sum || !check?.ok || busy || checking} onClick={approve}>
            {busy ? <><Spinner /> Approving…</> : 'Approve design & create Jira plan'}
          </button>
        </>
      )
    }>
      {!sum ? <div className="row"><Spinner /> Preparing the approval summary (generating a plan preview)…</div> : (
        <div className="col" style={{ gap: 14 }}>
          <div className="muted small">Approving freezes v{sum.version}, generates a PDF, and builds the engineering plan from that snapshot. Jira work items are then created in the project below, using <b>your</b> Jira permissions. Re-clicking or retrying never creates duplicates.</div>
          <div className="stat-grid">
            <div className="stat"><div className="v">{sum.decisions}</div><div className="l">Architecture decisions</div><div className="s">{sum.conflicts.length ? `${sum.conflicts.length} conflict(s)` : 'no conflicts'}</div></div>
            <div className="stat"><div className="v">{usd(sum.cost.low)}–{usd(sum.cost.high)}</div><div className="l">Est. monthly infrastructure</div><div className="s">planning estimate</div></div>
            <div className="stat"><div className="v">{fmt(Object.values(p!.totals.byType).reduce((a, b) => a + b, 0))}</div><div className="l">Work items in plan</div><div className="s">{Object.entries(p!.totals.byType).map(([k, v]) => `${v} ${k}`).join(' · ')}</div></div>
            <div className="stat"><div className="v">{p!.totals.points}</div><div className="l">Story points</div><div className="s">{fmt(p!.totals.hours.low)}–{fmt(p!.totals.hours.high)} h</div></div>
            <div className="stat"><div className="v">{p!.coverage.percent}%</div><div className="l">Obligation coverage</div><div className="s">{p!.iterations.map((i) => `${i.percent}%`).join(' → ')} over {p!.obligations} obligations</div></div>
          </div>
          {sum.conflicts.length > 0 && <div className="callout critical"><span>⛔</span><div><b>Unresolved conflicts with mandatory requirements</b>{sum.conflicts.map((c) => <div key={c}>{c}</div>)}</div></div>}
          {(sum.openIssues.length > 0 || sum.lowConfidenceAssumptions.length > 0 || sum.risks.length > 0) && (
            <div className="row" style={{ alignItems: 'stretch', gap: 10 }}>
              {sum.openIssues.length > 0 && <div className="callout warning grow" style={{ margin: 0 }}><span>⚠️</span><div><b>{sum.openIssues.length} PRD issue(s) to acknowledge</b>{sum.openIssues.slice(0, 4).map((i) => <div key={i.id} className="small">{i.id}: {i.description}</div>)}</div></div>}
              {sum.lowConfidenceAssumptions.length > 0 && <div className="callout assumption grow" style={{ margin: 0 }}><span>🧮</span><div><b>Low-confidence assumptions</b>{sum.lowConfidenceAssumptions.slice(0, 4).map((a) => <div key={a} className="small">{a}</div>)}</div></div>}
              {sum.risks.length > 0 && <div className="callout info grow" style={{ margin: 0 }}><span>ℹ️</span><div><b>High risks</b>{sum.risks.slice(0, 4).map((r) => <div key={r} className="small">{r}</div>)}</div></div>}
            </div>
          )}
          <div className="card" style={{ padding: 14 }}>
            <div className="row" style={{ marginBottom: 8 }}>
              <b className="grow">Jira project</b>
              {sum.simulatedJira && <span className="chip warn">Simulated Jira (local preview)</span>}
            </div>
            <div className="row">
              {projects && projects.length > 0 ? (
                <select className="select" value={key} onChange={(e) => setKey(e.target.value)} aria-label="Jira project">
                  <option value="">Choose a project you can create work items in…</option>
                  {projects.map((x) => <option key={x.key} value={x.key}>{x.name} ({x.key})</option>)}
                </select>
              ) : (
                <input className="input" placeholder="Project key, e.g. TF" value={key} onChange={(e) => setKey(e.target.value.toUpperCase())} aria-label="Jira project key" />
              )}
              {checking && <Spinner />}
            </div>
            {check && (
              <div style={{ marginTop: 10 }}>
                {check.error ? (
                  <div className="callout critical" style={{ margin: 0 }}><span>⛔</span><div>{check.error}{check.detail?.map((d) => <div key={d} className="small">{d}</div>)}</div></div>
                ) : (
                  <>
                    <div className="row wrap small" style={{ marginBottom: 6 }}>
                      <span className={`chip ${check.hierarchy?.containerStrategy === 'native-parent' ? 'ok' : 'warn'}`}>{check.hierarchy?.containerStrategy === 'native-parent' ? `Native ${check.hierarchy.initiativeType?.name} above Epic` : 'Initiative as linked container'}</span>
                      {['Epic', 'Story', 'Task', 'Sub-task'].map((t) => {
                        const v = t === 'Epic' ? check.hierarchy?.epicType : t === 'Story' ? check.hierarchy?.storyType : t === 'Task' ? check.hierarchy?.taskType : check.hierarchy?.subtaskType;
                        return <span key={t} className={`chip ${v ? '' : 'warn'}`}>{t}: {v?.name ?? 'not available'}</span>;
                      })}
                      {Object.entries(check.permissions ?? {}).map(([k, v]) => <span key={k} className={`chip ${v ? 'ok' : 'bad'}`}>{v ? '✓' : '✕'} {k.replace(/_/g, ' ').toLowerCase()}</span>)}
                    </div>
                    {check.hierarchy?.notes.map((n) => <div key={n} className="small muted">• {n}</div>)}
                    {!!check.hierarchy?.unsupportedRequiredFields.length && <div className="callout critical" style={{ marginTop: 8 }}><span>⛔</span><div><b>Required fields TraceForge cannot fill</b>{check.hierarchy.unsupportedRequiredFields.map((f) => <div key={f.issueType + f.field} className="small">{f.issueType}: {f.field}</div>)}</div></div>}
                  </>
                )}
              </div>
            )}
          </div>
        </div>
      )}
    </Modal>
  );
}
