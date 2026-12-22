import React from 'react';
import { IconCheck, IconMoon, IconSun } from './icons';
import { Logo } from './ui';

/**
 * Title ribbon: brand on the left, the workflow stepper in the centre (the single source of truth for the current
 * stage), global controls on the right. Step states are computed by the caller from real application state.
 */
export type StepState = 'done' | 'active' | 'pending';
export interface WorkflowStep {
  label: string;
  state: StepState;
  /** Short secondary status, e.g. "v8 draft" or "v3 approved earlier". */
  caption?: string;
  onClick?: () => void;
}

export function Ribbon({ steps, onHome, children }: { steps: WorkflowStep[]; onHome: () => void; children?: React.ReactNode }) {
  return (
    <header className="topbar ribbon">
      <button className="brand" onClick={onHome} aria-label="TraceForge AI — home" data-tip="Home" data-tip-pos="below">
        <Logo />
        <span>TraceForge AI</span>
      </button>
      <Stepper steps={steps} />
      <div className="ribbon-right">{children}</div>
    </header>
  );
}

export function Stepper({ steps }: { steps: WorkflowStep[] }) {
  return (
    <nav className="wf" aria-label="Workflow progress">
      <ol>
        {steps.map((s, i) => {
          const inner = (
            <>
              <span className="wf-dot" aria-hidden>{s.state === 'done' ? <IconCheck size={14} /> : i + 1}</span>
              <span className="wf-text">
                <span className="wf-label">{s.label}</span>
                {s.caption && <span className="wf-caption">{s.caption}</span>}
              </span>
              <span className="sr-only">{s.state === 'done' ? ' (completed)' : s.state === 'active' ? ' (current stage)' : ' (not started)'}</span>
            </>
          );
          return (
            <li key={s.label} className={`wf-step ${s.state}`} aria-current={s.state === 'active' ? 'step' : undefined} title={s.caption ? `${s.label} — ${s.caption}` : s.label}>
              {i > 0 && <span className={`wf-line ${s.state !== 'pending' ? 'reached' : ''}`} aria-hidden />}
              {s.onClick ? <button type="button" className="wf-item" onClick={s.onClick}>{inner}</button> : <span className="wf-item">{inner}</span>}
            </li>
          );
        })}
      </ol>
    </nav>
  );
}

export function ThemeToggle({ theme, setTheme }: { theme: 'light' | 'dark'; setTheme: (t: 'light' | 'dark') => void }) {
  const next = theme === 'dark' ? 'light' : 'dark';
  return (
    <button className="btn icon-btn theme-toggle" onClick={() => setTheme(next)} aria-label={`Switch to ${next} mode`} data-tip={`Switch to ${next} mode`} data-tip-pos="below-end">
      {theme === 'dark' ? <IconSun /> : <IconMoon />}
    </button>
  );
}
