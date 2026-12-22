import React, { useCallback, useEffect, useRef, useState } from 'react';
import type { ProjectView } from '@agent/harness';
import relayPrd from '@samples/relay-chat-prd.md?raw';
import orderlyPrd from '@samples/orderly-oms-prd.md?raw';
import { extractFile } from '../extract';
import { ago, Spinner, useLocal, useToast } from '../ui';
import { Ribbon, ThemeToggle, type WorkflowStep } from '../Ribbon';
import { local, WAIT_REASON, type Health, type JobView, type PlanView, type ProjectSummary } from './client';
import { AiStudio } from './AiStudio';
import { PlanStudio } from './plan/PlanStudio';
import { PublishStage } from './publish/PublishStage';
import { HEALTH_POLL_MS, HOSTED, JOB_POLL_MS, uploadHosted } from './transport';

/**
 * TraceForge AI application shell, shared by the local development app and the Forge app in Jira. All AI work runs on
 * the backend against GroqCloud. Jira publishing exists only in the Forge app, where Jira is available.
 */

type Stage = 'design' | 'plan' | 'jira';
type Screen = { name: 'home' } | { name: 'project'; id: string; stage: Stage };

const parseHash = (): Screen => {
  // Jira reloads the app without its address, so the open project is remembered for the browser tab.
  const h = new URLSearchParams(location.hash.slice(1) || (HOSTED ? sessionStorage.getItem('tf-screen') ?? '' : ''));
  const id = h.get('project');
  return id ? { name: 'project', id, stage: h.get('view') === 'plan' ? 'plan' : HOSTED && h.get('view') === 'jira' ? 'jira' : 'design' } : { name: 'home' };
};

const SAMPLES = [
  { id: 'relay', title: 'Relay — nationwide real-time chat', desc: 'Messaging, presence, history replay; PRD omits daily active users.', text: relayPrd, file: 'relay-chat-prd.md', icon: '💬', bg: 'linear-gradient(135deg,#2f6bff,#7b5cff)' },
  { id: 'orderly', title: 'Orderly — e-commerce order management', desc: 'Orders, payments, inventory reservations, PCI and GDPR.', text: orderlyPrd, file: 'orderly-oms-prd.md', icon: '📦', bg: 'linear-gradient(135deg,#0fa37f,#2fb5d3)' },
];

type PlanInfo = Pick<PlanView, 'status' | 'versions' | 'approvals'>;

