import type { TraceForgeService } from '@app/service';

/**
 * One API surface for the UI.
 *  - forge:   Custom UI → @forge/bridge invoke → resolvers (src/forge/index.ts) → real Jira as the signed-in user.
 *  - preview: the same TraceForgeService running in the browser with an IndexedDB store and a SIMULATED Jira.
 *             Used for local development and offline demos; every screen shows a “Local preview · simulated Jira” badge.
 *  - local:   the AI System Architect served by the local Node server (server/main.ts) with real GroqCloud inference;
 *             see src/local/. Only the server talks to the model provider.
 */
export const MODE: 'forge' | 'preview' | 'local' = import.meta.env.MODE === 'production' ? 'forge' : import.meta.env.MODE === 'ai' ? 'local' : 'preview';

type Envelope<T> = { ok: true; data: T } | { ok: false; error: string; code?: string; detail?: string[] };

export class ApiError extends Error {
  constructor(message: string, public readonly code?: string, public readonly detail: string[] = []) {
    super(message);
  }
}

let previewService: Promise<{ svc: TraceForgeService; dispatch: (name: string, p: any) => Promise<unknown> }> | null = null;

export async function call<T = any>(name: string, payload: Record<string, unknown> = {}): Promise<T> {
  let env: Envelope<T>;
  if (MODE === 'forge') {
    const { invoke } = await import('@forge/bridge');
    env = (await invoke(name, payload)) as Envelope<T>;
  } else {
    previewService ??= import('./preview').then((m) => m.createPreview());
    const { dispatch } = await previewService;
    env = (await dispatch(name, payload)) as Envelope<T>;
  }
  if (!env || !('ok' in env)) throw new ApiError('Unexpected response from the server.');
  if (!env.ok) throw new ApiError(env.error, env.code, env.detail ?? []);
  return env.data;
}

export async function resetPreview(): Promise<void> {
  const m = await import('./preview');
  await m.resetPreviewData();
  previewService = null;
}
