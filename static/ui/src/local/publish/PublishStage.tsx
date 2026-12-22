import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { ago, Spinner, useToast } from '../../ui';
import { WorkItemIcon } from '../plan/WorkItemIcon';
import { local, LocalApiError, type PlanView } from '../client';
import { openJira, uploadHosted } from '../transport';
import type { PublicationInfo, PublicationView, PublishPreview } from './types';

/**
 * Jira publishing: preparation and preview (nothing is created), one explicit confirmation, live progress with real
 * counts, and the result with links to the created work items. The page drives publishing in small server steps as
 * the signed-in user; closing it pauses the work, reopening it continues.
 */

type JiraProject = { id: string; key: string; name: string; type: string; managed: string };
type Choices = { initiative?: string; levels?: Record<string, string> };

const size = (n: number) => (n > 1048576 ? `${(n / 1048576).toFixed(1)} MB` : `${Math.max(1, Math.round(n / 1024))} KB`);
const iconOf = (kind: string) => (kind === 'container' ? 'initiative' : kind) as 'epic';

export function PublishStage({ projectId, plan, onPlan }: { projectId: string; plan: Pick<PlanView, 'approvals' | 'versions'> | null; onPlan: () => void }) {
  const [list, setList] = useState<PublicationInfo[] | null>(null);
  const [pub, setPub] = useState<PublicationView | null>(null);
  const [again, setAgain] = useState(false);
  const toast = useToast();
  const approved = plan?.approvals.length ? Math.max(...plan.approvals.map((a) => a.version)) : null;

  const open = useCallback((id: string) => local.publication(projectId, id).then(setPub).catch((e) => toast((e as Error).message, 'error')), [projectId, toast]);
  useEffect(() => {
    local.publications(projectId).then(({ publications: l }) => {
      setList(l);
      const last = l.filter((x) => x.planVersion === approved).at(-1);
      if (last) open(last.id);
    }).catch((e) => { setList([]); toast((e as Error).message, 'error'); });
  }, [projectId, approved, open, toast]);

  if (!plan || !list) return <div className="empty"><Spinner /> Loading…</div>;
  if (!approved)
    return (
      <div className="publish"><div className="publish-col">
        <div className="card panel-card"><h2>Approve the engineering plan first</h2><p className="muted">Only an approved plan can be published to Jira.</p><button className="btn primary" onClick={onPlan}>Open the engineering plan</button></div>
      </div></div>
    );
  return (
    <div className="publish">
      <div className="publish-col">
        {pub && !again
          ? <Progress key={pub.id} projectId={projectId} pub={pub} setPub={setPub} onPlan={onPlan} onAnother={() => setAgain(true)} />
          : <Prepare projectId={projectId} onPlan={onPlan} onOpen={(id) => { setAgain(false); open(id); }} onStarted={(p) => { setAgain(false); setPub(p); }} />}
      </div>
    </div>
  );
}

// ───────────────────────── Preparation ─────────────────────────

