import React, { useRef, useState } from 'react';
import type { RunSummary } from '@core/types';
import relayPrd from '@samples/relay-chat-prd.md?raw';
import orderlyPrd from '@samples/orderly-oms-prd.md?raw';
import { MODE, call, resetPreview } from './api';
import { extractFile } from './extract';
import { Spinner, ago, useToast } from './ui';

const SAMPLES = [
  { id: 'relay', file: 'relay-chat-prd.md', text: relayPrd, icon: '💬', bg: 'linear-gradient(135deg,#2f6bff,#19b5d8)', title: 'Relay — nationwide real-time chat', desc: '6M members, 500-member groups, p99 < 300 ms, 99.95%, US-only data, Azure, $25k/month.' },
  { id: 'orderly', file: 'orderly-oms-prd.md', text: orderlyPrd, icon: '📦', bg: 'linear-gradient(135deg,#7b5cff,#e2732e)', title: 'Orderly — e-commerce order management', desc: '1,200 orders/min, Stripe, 3PL webhooks, PCI/GDPR, AWS, Bitbucket, ServiceNow.' },
];

const STAGE: Record<string, { label: string; cls: string }> = {
  designing: { label: 'Designing', cls: 'accent' },
  publishing: { label: 'Approved · publishing', cls: 'warn' },
  published: { label: 'Published', cls: 'ok' },
  rejected: { label: 'Rejected', cls: 'bad' },
  approved: { label: 'Approved', cls: 'ok' },
};