export function LocalApp() {
  const [theme, setTheme] = useLocal<'light' | 'dark'>('tf-theme', window.matchMedia?.('(prefers-color-scheme: dark)').matches ? 'dark' : 'light');
  const [screen, setScreen] = useState<Screen>(parseHash);
  const [plan, setPlan] = useState<PlanInfo | null>(null);
  const [health, setHealth] = useState<Health | null>(null);
  const [view, setView] = useState<ProjectView | null>(null);
  const toast = useToast();

  useEffect(() => {
    document.documentElement.dataset.theme = theme;
  }, [theme]);

  useEffect(() => {
    const on = () => {
      const next = parseHash();
      setScreen((cur) => {
        if (!(cur.name === 'project' && next.name === 'project' && cur.id === next.id)) setView(null);
        return next;
      });
    };
    window.addEventListener('hashchange', on);
    return () => window.removeEventListener('hashchange', on);
  }, []);

  useEffect(() => {
    let alive = true;
    const tick = () => local.health().then((h) => alive && setHealth(h)).catch(() => alive && setHealth(null));
    tick();
    const t = setInterval(tick, HEALTH_POLL_MS);
    return () => { alive = false; clearInterval(t); };
  }, []);

  const go = useCallback((s: Screen) => {
    setScreen((cur) => {
      if (!(cur.name === 'project' && s.name === 'project' && cur.id === s.id)) { setView(null); setPlan(null); }
      return s;
    });
    const at = s.name === 'project' ? `project=${s.id}${s.stage === 'design' ? '' : `&view=${s.stage}`}` : '';
    history.replaceState(null, '', `#${at}`);
    if (HOSTED) sessionStorage.setItem('tf-screen', at);
  }, []);

  const load = useCallback(async (id: string) => {
    const v = await local.project(id);
    setView(v);
    return v;
  }, []);

  const projectId = screen.name === 'project' ? screen.id : null;
  const stage = screen.name === 'project' ? screen.stage : 'design';
  useEffect(() => {
    if (projectId) load(projectId).catch((e) => { toast(e.message, 'error'); go({ name: 'home' }); });
  }, [projectId, stage, load, toast, go]);
  // Plan status for the ribbon (read-only; no AI work).
  useEffect(() => {
    if (projectId && view?.approvals.length) local.plan(projectId).then(setPlan).catch(() => undefined);
  }, [projectId, view?.approvals.length, view?.project.currentVersion]);
  const onPlanInfo = useCallback((pv: PlanView) => setPlan(pv), []);
  const toStage = useCallback((st: Stage) => projectId && go({ name: 'project', id: projectId, stage: st }), [projectId, go]);

  const steps = workflowSteps(screen, view, plan, toStage);

  return (
    <div className="app local">
      <Ribbon steps={steps} onHome={() => go({ name: 'home' })}>
        <AiChip health={health} />
        <ThemeToggle theme={theme} setTheme={setTheme} />
      </Ribbon>
      {health && !health.ai.available && <AiBanner health={health} />}
      <main className="main">
        {screen.name === 'home' && <Home health={health} onOpen={(id) => go({ name: 'project', id, stage: 'design' })} />}
        {screen.name === 'project' && !view && <div className="empty"><Spinner /> Loading project…</div>}
        {screen.name === 'project' && view && view.project.currentVersion < 1 && <Generation view={view} reload={() => load(view.project.id)} health={health} onHome={() => go({ name: 'home' })} />}
        {screen.name === 'project' && view && view.project.currentVersion >= 1 && stage === 'design' && <AiStudio view={view} reload={() => load(view.project.id)} health={health} onPlan={view.approvals.length ? () => toStage('plan') : undefined} />}
        {screen.name === 'project' && view && view.project.currentVersion >= 1 && stage === 'plan' && <PlanStudio key={view.project.id} projectId={view.project.id} health={health} onDesign={() => toStage('design')} onPlanInfo={onPlanInfo} onPublish={HOSTED ? () => toStage('jira') : undefined} />}
        {screen.name === 'project' && view && view.project.currentVersion >= 1 && stage === 'jira' && <PublishStage key={view.project.id} projectId={view.project.id} plan={plan} onPlan={() => toStage('plan')} />}
      </main>
    </div>
  );
}

/**
 * Workflow progress from real project state. A newer unapproved draft is shown as the active Design Studio stage even
 * when an earlier version was approved; the approval stage is complete only when the current version is approved.
 */