function Prepare({ projectId, onPlan, onStarted, onOpen }: { projectId: string; onPlan: () => void; onStarted: (p: PublicationView) => void; onOpen: (id: string) => void }) {
  const [project, setProject] = useState<JiraProject | null>(null);
  const [choices, setChoices] = useState<Choices>({});
  const [pv, setPv] = useState<PublishPreview | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState<string | null>(null);
  const [ack, setAck] = useState(false);
  const [pdfFailed, setPdfFailed] = useState<string | null>(null);

  useEffect(() => {
    if (!project) return;
    let alive = true;
    setPv(null);
    setError(null);
    local.publishPreview(projectId, project.key, choices).then((x) => alive && setPv(x)).catch((e) => alive && setError((e as Error).message));
    return () => { alive = false; };
  }, [project, choices, projectId]);

  const publish = async (withoutPdf = false) => {
    if (!pv || !project || busy) return;
    setError(null);
    setPdfFailed(null);
    let designPdf: { key: string; size: number } | undefined;
    if (!withoutPdf) {
      try {
        designPdf = await uploadDesign(projectId, pv.design.version, setBusy);
      } catch (e) {
        setBusy(null);
        return setPdfFailed((e as Error).message);
      }
    }
    setBusy('Starting…');
    try {
      onStarted(await local.publishStart(projectId, { projectKey: project.key, choices, planVersion: pv.plan.version, designPdf, acknowledgeEarlier: ack }));
    } catch (e) {
      setError((e as Error).message);
      if ((e as LocalApiError).code === 'stale') setChoices({ ...choices });
    } finally {
      setBusy(null);
    }
  };

  const m = pv?.mapping;
  const blocked = !pv || !!pv.blockers.length || !!pv.existing || (!!pv.earlier.length && !ack);
  return (
    <>
      <header className="publish-head">
        <h1>Publish to Jira</h1>
        <p className="muted">Choose where the work items go and check the preview. Nothing is created until you confirm.</p>
      </header>
      <section className="card panel-card">
        <h3>1. Destination project</h3>
        <ProjectPicker projectId={projectId} value={project} onChange={(p) => { setProject(p); setChoices({}); setAck(false); }} disabled={!!busy} />
      </section>
      {project && !pv && !error && <section className="card panel-card"><div className="row"><Spinner /> <span>Reading the configuration of {project.name}…</span></div></section>}
      {error && <div className="callout critical" role="alert"><span>⚠️</span><div>{error}</div></div>}
      {pv && (
        <>
          <section className="card panel-card">
            <h3>2. What will be created</h3>
            <dl className="publish-facts">
              <div><dt>Jira site</dt><dd>{pv.site.replace(/^https?:\/\//, '') || 'This site'}</dd></div>
              <div><dt>Project</dt><dd>{pv.project.name} ({pv.project.key})</dd></div>
              <div><dt>System design</dt><dd>v{pv.design.version}, approved {ago(pv.design.approvedAt)}</dd></div>
              <div><dt>Engineering plan</dt><dd>v{pv.plan.version}, approved {ago(pv.plan.approvedAt)}{pv.plan.latest > pv.plan.version ? ` (newer draft v${pv.plan.latest} is not published)` : ''}</dd></div>
            </dl>
            <div className="publish-total"><b>{pv.total}</b> work items</div>
            <ul className="publish-counts">
              {pv.counts.map((c) => (
                <li key={c.kind}><WorkItemIcon type={iconOf(c.kind)} size={16} /><b>{c.count}</b> {c.kind === 'container' ? `added ${c.type}` : c.label}{c.kind !== 'container' && c.type.toLowerCase() !== c.label.toLowerCase().replace(/ies$/, 'y').replace(/s$/, '') ? <span className="faint"> as {c.type}</span> : null}</li>
              ))}
              {pv.links > 0 && <li><b>{pv.links}</b> dependency links</li>}
              {pv.storyPoints > 0 && <li><b>{pv.storyPoints}</b> story points</li>}
            </ul>
            {m && (
              <>
                <h4 className="publish-sub">Hierarchy in Jira</h4>
                <ol className="publish-chain">{m.chain.map((c, i) => <li key={i}>{c}</li>)}</ol>
                {m.notes.map((n) => <p key={n} className="muted small">{n}</p>)}
                <div className="publish-choices">
                  {m.initiativeOptions.length > 0 && (
                    <label className="small">Top level
                      <select className="select" value={m.initiative?.id ?? 'none'} disabled={!!busy} onChange={(e) => setChoices({ initiative: e.target.value })}>
                        {m.initiativeOptions.map((t) => <option key={t.id} value={t.id}>{t.name}</option>)}
                        <option value="none">Start at Epics</option>
                      </select>
                    </label>
                  )}
                  {Object.entries(m.levelOptions).filter(([, o]) => o.length > 1).map(([level, options]) => (
                    <label className="small" key={level}>Between {m.initiative?.name} and Epics
                      <select className="select" value={m.intermediates.find((t) => String(t.level) === level)?.id} disabled={!!busy} onChange={(e) => setChoices({ ...choices, levels: { ...choices.levels, [level]: e.target.value } })}>
                        {options.map((t) => <option key={t.id} value={t.id}>{t.name}</option>)}
                      </select>
                    </label>
                  ))}
                </div>
              </>
            )}
            <HierarchyPreview pv={pv} />
            <h4 className="publish-sub">Documents</h4>
            <ul className="publish-files">
              {pv.files.map((f) => <li key={f.id}><b>{f.label}</b> <span className="muted">{f.name}{f.size ? `, ${size(f.size)}` : ''}</span>{f.note && <span className="small publish-warn"> {f.note}</span>}</li>)}
            </ul>
            <p className="muted small">Attached to {m?.initiative ? `the ${m.initiative.name}` : 'the first Epic, because no Initiative is created'}.</p>
          </section>
          <section className="card panel-card">
            <h3>3. Checks</h3>
            <ul className="publish-checks">
              {pv.blockers.map((b) => <li key={b} className="bad"><span aria-hidden>✕</span><div>{b}</div></li>)}
              {pv.permissions.filter((p) => p.granted).length > 0 && <li className="ok"><span aria-hidden>✓</span><div>Your permissions: {pv.permissions.filter((p) => p.granted).map((p) => p.label.toLowerCase()).join(', ')}</div></li>}
              {!pv.blockers.length && <li className="ok"><span aria-hidden>✓</span><div>Work types, required fields and parents are valid</div></li>}
              {pv.warnings.map((w) => <li key={w} className="warn"><span aria-hidden>!</span><div>{w}</div></li>)}
              {pv.fallbacks.map((w) => <li key={w} className="info"><span aria-hidden>i</span><div>{w}</div></li>)}
              <li className="info"><span aria-hidden>i</span><div>Items are created unassigned. The suggested role is in each description. No sprints are created.</div></li>
            </ul>
            {pv.earlier.length > 0 && !pv.existing && (
              <label className="row small publish-ack"><input type="checkbox" checked={ack} onChange={(e) => setAck(e.target.checked)} /> <span>Plan v{pv.earlier.at(-1)!.planVersion} is already in {pv.project.key} ({pv.earlier.at(-1)!.created} items). Create a second, separate set for plan v{pv.plan.version}.</span></label>
            )}
            {pdfFailed && (
              <div className="callout warning"><span>⚠️</span><div><b>The design PDF could not be prepared.</b> {pdfFailed} Nothing has been created in Jira.
                <div className="row" style={{ marginTop: 8 }}><button className="btn sm primary" onClick={() => publish()}>Try again</button><button className="btn sm" onClick={() => publish(true)}>Publish without the PDF and attach it later</button></div>
              </div></div>
            )}
            <div className="publish-actions">
              {pv.existing
                ? <><span className="muted grow">Plan v{pv.plan.version} was already published to {pv.project.key} ({pv.existing.created} of {pv.existing.total} items).</span><button className="btn primary lg" onClick={() => onOpen(pv.existing!.id)}>View published work</button></>
                : <><button className="btn lg" onClick={onPlan} disabled={!!busy}>Back to plan</button><button className="btn primary lg" disabled={blocked || !!busy} onClick={() => publish()}>{busy ? <><Spinner /> {busy}</> : `Publish ${pv.total} work items to ${pv.project.key}`}</button></>}
            </div>
          </section>
        </>
      )}
    </>
  );
}

async function uploadDesign(projectId: string, version: number, status: (s: string) => void) {
  status('Preparing the design PDF…');
  const [view, rec] = await Promise.all([local.project(projectId), local.version(projectId, version)]);
  const approval = view.approvals.find((a) => a.version === version);
  if (!approval) throw new Error('This design version is not approved.');
  const { designPdf } = await import('../designDocument');
  const f = await designPdf({ title: view.project.title, prdFileName: view.project.prd.fileName, version: rec, approval, model: 'GroqCloud openai/gpt-oss-120b', onProgress: (d, t) => status(`Preparing the design PDF… ${d} of ${t} sections`) });
  status('Uploading the design PDF…');
  return uploadHosted(f.blob);
}

function ProjectPicker({ projectId, value, onChange, disabled }: { projectId: string; value: JiraProject | null; onChange: (p: JiraProject | null) => void; disabled?: boolean }) {
  const [q, setQ] = useState('');
  const [r, setR] = useState<{ projects: JiraProject[]; total: number } | null>(null);
  const [err, setErr] = useState<string | null>(null);
  useEffect(() => {
    if (value) return;
    let alive = true;
    const t = setTimeout(() => local.jiraProjects(projectId, q).then((x) => { if (alive) { setR(x); setErr(null); } }).catch((e) => alive && setErr((e as Error).message)), q ? 300 : 0);
    return () => { alive = false; clearTimeout(t); };
  }, [q, projectId, value]);
  if (value)
    return (
      <div className="publish-picked"><span className="publish-key">{value.key}</span><span className="grow"><b>{value.name}</b> <span className="faint small">{value.type}, {value.managed}</span></span><button className="btn sm" disabled={disabled} onClick={() => onChange(null)}>Change</button></div>
    );
  return (
    <div>
      <input className="input" type="search" autoFocus placeholder="Search projects by name or key" aria-label="Search Jira projects" value={q} onChange={(e) => setQ(e.target.value)} />
      {err && <div className="callout critical" style={{ marginTop: 10 }}><span>⚠️</span><div>{err}</div></div>}
      {!r && !err && <div className="row small muted" style={{ marginTop: 10 }}><Spinner /> Loading projects…</div>}
      {r && (
        <ul className="publish-projects" role="listbox" aria-label="Jira projects">
          {r.projects.map((p) => (
            <li key={p.id} role="option" aria-selected={false}><button onClick={() => onChange(p)}><span className="publish-key">{p.key}</span><span className="grow">{p.name}</span><span className="faint small">{p.type}, {p.managed}</span></button></li>
          ))}
          {!r.projects.length && <li className="muted small" style={{ padding: 10 }}>{q ? `No project matches “${q}”.` : 'There is no project in which you can create work items.'}</li>}
          {r.total > r.projects.length && <li className="faint small" style={{ padding: 10 }}>{r.total - r.projects.length} more. Search to narrow the list.</li>}
        </ul>
      )}
    </div>
  );
}

function HierarchyPreview({ pv }: { pv: PublishPreview }) {
  const [open, setOpen] = useState(false);
  const depth = useMemo(() => {
    const d = new Map<string, number>();
    for (const i of pv.items) d.set(i.ref, (d.get(i.parent ?? i.relatedParent ?? '') ?? -1) + 1);
    return d;
  }, [pv.items]);
  const rows = useMemo(() => {
    const kids = new Map<string, typeof pv.items>();
    for (const i of pv.items) { const k = i.parent ?? i.relatedParent ?? ''; kids.set(k, [...(kids.get(k) ?? []), i]); }
    const out: typeof pv.items = [];
    const walk = (k: string) => (kids.get(k) ?? []).forEach((i) => { out.push(i); walk(i.ref); });
    walk('');
    return out;
  }, [pv.items]);
  const shown = open ? rows : rows.filter((i) => ['initiative', 'container', 'epic'].includes(i.kind)).slice(0, 14);
  if (!rows.length) return null;
  return (
    <div className="publish-tree">
      {shown.map((i) => (
        <div key={i.ref} style={{ paddingLeft: (depth.get(i.ref) ?? 0) * 18 }}><WorkItemIcon type={iconOf(i.kind)} size={14} /><span className="publish-type">{i.typeName}</span><span className="ellipsis">{i.title}</span>{i.kind === 'container' ? <span className="chip info">added</span> : <span className="faint small">{i.ref}</span>}</div>
      ))}
      <button className="linklike small" onClick={() => setOpen(!open)}>{open ? 'Show less' : `Show all ${rows.length} items`}</button>
    </div>
  );
}

// ───────────────────────── Progress and result ─────────────────────────

function Progress({ projectId, pub, setPub, onPlan, onAnother }: { projectId: string; pub: PublicationView; setPub: (p: PublicationView) => void; onPlan: () => void; onAnother: () => void }) {
  const [busy, setBusy] = useState<string | null>(null);
  const [net, setNet] = useState<string | null>(null);
  const toast = useToast();
  const running = pub.status === 'running';
  const alive = useRef(true);
  useEffect(() => { alive.current = true; return () => { alive.current = false; }; }, []);

  // One step at a time; the next one starts when the previous answer has arrived.
  useEffect(() => {
    if (!running) return;
    let stop = false;
    let fails = 0;
    const loop = async () => {
      while (!stop && alive.current) {
        let wait = 200;
        try {
          const p = await local.publishStep(projectId, pub.id);
          if (stop) return;
          fails = 0;
          setNet(null);
          setPub(p);
          if (p.status !== 'running') return;
          if (p.waitSeconds > 0) wait = Math.min(p.waitSeconds, 10) * 1000;
        } catch (e) {
          setNet((e as Error).message);
          wait = Math.min(15_000, 2000 * 2 ** fails++);
        }
        await new Promise((r) => setTimeout(r, wait));
      }
    };
    loop();
    return () => { stop = true; };
  }, [running, pub.id, projectId]); // eslint-disable-line react-hooks/exhaustive-deps

  const resume = async () => {
    try {
      const f = pub.files.find((x) => x.id === 'design');
      const pdf = f && f.status === 'failed' && !f.available ? await uploadDesign(projectId, pub.designVersion, setBusy) : undefined;
      setBusy('Resuming…');
      setPub(await local.publishResume(projectId, pub.id, pdf));
    } catch (e) {
      toast((e as Error).message, 'error');
    } finally {
      setBusy(null);
    }
  };

  const total = pub.items.length;
  const top = pub.items.find((i) => i.kind === 'initiative' && i.key) ?? pub.items.find((i) => i.key);
  const link = (key: string) => `${pub.site}/browse/${key}`;
  const project = `${pub.site}/browse/${pub.jira.key}`;
  const backlog = pub.board ? `${pub.site}/jira/software/${pub.jira.managed === 'company-managed' ? 'c/' : ''}projects/${pub.jira.key}/boards/${pub.board.id}/backlog` : null;
  const missingDocs = pub.files.filter((f) => f.status === 'unavailable' || f.status === 'skipped');
  const failures = [...pub.items.filter((i) => i.status === 'failed').map((i) => `${i.ref} ${i.title}: ${i.error ?? ''}`), ...pub.links.filter((l) => l.status === 'failed').map((l) => `Link ${l.from} → ${l.to}: ${l.error ?? ''}`), ...pub.files.filter((f) => f.status === 'failed').map((f) => `${f.name}: ${f.note ?? ''}`)];
  return (
    <>
      <header className="publish-head">
        <h1>{running ? `Publishing to ${pub.jira.name}` : pub.status === 'complete' ? `Published to ${pub.jira.name}` : 'Publishing is not finished'}</h1>
        <p className="muted">{running ? 'Keep this page open. If you close it, publishing pauses and continues when you come back.' : pub.status === 'complete' ? `${total} work items from engineering plan v${pub.planVersion} are in ${pub.jira.key}${missingDocs.length ? `. Not attached: ${missingDocs.map((f) => f.label.toLowerCase()).join(', ')}.` : '.'}` : `${pub.created} of ${total} work items are in ${pub.jira.key}. They are kept; resuming adds only what is missing.`}</p>
      </header>
      <section className="card panel-card" aria-live="polite">
        <div className="progress"><div style={{ width: `${Math.round((100 * pub.created) / Math.max(1, total))}%` }} /></div>
        <div className="small muted" style={{ marginTop: 6 }}>{pub.created} of {total} work items created</div>
        {pub.waitReason && running && <div className="callout assumption" style={{ marginTop: 10 }}><span>⏳</span><div>{pub.waitReason}{pub.waitSeconds ? ` Continuing in ${pub.waitSeconds} s.` : ''}</div></div>}
        {net && running && <div className="callout warning" style={{ marginTop: 10 }}><span>⚠️</span><div>{net} Trying again; nothing is created twice.</div></div>}
        <ol className="stage-list">
          {pub.stages.map((s) => (
            <li key={s.id} className={`stage ${s.status}`}>
              <span className="ico">{s.status === 'done' ? '✓' : s.status === 'running' ? <Spinner /> : s.status === 'failed' ? '✕' : '○'}</span>
              <span className="grow"><b>{s.label}</b></span>
              <span className="faint small">{s.done} of {s.total}{s.failed ? `, ${s.failed} failed` : ''}</span>
            </li>
          ))}
        </ol>
        {pub.status === 'partial' && (
          <div className="callout warning" style={{ marginTop: 12 }}>
            <span>⚠️</span>
            <div>{pub.problem ?? 'Some work was not published.'}
              {failures.length > 0 && <details><summary className="small">What went wrong ({failures.length})</summary><ul className="small">{failures.slice(0, 40).map((f) => <li key={f}>{f}</li>)}</ul></details>}
              <div className="row" style={{ marginTop: 8 }}><button className="btn primary sm" onClick={resume} disabled={!!busy}>{busy ? <><Spinner /> {busy}</> : 'Resume Publishing'}</button></div>
            </div>
          </div>
        )}
        {!running && pub.created > 0 && (
          <div className="publish-actions left">
            {top?.key && <button className="btn primary" onClick={() => openJira(link(top.key!))}>Open {top.typeName} {top.key}</button>}
            {backlog && <button className="btn" onClick={() => openJira(backlog)}>Open Jira Backlog</button>}
            <button className="btn" onClick={() => openJira(`${pub.site}/issues/?jql=${encodeURIComponent(`project = "${pub.jira.key}" AND labels = "${pub.label}" ORDER BY key ASC`)}`)}>View Published Work Items</button>
            <button className="btn" onClick={() => openJira(project)}>Open project</button>
          </div>
        )}
      </section>
      {!running && (
        <section className="card panel-card">
          <h3>Details</h3>
          <dl className="publish-facts">
            <div><dt>Hierarchy</dt><dd>{pub.mapping.chain.join(' → ')}</dd></div>
            <div><dt>Documents</dt><dd>{pub.files.map((f) => `${f.label}: ${f.status === 'attached' ? 'attached' : f.note ?? f.status}`).join('; ')}</dd></div>
            <div><dt>Dependency links</dt><dd>{pub.links.filter((l) => l.status === 'linked').length} of {pub.links.length}</dd></div>
            <div><dt>Plan and design</dt><dd>Plan v{pub.planVersion}, design v{pub.designVersion}</dd></div>
            {pub.fallbacks.length > 0 && <div><dt>Written in descriptions</dt><dd>{pub.fallbacks.join(' ')}</dd></div>}
          </dl>
        </section>
      )}
      <section className="card panel-card">
        <h3>Work items</h3>
        <div className="publish-items">
          {pub.items.map((i) => (
            <div key={i.ref}><WorkItemIcon type={iconOf(i.kind)} size={14} /><span className="publish-ref">{i.ref}</span>{i.key ? <button className="linklike publish-jira" onClick={() => openJira(link(i.key!))}>{i.key}</button> : <span className={`publish-jira faint ${i.status === 'failed' ? 'publish-warn' : ''}`}>{i.status === 'failed' ? 'failed' : 'waiting'}</span>}<span className="ellipsis grow">{i.title}</span></div>
          ))}
        </div>
      </section>
      <div className="publish-actions"><button className="btn" onClick={onPlan}>Back to plan</button>{!running && <button className="btn" onClick={onAnother}>Publish to another project</button>}</div>
    </>
  );
}
