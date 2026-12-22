import { TraceForgeService, ServiceError } from '@app/service';
import { MemoryStore } from '@app/store';
import { FakeJira } from '@app/fakeJira';

/** Local preview backend: TraceForgeService + IndexedDB-persisted store + simulated Jira. No network calls. */

const DB = 'traceforge-preview';

function idb(): Promise<IDBDatabase> {
  return new Promise((resolve, reject) => {
    const r = indexedDB.open(DB, 1);
    r.onupgradeneeded = () => r.result.createObjectStore('kv');
    r.onsuccess = () => resolve(r.result);
    r.onerror = () => reject(r.error);
  });
}

async function loadAll(db: IDBDatabase): Promise<Map<string, string>> {
  return new Promise((resolve, reject) => {
    const out = new Map<string, string>();
    const req = db.transaction('kv').objectStore('kv').openCursor();
    req.onsuccess = () => {
      const c = req.result;
      if (c) {
        out.set(String(c.key), c.value as string);
        c.continue();
      } else resolve(out);
    };
    req.onerror = () => reject(req.error);
  });
}

class IdbStore extends MemoryStore {
  constructor(private db: IDBDatabase, initial: Map<string, string>) {
    super();
    for (const [k, v] of initial) if (!k.startsWith('__')) this.data.set(k, v);
  }
  private write(key: string, value: string | null) {
    const tx = this.db.transaction('kv', 'readwrite');
    if (value === null) tx.objectStore('kv').delete(key);
    else tx.objectStore('kv').put(value, key);
  }
  async set<T>(key: string, value: T) {
    await super.set(key, value);
    this.write(key, this.data.get(key)!);
  }
  async setIfAbsent<T>(key: string, value: T) {
    const ok = await super.setIfAbsent(key, value);
    if (ok) this.write(key, this.data.get(key)!);
    return ok;
  }
  async delete(key: string) {
    await super.delete(key);
    this.write(key, null);
  }
  saveRaw(key: string, value: string) {
    this.write(key, value);
  }
}

class PersistentFakeJira extends FakeJira {
  constructor(private save: (json: string) => void, saved?: string, premium = false) {
    super({ projectKey: 'TF', premium });
    if (saved) {
      const s = JSON.parse(saved);
      this.issues.push(...s.issues);
      this.links.push(...s.links);
    }
  }
  async request(method: any, path: string, body?: unknown) {
    const r = await super.request(method, path, body);
    if (method !== 'GET') this.save(JSON.stringify({ issues: this.issues, links: this.links }));
    return r;
  }
  async attach(k: string, n: string, b: Uint8Array) {
    const r = await super.attach(k, n, b);
    this.save(JSON.stringify({ issues: this.issues, links: this.links }));
    return r;
  }
}

export async function resetPreviewData() {
  const db = await idb();
  await new Promise<void>((res) => {
    const tx = db.transaction('kv', 'readwrite');
    tx.objectStore('kv').clear();
    tx.oncomplete = () => res();
  });
}

export async function createPreview() {
  const db = await idb();
  const all = await loadAll(db);
  const store = new IdbStore(db, all);
  const premium = localStorage.getItem('tf-preview-premium') === '1';
  const jira = new PersistentFakeJira((json) => store.saveRaw('__fakejira', json), all.get('__fakejira'), premium);
  const svc = new TraceForgeService({ store, llm: null, jira: () => jira, user: { accountId: 'preview-user', displayName: 'Preview user' }, aiStatus: 'Deterministic engine — local preview has no AI model' });
  const s = svc as any;
  const table: Record<string, (p: any) => unknown> = {
    bootstrap: async () => ({ runs: await svc.listRuns(), ai: false, simulatedJira: true, accountId: 'preview-user' }),
    listRuns: () => svc.listRuns(),
    createRun: (p) => svc.createRun(p),
    importConfluence: () => { throw new ServiceError('Confluence import is available in the Forge app only.'); },
    searchConfluence: () => [],
    getRun: (p) => svc.getRun(p.runId),
    versionView: (p) => svc.versionView(p.runId, p.version),
    chat: (p) => svc.chat(p.runId, p.text, p.context),
    undo: (p) => svc.undo(p.runId),
    restore: (p) => svc.restore(p.runId, p.version),
    compare: (p) => svc.compare(p.runId, p.a, p.b),
    editSection: (p) => svc.editSection(p.runId, p.sectionId, p.text),
    approvalSummary: (p) => svc.approvalSummary(p.runId),
    projects: () => svc.projects(),
    checkProject: (p) => svc.checkProject(p.projectKey),
    approve: (p) => svc.approve(p.runId, { version: p.version, projectKey: p.projectKey }),
    reject: (p) => svc.reject(p.runId, p.reason),
    reopen: (p) => svc.reopen(p.runId),
    publishStep: async (p) => {
      await new Promise((r) => setTimeout(r, 120)); // let the UI paint progress like the real network loop
      return svc.publishStep(p.runId);
    },
    retryPublish: (p) => svc.retryPublish(p.runId),
    gapTest: (p) => svc.gapTest(p.runId, p.obligationId),
    correctGap: (p) => svc.correctGap(p.runId),
    endGapTest: (p) => svc.endGapTest(p.runId),
    download: (p) => svc.download(p.runId, p.format, p.version),
    graph: (p) => svc.graph(p.runId),
    deleteRun: (p) => svc.deleteRun(p.runId),
    aiStatus: async (p) => (await svc.getRun(p.runId)).ai,
    issue: (p) => jira.issues.find((i) => i.key === p.key) ?? null,
  };
  void s;
  return {
    svc,
    dispatch: async (name: string, p: any) => {
      try {
        const fn = table[name];
        if (!fn) throw new ServiceError(`Unknown action ${name}`);
        return { ok: true, data: await fn(p ?? {}) };
      } catch (e) {
        if (e instanceof ServiceError) return { ok: false, error: e.message, code: e.code, detail: e.detail };
        console.error(e);
        return { ok: false, error: (e as Error).message || 'Unexpected error' };
      }
    },
  };
}