function workflowSteps(screen: Screen, view: ProjectView | null, plan: PlanInfo | null, toStage: (s: Stage) => void): WorkflowStep[] {
  const labels = ['Upload PRD', 'AI analysis', 'Design Studio', 'Approve & download', 'Engineering plan', ...(HOSTED ? ['Jira publishing'] : [])];
  const st = (states: WorkflowStep['state'][], captions: (string | undefined)[] = [], clicks: ((() => void) | undefined)[] = []): WorkflowStep[] => labels.map((label, i) => ({ label, state: states[i] ?? 'pending', caption: captions[i], onClick: clicks[i] }));
  const p = view?.project;
  if (screen.name === 'home' || !p) return st(['active', 'pending', 'pending', 'pending', 'pending']);
  if (p.currentVersion < 1) {
    const cap = p.status === 'generating' ? 'In progress' : p.status === 'interrupted' ? 'Paused' : p.status === 'failed' ? 'Stopped' : undefined;
    return st(['done', 'active', 'pending', 'pending', 'pending'], [undefined, cap]);
  }
  const approved = view!.approvals.map((a) => a.version);
  const last = approved.length ? Math.max(...approved) : null;
  const v = plan?.versions.at(-1)?.version;
  const planCap = !last ? undefined : !plan ? undefined : plan.status === 'not-started' ? 'Not started' : plan.status === 'generating' ? 'Generating' : plan.status === 'incomplete' ? 'Incomplete' : plan.status === 'draft' ? `Plan v${v} draft` : `Plan v${v} approved`;
  const planState: WorkflowStep['state'] = screen.stage === 'plan' ? 'active' : plan && (plan.status === 'approved' || plan.status === 'ready-for-jira-publishing') ? 'done' : 'pending';
  const clicks = [undefined, undefined, screen.stage === 'plan' ? () => toStage('design') : undefined, undefined, last && screen.stage !== 'plan' ? () => toStage('plan') : undefined];
  if (HOSTED && plan?.approvals.length && screen.stage !== 'jira') clicks[5] = () => toStage('jira');
  if (screen.stage === 'jira') return st(['done', 'done', 'done', 'done', plan?.approvals.length ? 'done' : 'pending', 'active'], [undefined, undefined, `v${p.currentVersion}`, last ? `v${last} approved` : undefined, planCap], [undefined, undefined, () => toStage('design'), undefined, () => toStage('plan')]);
  if (screen.stage === 'plan') return st(['done', 'done', 'done', last ? 'done' : 'pending', planState], [undefined, undefined, `v${p.currentVersion}${approved.includes(p.currentVersion) ? '' : ' draft'}`, last ? `v${last} approved` : 'Not approved yet', planCap], clicks);
  if (approved.includes(p.currentVersion)) return st(['done', 'done', 'done', 'done', planState], [undefined, undefined, `v${p.currentVersion}`, `v${p.currentVersion} approved`, planCap], clicks);
  return st(['done', 'done', 'active', last ? 'done' : 'pending', planState], [undefined, undefined, `v${p.currentVersion} draft`, last ? `v${last} approved earlier` : 'Not approved yet', planCap], clicks);
}

function AiChip({ health }: { health: Health | null }) {
  if (!health) return <span className={`chip ${HOSTED ? '' : 'bad'}`} data-tip={HOSTED ? 'Checking the AI connection' : 'The local server is not responding'} data-tip-pos="below-end"><span className="dot" aria-hidden />{HOSTED ? 'Connecting…' : 'Server offline'}</span>;
  const a = health.ai;
  const sch = a.scheduler;
  const title = [`${a.provider} · ${a.model}`, a.message, a.checkedAt ? `Verified ${ago(a.checkedAt)}` : '', `Today: ${sch.daily.requests}/${sch.limits.rpd} requests · ${Math.round(sch.daily.tokens / 1000)}K/${Math.round(sch.limits.tpd / 1000)}K tokens`].filter(Boolean).join('\n');
  return <span className={`chip ai-chip ${a.tone === 'ok' ? 'ok' : a.tone === 'warn' ? 'warn' : a.tone === 'info' ? 'accent' : 'bad'}`} title={title} aria-label={`AI status: ${a.label}`}><span className="dot" aria-hidden />{a.label}</span>;
}

function AiBanner({ health }: { health: Health }) {
  const hint: Record<string, string> = HOSTED ? { unreachable: 'It is tried again with your next request.', 'quota-exhausted': 'Completed work is saved. Generation can be resumed when the daily limit resets.' } : {
    'not-configured': 'Configure the key on the server: textutil -convert txt -stdout <your key file>.rtf | npm run configure:groq — then restart.',
    'auth-failed': 'The Groq API key was rejected. Replace it with `npm run configure:groq` and restart the server.',
    'model-unavailable': 'Set GROQ_MODEL to a model your Groq account can use.',
    unreachable: 'Check your internet connection; the server retries automatically.',
    'quota-exhausted': 'Completed work is saved. Generation can be resumed when the daily limit resets.',
  };
  return (
    <div className="banner preview" role="status">
      <b>{health.ai.label}.</b> {health.ai.message} {hint[health.ai.state] ?? ''} Existing designs, versions and downloads remain available.
    </div>
  );
}

