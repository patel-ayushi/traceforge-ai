import { MODE } from '../api';

/**
 * How the app reaches its backend. The same screens run in two environments:
 *  - local:  HTTP requests to the local development server.
 *  - hosted: the Forge app inside Jira; requests go through the Forge bridge to the `api` resolver.
 * The browser never holds provider credentials in either environment.
 */
export const HOSTED = MODE === 'forge';
/** Status polling. Slower when hosted, where every poll is a function invocation. */
export const JOB_POLL_MS = HOSTED ? 3000 : 1000;
export const HEALTH_POLL_MS = HOSTED ? 45_000 : 4000;

const bridge = () => import('@forge/bridge');

export async function hostedRequest(method: 'GET' | 'POST', path: string, body?: unknown): Promise<{ status: number; body: any }> {
  const { invoke } = await bridge();
  return (await invoke('api', { method, path, ...(body !== undefined ? { body } : {}) })) as { status: number; body: any };
}

/** Uploads one file to the app's own storage and returns its key. */
export async function uploadHosted(blob: Blob): Promise<{ key: string; size: number }> {
  const { objectStore } = await bridge();
  const [r] = await objectStore.upload({ functionKey: 'uploadUrls', objects: [blob] });
  if (!r?.success || !r.key) throw new Error('The file could not be uploaded to the app storage.');
  return { key: r.key, size: blob.size };
}

/** Opens a page of the Jira site in a new tab. */
export async function openJira(url: string) {
  const { router } = await bridge();
  await router.open(url);
}

export function saveBlob(blob: Blob, name: string) {
  const url = URL.createObjectURL(blob);
  const a = document.createElement('a');
  a.href = url;
  a.download = name;
  document.body.appendChild(a);
  a.click();
  a.remove();
  setTimeout(() => URL.revokeObjectURL(url), 5000);
}