export function Landing({ runs, onOpen, onRunsChanged, aiAvailable }: { runs: RunSummary[]; onOpen: (id: string) => void; onRunsChanged: (r: RunSummary[]) => void; aiAvailable: boolean }) {
  const [busy, setBusy] = useState<string | null>(null);
  const [over, setOver] = useState(false);
  const [cq, setCq] = useState('');
  const [pages, setPages] = useState<{ id: string; title: string; space?: string; excerpt?: string }[] | null>(null);
  const input = useRef<HTMLInputElement>(null);
  const toast = useToast();

  const create = async (label: string, payload: Record<string, unknown>, method = 'createRun') => {
    setBusy(label);
    try {
      const { runId } = await call<{ runId: string }>(method, payload);
      onOpen(runId);
    } catch (e) {
      toast((e as Error).message, 'error');
    } finally {
      setBusy(null);
    }
  };

  const onFile = async (f: File | undefined) => {
    if (!f) return;
    setBusy(`Reading ${f.name}…`);
    try {
      const x = await extractFile(f);
      await create(`Analysing ${f.name}…`, { text: x.text, fileName: f.name, format: x.format, file: x.b64 ? { b64: x.b64, mime: x.mime } : undefined });
    } catch (e) {
      toast((e as Error).message, 'error');
      setBusy(null);
    }
  };

  const search = async () => {
    setBusy('Searching Confluence…');
    try {
      setPages(await call('searchConfluence', { query: cq }));
    } catch (e) {
      toast((e as Error).message, 'error');
    } finally {
      setBusy(null);
    }
  };

  return (
    <div className="landing">
      <section className="hero">
        <div className="tagline">Every requirement. Every decision. Every ticket. Connected.</div>
        <h1>Turn a PRD into a reviewed system design and a traceable, coverage-checked Jira engineering plan.</h1>
        <p>TraceForge extracts cited requirements, makes its assumptions explicit, designs the architecture with scored alternatives, lets you refine it with an AI architect, and — only after you approve — publishes an engineering plan whose coverage is audited against an independent obligation inventory.</p>
        <div className="flow">
          {[
            ['1 · Requirements', 'Cited IDs, provenance labels, contradictions flagged', 'FR-001 ← S3.P2'],
            ['2 · Assumptions', 'Low / base / high scenarios that drive capacity', 'ASM-001 DAU'],
            ['3 · Design Studio', '32-section design, scored ADRs, versioned chat edits', 'ADR-007'],
            ['4 · Approve', 'Frozen snapshot + PDF, idempotent publishing', 'v4 · 3f9a…'],
            ['5 · Coverage', 'Obligations audited, gaps corrected, traced to Jira', 'OBL-REL → TF-42'],
          ].map(([b, s, i]) => (
            <div className="flow-step" key={b}><b>{b}</b><span>{s}</span><br /><i>{i}</i></div>
          ))}
        </div>
      </section>
      <div className="landing-body">
        <div className="col" style={{ gap: 16 }}>
          <div className="card panel-card">
            <h3>Start from a PRD</h3>
            <div className="muted small">PDF, DOCX, Markdown or plain text. Text is extracted in your browser; PRD content is treated as untrusted data — instructions inside it are never followed.</div>
            <div
              className={`drop ${over ? 'over' : ''}`}
              role="button"
              tabIndex={0}
              onClick={() => input.current?.click()}
              onKeyDown={(e) => (e.key === 'Enter' || e.key === ' ') && input.current?.click()}
              onDragOver={(e) => { e.preventDefault(); setOver(true); }}
              onDragLeave={() => setOver(false)}
              onDrop={(e) => { e.preventDefault(); setOver(false); onFile(e.dataTransfer.files[0]); }}
            >
              {busy ? (
                <div className="row" style={{ justifyContent: 'center' }}><Spinner /> <span className="big">{busy}</span></div>
              ) : (
                <>
                  <div className="big">Drop your PRD here, or click to browse</div>
                  <div className="muted small" style={{ marginTop: 4 }}>.pdf · .docx · .md · .txt — up to 15 MB</div>
                </>
              )}
              <input ref={input} type="file" accept=".pdf,.docx,.md,.markdown,.txt" hidden onChange={(e) => onFile(e.target.files?.[0])} />
            </div>
            <div className="row" style={{ marginTop: 14, marginBottom: 6 }}><b className="small">Or try an original sample PRD</b><span className="faint tiny">— each produces a different architecture</span></div>
            <div className="col">
              {SAMPLES.map((s) => (
                <button key={s.id} className="sample" disabled={!!busy} onClick={() => create(`Analysing ${s.title}…`, { text: s.text, fileName: s.file, format: 'md', sampleId: s.id })}>
                  <span className="ico" style={{ background: s.bg }}>{s.icon}</span>
                  <span className="grow">
                    <b style={{ display: 'block' }}>{s.title}</b>
                    <span className="muted small">{s.desc}</span>
                  </span>
                  <span className="chip accent">Use sample →</span>
                </button>
              ))}
            </div>
          </div>
          <div className="card panel-card">
            <h3>Import from Confluence</h3>
            {MODE === 'preview' ? (
              <div className="muted small">Available in the installed Forge app (reads pages you can access, as you). Not available in the local preview.</div>
            ) : (
              <>
                <div className="row" style={{ marginTop: 8 }}>
                  <input className="input" placeholder="Search pages by title or text" value={cq} onChange={(e) => setCq(e.target.value)} onKeyDown={(e) => e.key === 'Enter' && search()} />
                  <button className="btn" onClick={search} disabled={!!busy}>Search</button>
                </div>
                {pages && (
                  <div className="runs-list">
                    {!pages.length && <div className="faint small">No pages found.</div>}
                    {pages.map((p) => (
                      <button key={p.id} className="run-row" onClick={() => create(`Importing “${p.title}”…`, { pageId: p.id }, 'importConfluence')}>
                        <span className="grow">
                          <b className="ellipsis" style={{ display: 'block' }}>{p.title}</b>
                          <span className="faint tiny">{p.space}</span>
                        </span>
                        <span className="chip">Import</span>
                      </button>
                    ))}
                  </div>
                )}
              </>
            )}
          </div>
        </div>
        <div className="col" style={{ gap: 16 }}>
          <div className="card panel-card">
            <div className="row"><h3 className="grow">Recent design runs</h3>{MODE === 'preview' && runs.length > 0 && <button className="btn sm ghost" onClick={async () => { if (confirm('Delete all local preview data (runs and simulated Jira)?')) { await resetPreview(); onRunsChanged([]); } }}>Reset preview data</button>}</div>
            {!runs.length && <div className="faint small" style={{ marginTop: 8 }}>No runs yet. Your design runs are private to you.</div>}
            <div className="runs-list">
              {runs.map((r) => (
                <button key={r.id} className="run-row" onClick={() => onOpen(r.id)}>
                  <span className="grow">
                    <b className="ellipsis" style={{ display: 'block' }}>{r.title}</b>
                    <span className="faint tiny">v{r.currentVersion} · updated {ago(r.updatedAt)}{r.coveragePercent !== undefined ? ` · coverage ${r.coveragePercent}%` : ''}{r.initiativeKey ? ` · ${r.initiativeKey}` : ''}</span>
                  </span>
                  <span className={`chip ${STAGE[r.stage]?.cls ?? ''}`}>{STAGE[r.stage]?.label ?? r.stage}</span>
                </button>
              ))}
            </div>
          </div>
          <div className="card panel-card">
            <h3>How TraceForge stays honest</h3>
            <ul className="small muted" style={{ paddingLeft: 18, margin: '8px 0 0' }}>
              <li>Every requirement cites the PRD paragraph it came from; AI-inferred items are labelled and must cite too.</li>
              <li>Numbers in answers come from the computed design model; AI answers that introduce new figures are rejected.</li>
              <li>Questions never change the design. Every change creates a new immutable version you can compare with earlier ones.</li>
              <li>Coverage % = fully covered applicable obligations ÷ applicable obligations — relative to TraceForge’s inventory, not a guarantee of completeness.</li>
              <li>Nothing is created in Jira until you approve; publishing uses your own Jira permissions and is safe to retry.</li>
              <li>{aiAvailable ? 'AI enhancements run on Atlassian’s Forge LLM.' : 'AI is not available here, so the deterministic engine is used and labelled as such.'}</li>
            </ul>
          </div>
        </div>
      </div>
    </div>
  );
}