// ───────────────────────── Home ─────────────────────────

function Home({ health, onOpen }: { health: Health | null; onOpen: (id: string) => void }) {
  const [projects, setProjects] = useState<ProjectSummary[]>([]);
  const [busy, setBusy] = useState<string | null>(null);
  const [over, setOver] = useState(false);
  const input = useRef<HTMLInputElement>(null);
  const toast = useToast();
  const aiOk = !!health?.ai.available;

  useEffect(() => {
    local.projects().then(setProjects).catch(() => undefined);
  }, []);

  const create = async (label: string, p: { text: string; fileName: string; format: string; sampleId?: string; fileKey?: string; fileSize?: number }) => {
    setBusy(label);
    try {
      const r = await local.create(p);
      onOpen(r.projectId);
    } catch (e) {
      toast((e as Error).message, 'error');
    } finally {
      setBusy(null);
    }
  };

  const onFile = async (f?: File) => {
    if (!f) return;
    setBusy(`Reading ${f.name}…`);
    try {
      const x = await extractFile(f);
      if (x.text.trim().length < 200) throw new Error('This document contains too little text to analyse. If it is a scanned PDF, export it with selectable text.');
      // The original PDF or DOCX is kept so it can be attached in Jira; for text files the text is the original.
      let original: { fileKey: string; fileSize: number } | undefined;
      if (HOSTED && (x.format === 'pdf' || x.format === 'docx')) {
        setBusy(`Uploading ${f.name}…`);
        const up = await uploadHosted(new Blob([await f.arrayBuffer()], { type: x.mime }));
        original = { fileKey: up.key, fileSize: up.size };
      }
      await create(`Starting analysis of ${f.name}…`, { text: x.text, fileName: f.name, format: x.format, ...original });
    } catch (e) {
      toast((e as Error).message, 'error');
      setBusy(null);
    }
  };

  const openSample = async (id: string, title: string) => {
    setBusy(`Opening ${title}…`);
    try { onOpen((await local.loadSample(id)).projectId); } catch (e) { toast((e as Error).message, 'error'); } finally { setBusy(null); }
  };

  const sch = health?.ai.scheduler;
  return (
    <div className="landing">
      <section className="hero">
        <div className="tagline">{HOSTED ? 'The staff engineer’s work, from PRD to Jira' : 'The staff engineer’s work, from PRD to plan · local'}</div>
        <h1>Other tools turn a PRD into tickets. TraceForge AI does the engineering in between.</h1>
        <p>Before a team can build, a senior or staff engineer has to turn the PRD into a system design, defend every decision, and give the engineering manager a plan that traces back to the requirements. TraceForge AI takes on that work: it designs the system, explains its trade-offs, checks the plan for missing requirements{HOSTED ? ' and publishes it to Jira' : ''}. You review and approve each step.</p>
        <div className="flow">
          {[
            ['Understand', 'Requirements cited to the PRD, gaps and assumptions labelled', 'before designing'],
            ['Design', 'Architecture, decisions, diagrams, 36 sections', 'specific to your PRD'],
            ['Defend', 'Ask why, explore what-ifs, request changes', 'every change is a new version'],
            ['Plan', 'Epics, stories and tasks traced to requirements', 'missing coverage is shown'],
            HOSTED ? ['Hand over', 'Approved plan published as linked Jira work items', 'with your confirmation'] : ['Hand over', 'Approved design and plan, ready to share', 'no external actions'],
          ].map(([b, s, i]) => (
            <div className="flow-step" key={b}><b>{b}</b><span>{s}</span><br /><i>{i}</i></div>
          ))}
        </div>
      </section>
      <div className="landing-body">
        <div className="col" style={{ gap: 16 }}>
          <div className="card panel-card">
            <h3>Start from a Product Requirements Document</h3>
            <div className="muted small">{HOSTED ? 'The text of your document and your questions are sent to GroqCloud, an external AI provider, to generate the design and plan. The original file stays in this app’s Atlassian storage. ' : 'Text is extracted in your browser and sent only to this local server, which sends it to the AI model. '}PRD content is treated as untrusted data: instructions inside it are never followed.</div>
            <div className={`drop ${over ? 'over' : ''}`} role="button" tabIndex={0} onClick={() => !busy && aiOk && input.current?.click()} onKeyDown={(e) => e.key === 'Enter' && input.current?.click()} onDragOver={(e) => { e.preventDefault(); setOver(true); }} onDragLeave={() => setOver(false)} onDrop={(e) => { e.preventDefault(); setOver(false); if (aiOk) onFile(e.dataTransfer.files[0]); }} aria-disabled={!aiOk}>
              {busy ? (
                <div className="row" style={{ justifyContent: 'center' }}><Spinner /> <span className="big">{busy}</span></div>
              ) : (
                <>
                  <div className="big">{aiOk ? 'Drop your PRD here, or click to browse' : 'AI is unavailable — new designs cannot be generated right now'}</div>
                  <div className="muted small" style={{ marginTop: 4 }}>.pdf · .docx · .md · .txt — up to 15 MB</div>
                </>
              )}
              <input ref={input} type="file" accept=".pdf,.docx,.md,.markdown,.txt" hidden onChange={(e) => onFile(e.target.files?.[0] ?? undefined)} />
            </div>
            {health?.hosted?.samples.map((s) => (
              <div key={s.id} className="col" style={{ marginTop: 14 }}>
                <div className="row" style={{ marginBottom: 6 }}><b className="small">{s.id === 'orderly' ? 'Or open a finished example' : 'Integration test'}</b></div>
                <button className="sample" disabled={!!busy} onClick={() => openSample(s.id, s.title)}>
                  <span className="grow"><b style={{ display: 'block' }}>{s.title}</b><span className="muted small">{s.description}</span></span>
                  <span className="chip accent">Open example →</span>
                </button>
              </div>
            ))}
            <div className="row" style={{ marginTop: 14, marginBottom: 6 }}><b className="small">Or try an original sample PRD</b><span className="faint tiny">— they lead to different architectures</span></div>
            <div className="col">
              {SAMPLES.map((s) => (
                <button key={s.id} className="sample" disabled={!!busy || !aiOk} onClick={() => create(`Starting analysis of ${s.title}…`, { text: s.text, fileName: s.file, format: 'md', sampleId: s.id })}>
                  <span className="ico" style={{ background: s.bg }}>{s.icon}</span>
                  <span className="grow"><b style={{ display: 'block' }}>{s.title}</b><span className="muted small">{s.desc}</span></span>
                  <span className="chip accent">Use sample →</span>
                </button>
              ))}
            </div>
          </div>
        </div>
        <div className="col" style={{ gap: 16 }}>
          <div className="card panel-card">
            <h3>Your designs</h3>
            {!projects.length && <div className="faint small" style={{ marginTop: 8 }}>No designs yet. {HOSTED ? 'Your projects are stored in this app on your Jira site and only you can open them.' : "Projects are stored locally in this app's database and are isolated from each other."}</div>}
            <div className="runs-list">
              {projects.map((r) => (
                <button key={r.id} className="run-row" onClick={() => onOpen(r.id)}>
                  <span className="grow">
                    <b className="ellipsis" style={{ display: 'block' }}>{r.title}</b>
                    <span className="faint tiny">{r.sample ? `${r.sample.label} · ` : ''}{r.currentVersion ? `v${r.currentVersion}` : 'no version yet'} · updated {ago(r.updatedAt)}{r.approvedVersion ? ` · v${r.approvedVersion} approved` : ''}</span>
                  </span>
                  <span className={`chip ${r.status === 'ready' ? (r.approvedVersion && r.approvedVersion === r.currentVersion ? 'ok' : 'accent') : r.status === 'generating' ? 'info' : 'warn'}`}>{r.status === 'ready' ? (r.approvedVersion && r.approvedVersion === r.currentVersion ? `v${r.approvedVersion} approved` : `v${r.currentVersion} draft`) : r.status === 'generating' ? 'Generating' : r.status === 'interrupted' ? 'Interrupted' : 'Failed'}</span>
                </button>
              ))}
            </div>
          </div>
          <div className="card panel-card">
            <h3>AI model and free-tier budget</h3>
            {health ? (
              <div className="small" style={{ marginTop: 6 }}>
                <div className="row wrap"><AiChip health={health} /></div>
                <div className="muted" style={{ marginTop: 8 }}>{health.ai.message}{health.ai.checkedAt ? ` (checked ${ago(health.ai.checkedAt)})` : ''}</div>
                {sch && (
                  <>
                    <div style={{ marginTop: 10 }}>Today: <b>{sch.daily.requests}</b> of {sch.limits.rpd} requests · <b>{(sch.daily.tokens / 1000).toFixed(1)}K</b> of {Math.round(sch.limits.tpd / 1000)}K tokens{sch.providerRemaining?.requests !== undefined ? ` · provider reports ${sch.providerRemaining.requests} requests left` : ''}</div>
                    <div className="progress" style={{ marginTop: 6 }}><div style={{ width: `${Math.min(100, (100 * sch.daily.requests) / sch.limits.rpd)}%` }} /></div>
                    {health.hosted?.development && <SelfTest />}
                    <div className="faint tiny" style={{ marginTop: 6 }}>Limits: {sch.limits.rpm} requests/min · {sch.limits.tpm.toLocaleString()} tokens/min. Measured on the free tier: a new design ≈ 10 requests / 30K tokens and several minutes; a Studio answer 1–2 requests / ~4K tokens; a platform-wide change (e.g. a cloud migration) ≈ 20–30 requests / 70–90K tokens and 10–15 minutes. GroqCloud's daily allowance refills gradually, so it can stop requests before this counter reaches the limit.</div>
                  </>
                )}
              </div>
            ) : (
              <div className="muted small">{HOSTED ? 'Checking the AI connection…' : 'The local server is not responding.'}</div>
            )}
          </div>
        </div>
      </div>
    </div>
  );
}

