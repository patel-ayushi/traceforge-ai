import React, { useEffect, useMemo, useRef, useState } from 'react';
import type { PlanRecommendation, PlanTurn } from '@agent/plan/types';
import { IconChevronUp, IconInfo, IconSpark } from '../../icons';
import { ago, Spinner } from '../../ui';
import { local, WAIT_REASON, type Health, type JobView, type PlanView } from '../client';
import { Markdown } from '../Markdown';

/**
 * AI Architect conversation during engineering planning. The composer text is owned by the parent so that clicking a
 * work-item ID can insert "@TASK-012" at the cursor without sending anything.
 */
export function PlanChat({ pv, job, sending, text, setText, ta, send, retry, disabled, health, onRef }: {
  pv: PlanView;
  job: JobView | null;
  sending: string | null;
  text: string;
  setText: (t: string) => void;
  ta: React.RefObject<HTMLTextAreaElement>;
  send: (t: string) => void;
  retry: (messageId: string) => void;
  disabled: boolean;
  health: Health | null;
  onRef: (ref: string) => void;
}) {
  const [menu, setMenu] = useState(false);
  const menuRef = useRef<HTMLDivElement>(null);
  const toggleRef = useRef<HTMLButtonElement>(null);
  const scroll = useRef<HTMLDivElement>(null);
  const msgs = pv.messages;
  const doc = pv.plan;
  const idle = !job && !sending && !disabled;
  const lastUser = [...msgs].reverse().find((m) => m.role === 'user');
  const lastReply = lastUser ? msgs.slice(msgs.indexOf(lastUser) + 1).filter((m) => m.role === 'assistant').at(-1) : undefined;
  const retryId = lastUser && lastReply?.kind === 'error' && lastReply.meta?.retryable !== false && lastUser.planVersion === doc?.planVersion ? lastUser.id : null;
  const superseded = useMemo(() => new Set(msgs.filter((m) => m.kind === 'error' && m.replyTo && msgs.some((x) => x !== m && x.replyTo === m.replyTo && msgs.indexOf(x) > msgs.indexOf(m))).map((m) => m.id)), [msgs]);

  useEffect(() => { scroll.current?.scrollTo({ top: scroll.current.scrollHeight, behavior: 'smooth' }); }, [msgs.length, job?.stage, sending]);

  const suggestions = useMemo(() => {
    if (!doc) return [];
    const tasks = [] as string[];
    const walk = (i: typeof doc.initiative) => { if (i.type === 'task' || i.type === 'story') tasks.push(i.ref); i.children.forEach(walk); };
    walk(doc.initiative);
    const pending = pv.recommendations.some((r) => r.status === 'pending' && r.planVersion === doc.planVersion);
    return [
      ...(pending ? ['Yes, apply that.'] : []),
      tasks[2] ? `Why do we need ${tasks[2]}?` : 'Why is this epic needed?',
      'Which activities are blocking production deployment?',
      'Can this project be completed within four sprints?',
      'Recalculate the plan assuming six experienced engineers.',
      'Add a task for database restoration testing.',
    ].slice(0, 5);
  }, [doc, pv.recommendations]);

  useEffect(() => {
    if (!menu) return;
    menuRef.current?.querySelector<HTMLButtonElement>('[role="menuitem"]')?.focus();
    const onDown = (e: PointerEvent) => { if (!menuRef.current?.contains(e.target as Node) && !toggleRef.current?.contains(e.target as Node)) setMenu(false); };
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
  const submit = () => { if (text.trim()) send(text); };

  return (
    <>
      <div className="pane-head">
        <span className="ai-mark" aria-hidden><IconSpark size={15} /></span>
        <h2 className="grow pane-title">AI Architect</h2>
        <span className="faint tiny" title={health?.ai.message}>{health?.ai.available ? health.ai.model : 'unavailable'}</span>
      </div>
      <div className="chat-scroll" ref={scroll}>
        {!msgs.length && (
          <div className="msg assistant info">
            <div className="msg-meta"><b>AI Architect</b></div>
            <div className="msg-body small">{doc ? 'Ask about any work item, or tell me what to change in the backlog.' : 'I plan the engineering work from the approved system design: epics, stories, tasks and subtasks with estimates, dependencies and a sprint schedule. Generate the plan to start; afterwards, ask me about any work item or tell me what to change.'}</div>
          </div>
        )}
        {msgs.map((m) => <PlanMessage key={m.id} m={m} recs={pv.recommendations} planVersion={doc?.planVersion ?? 0} superseded={superseded.has(m.id)} canAct={idle} onApply={(r, i, n) => send(n > 1 ? `Yes, apply option ${i + 1}.` : 'Yes, apply that.')} onRetry={retryId && m === lastReply ? () => retry(retryId) : undefined} onRef={onRef} />)}
        {sending && !job && <div className="msg user">{sending}</div>}
        {(job || sending) && job?.kind !== 'plan' && (
          <div className="thinking" aria-live="polite">
            <div className="row"><Spinner /> <b>{job?.stages[0]?.detail ?? (job ? `${job.stages[0]?.label}…` : 'Sending…')}</b></div>
            {job?.waiting && <div className="small" style={{ color: 'var(--warn)' }}>⏳ Waiting {job.waiting.seconds}s for {WAIT_REASON[job.waiting.reason ?? ''] ?? 'the provider rate limit'}.</div>}
            {job && <div className="row tiny faint"><span className="grow">{job.usage.requests ? `${job.usage.requests} request(s) · ${(job.usage.tokens / 1000).toFixed(1)}K tokens` : ''}</span><button className="btn sm ghost" onClick={() => local.cancel(job.id)}>Cancel</button></div>}
          </div>
        )}
      </div>
      <div className="composer">
        {menu && idle && suggestions.length > 0 && (
          <div className="suggest-menu" role="menu" aria-label="Example prompts" ref={menuRef} onKeyDown={menuKeys}>
            <div className="suggest-menu-head">Example prompts</div>
            {suggestions.map((q) => <button key={q} role="menuitem" className="suggest-item" onClick={() => { setMenu(false); send(q); }}>{q}</button>)}
          </div>
        )}
        <div className="row" style={{ alignItems: 'flex-end' }}>
          <div className="composer-tools">
            <button ref={toggleRef} type="button" className={`btn ghost sm icon-btn composer-tool ${menu ? 'on' : ''}`} disabled={!idle || !suggestions.length} aria-haspopup="menu" aria-expanded={menu} aria-label="Show example prompts" data-tip="Example prompts" onClick={() => setMenu((v) => !v)}><IconChevronUp size={16} /></button>
            <button type="button" className="btn ghost sm icon-btn composer-tool composer-info" aria-label="How changes work" data-tip="Questions and what-ifs never change the plan. Ask me to change something and it is saved as a new plan version. Click an ID in the backlog to reference it here; type @TASK-012 or TASK-012." data-tip-wrap=""><IconInfo size={16} /></button>
          </div>
          <textarea ref={ta} className="textarea" rows={2} placeholder={!doc ? 'Generate the engineering plan to start the conversation' : disabled ? (health?.ai.available ? 'Return to the latest plan version to chat' : 'AI unavailable — the plan is read-only') : 'Ask about a work item, or request a change… (click an ID to reference it)'} value={text} disabled={disabled || !!job || !!sending} onChange={(e) => setText(e.target.value)} onKeyDown={(e) => { if (e.key === 'Enter' && !e.shiftKey) { e.preventDefault(); submit(); } }} aria-label="Message the AI Architect" />
          <button className="btn primary" disabled={disabled || !!job || !!sending || !text.trim()} onClick={submit}>Send</button>
        </div>
      </div>
    </>
  );
}

function PlanMessage({ m, recs, planVersion, superseded, canAct, onApply, onRetry, onRef }: { m: PlanTurn; recs: PlanRecommendation[]; planVersion: number; superseded: boolean; canAct: boolean; onApply: (r: PlanRecommendation, i: number, n: number) => void; onRetry?: () => void; onRef: (ref: string) => void }) {
  if (m.role === 'user') return <div className="msg user">{m.text}</div>;
  if (superseded) return <div className="msg assistant error superseded small faint" title={m.text}>An earlier attempt failed and was retried. Nothing was changed.</div>;
  const proposals = (m.meta?.recommendationIds ?? []).map((id) => recs.find((r) => r.id === id)).filter((r): r is PlanRecommendation => !!r);
  const readOnly = m.kind === 'answer' || m.kind === 'clarify';
  return (
    <div className={`msg assistant ${m.kind ?? ''}`}>
      <div className="msg-meta">
        <b>AI Architect</b>
        {m.kind === 'change' && <span className="chip ok">Plan v{m.createdVersion} created</span>}
        {m.kind === 'conflict' && <span className="chip bad">not applied</span>}
        {m.kind === 'error' && <span className="chip bad">not completed</span>}
        {readOnly && <span className="msg-status" title="This reply did not change the engineering plan">{m.kind === 'clarify' ? 'Question' : 'Answer'} · Plan v{m.planVersion} · No changes made</span>}
        <span className="spacer" />
        <span title={m.meta?.model}>{m.meta?.requests ? `${m.meta.requests} req · ${((m.meta.tokens ?? 0) / 1000).toFixed(1)}K tok · ` : ''}{ago(m.at)}</span>
      </div>
      <div className="msg-body"><Markdown text={m.text} onRef={onRef} /></div>
      {proposals.length > 0 && (
        <div className="proposal" aria-label="Proposed change">
          <div className="proposal-head">{proposals.length > 1 ? 'Proposed options' : 'Proposed change'} <span className="faint">· not applied</span></div>
          {proposals.map((r, i) => (
            <div key={r.id} className="proposal-row">
              <span className="grow">{proposals.length > 1 && <b>{i + 1}. </b>}{r.summary}</span>
              {r.status === 'pending' && r.planVersion === planVersion ? (
                <button className="btn sm" disabled={!canAct} onClick={(e) => { (e.currentTarget as HTMLButtonElement).disabled = true; onApply(r, i, proposals.length); }} data-tip={`Same as replying “Yes, apply that” — creates plan v${planVersion + 1}`}>{proposals.length > 1 ? `Apply option ${i + 1}` : 'Apply'}</button>
              ) : <span className="chip outline">{r.status === 'applied' ? 'applied' : r.status === 'executing' ? 'applying…' : r.status === 'declined' ? 'declined' : r.status === 'pending' ? `made for v${r.planVersion}` : 'superseded'}</span>}
            </div>
          ))}
        </div>
      )}
      {m.kind === 'error' && onRetry && <div className="msg-actions"><button className="btn sm" disabled={!canAct} onClick={(e) => { (e.currentTarget as HTMLButtonElement).disabled = true; onRetry(); }}>Retry</button></div>}
    </div>
  );
}
