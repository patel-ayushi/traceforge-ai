import React, { useCallback, useEffect, useState } from 'react';
import type { RunView } from '@app/service';
import type { RunSummary } from '@core/types';
import { MODE, call } from './api';
import { useLocal, useToast } from './ui';
import { Ribbon, ThemeToggle, type WorkflowStep } from './Ribbon';
import { Landing } from './Landing';
import { Studio } from './Studio';
import { PlanScreen } from './Plan';

type Screen = { name: 'home' } | { name: 'studio'; runId: string } | { name: 'plan'; runId: string };

export function App() {
  const [theme, setTheme] = useLocal<'light' | 'dark'>('tf-theme', window.matchMedia?.('(prefers-color-scheme: dark)').matches ? 'dark' : 'light');
  const [screen, setScreen] = useState<Screen>({ name: 'home' });
  const [run, setRun] = useState<RunView | null>(null);
  const [runs, setRuns] = useState<RunSummary[]>([]);
  const [boot, setBoot] = useState<{ ai: boolean; simulatedJira: boolean } | null>(null);
  const toast = useToast();

  useEffect(() => {
    document.documentElement.dataset.theme = theme;
  }, [theme]);

  useEffect(() => {
    call<{ runs: RunSummary[]; ai: boolean; simulatedJira: boolean }>('bootstrap')
      .then((b) => {
        setRuns(b.runs);
        setBoot({ ai: b.ai, simulatedJira: b.simulatedJira });
      })
      .catch((e) => toast(e.message, 'error'));
  }, [toast]);

  const load = useCallback(async (runId: string) => {
    const r = await call<RunView>('getRun', { runId });
    setRun(r);
    return r;
  }, []);

  const open = useCallback(
    async (runId: string, prefer?: 'plan' | 'studio') => {
      try {
        const r = await load(runId);
        setScreen(prefer === 'plan' || (!prefer && r.approval) ? { name: 'plan', runId } : { name: 'studio', runId });
      } catch (e) {
        toast((e as Error).message, 'error');
      }
    },
    [load, toast],
  );

  const home = useCallback(async () => {
    setScreen({ name: 'home' });
    setRun(null);
    try {
      setRuns(await call<RunSummary[]>('listRuns'));
    } catch {
      /* ignore */
    }
  }, []);

  const stageIdx = !run ? 0 : run.approval ? (run.summary.stage === 'published' ? 4 : 3) : 1;
  const steps = ['PRD', 'Design Studio', 'Approve', 'Engineering Plan'];

  return (
    <div className="app">
      <Ribbon
        onHome={home}
        steps={steps.map((label, i) => {
          const done = i < stageIdx || (i === 0 && !!run);
          const active = (screen.name === 'home' && i === 0) || (screen.name === 'studio' && i === 1) || (screen.name === 'plan' && i === 3);
          const target: Screen | null = run && i === 1 ? { name: 'studio', runId: run.summary.id } : run && i === 3 && run.approval ? { name: 'plan', runId: run.summary.id } : i === 0 ? { name: 'home' } : null;
          return { label, state: active ? 'active' : done ? 'done' : 'pending', onClick: target ? () => (target.name === 'home' ? home() : setScreen(target)) : undefined } satisfies WorkflowStep;
        })}
      >
        {boot && (
          <span className={`chip ${boot.ai ? 'ok' : 'accent'}`} title={run?.aiStatus ?? (boot.ai ? 'Forge LLM available' : 'Deterministic engine')}>
            <span className="dot" aria-hidden />{boot.ai ? 'AI: Forge LLM' : 'Deterministic engine'}
          </span>
        )}
        {boot?.simulatedJira && <span className="chip warn" title="Local preview: Jira is simulated in your browser. Nothing is sent to Atlassian.">Simulated Jira</span>}
        <ThemeToggle theme={theme} setTheme={setTheme} />
      </Ribbon>
      {MODE === 'preview' && (
        <div className="banner preview">
          <b>Local preview</b> — the full TraceForge engine runs in this browser with a <b>simulated Jira</b> and no AI model. Install the Forge app to publish to a real Jira project.
        </div>
      )}
      <main className="main">
        {screen.name === 'home' && <Landing runs={runs} onOpen={open} onRunsChanged={setRuns} aiAvailable={!!boot?.ai} />}
        {screen.name === 'studio' && run && <Studio run={run} reload={() => load(run.summary.id)} onApproved={() => open(run.summary.id, 'plan')} />}
        {screen.name === 'plan' && run && <PlanScreen run={run} reload={() => load(run.summary.id)} onOpenStudio={() => setScreen({ name: 'studio', runId: run.summary.id })} />}
      </main>
    </div>
  );
}