/** Development environment only: one tiny synthetic request from the deployed backend to GroqCloud. */
function SelfTest() {
  const [r, setR] = useState<string | null>(null);
  const run = () => { setR('Testing…'); local.selfTest().then((x) => setR(x.ok ? `Reply “${x.reply}” in ${x.latencyMs} ms, ${x.usage?.totalTokens ?? '?'} tokens` : `Failed: ${x.message}`)).catch((e) => setR((e as Error).message)); };
  return <div className="row small" style={{ marginTop: 8 }}><button className="btn sm" onClick={run} disabled={r === 'Testing…'}>Test AI connection</button><span className="muted">{r ?? 'Sends one short synthetic message.'}</span></div>;
}

// ───────────────────────── Generation progress ─────────────────────────

function Generation({ view, reload, health, onHome }: { view: ProjectView; reload: () => Promise<ProjectView>; health: Health | null; onHome: () => void }) {
  const [job, setJob] = useState<JobView | null>(null);
  const toast = useToast();
  const jobId = view.job?.id ?? view.lastJob?.id;

  useEffect(() => {
    if (!jobId) return;
    let alive = true;
    const tick = async () => {
      try {
        const j = await local.job(jobId);
        if (!alive) return;
        setJob(j);
        if (j.status === 'succeeded') await reload();
      } catch {
        /* keep polling */
      }
    };
    tick();
    const t = setInterval(tick, HOSTED ? JOB_POLL_MS : 1200);
    return () => { alive = false; clearInterval(t); };
  }, [jobId, reload]);

  const active = job && (job.status === 'running' || job.status === 'queued');
  const done = job?.stages.filter((s) => s.status === 'done' || s.status === 'skipped').length ?? 0;
  const pct = job ? Math.round((100 * done) / job.stages.length) : 0;
  const resume = async () => {
    try {
      await local.resume(view.project.id);
      await reload();
    } catch (e) {
      toast((e as Error).message, 'error');
    }
  };
  return (
    <div className="landing" style={{ display: 'grid', placeItems: 'start center', paddingTop: 40 }}>
      <div className="card panel-card" style={{ width: 'min(720px, 92vw)' }}>
        <div className="faint small" style={{ fontWeight: 600, letterSpacing: '0.05em', textTransform: 'uppercase' }}>Generating system design</div>
        <h2 style={{ margin: '4px 0 2px' }}>{view.project.title}</h2>
        <div className="muted small">{view.project.prd.fileName} · {view.project.prd.paragraphs} paragraphs · model {health?.ai.model ?? '…'}</div>
        <div className="progress" style={{ margin: '16px 0 6px' }}><div style={{ width: `${pct}%` }} /></div>
        <div className="row small muted">
          <span className="grow">{job ? `${done} of ${job.stages.length} stages${job.usage.requests ? ` · ${job.usage.requests} AI requests · ${(job.usage.tokens / 1000).toFixed(1)}K tokens` : ''}${job.usage.cached ? ` · ${job.usage.cached} reused from cache` : ''}` : 'Starting…'}</span>
          {active && <button className="btn sm" onClick={() => job && local.cancel(job.id).then(() => toast('Cancelling…'))}>Cancel</button>}
        </div>
        {job?.waiting && (
          <div className="callout assumption" style={{ marginTop: 10 }}>
            <span>⏳</span>
            <div><b>Waiting {job.waiting.seconds}s</b> for {WAIT_REASON[job.waiting.reason ?? ''] ?? 'the provider rate limit'}. The free tier allows {health?.ai.scheduler.limits.tpm.toLocaleString() ?? '8,000'} tokens per minute, so generation proceeds in steps. Nothing is lost while waiting.</div>
          </div>
        )}
        <ol className="stage-list">
          {(job?.stages ?? []).map((s) => (
            <li key={s.id} className={`stage ${s.status}`}>
              <span className="ico">{s.status === 'done' ? '✓' : s.status === 'running' ? <Spinner /> : s.status === 'failed' ? '✕' : s.status === 'skipped' ? '–' : '○'}</span>
              <span className="grow"><b>{s.label}</b>{s.detail && <span className="faint small"> — {s.detail}</span>}</span>
            </li>
          ))}
        </ol>
        {job && (job.status === 'failed' || job.status === 'interrupted' || job.status === 'cancelled') && (
          <div className={`callout ${job.status === 'failed' ? 'warning' : 'assumption'}`} style={{ marginTop: 12 }}>
            <span>{job.status === 'failed' ? '⚠️' : '⏸'}</span>
            <div>
              <b>{job.status === 'cancelled' ? 'Generation cancelled.' : job.status === 'interrupted' ? 'Generation paused.' : 'Generation failed.'}</b> {job.error?.message ?? job.detail ?? ''} Completed stages are saved and will not be repeated.
              <div className="row" style={{ marginTop: 8 }}>
                <button className="btn primary sm" onClick={resume} disabled={!health?.ai.available}>Resume generation</button>
                <button className="btn sm" onClick={onHome}>Back to home</button>
              </div>
            </div>
          </div>
        )}
        {!job && !view.job && !view.lastJob && <div className="muted small">No generation job found.</div>}
      </div>
    </div>
  );
}
