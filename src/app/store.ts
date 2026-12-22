/**
 * Storage abstraction. In Forge it is backed by the Key-Value Store (per-installation, so tenant isolation
 * comes from the platform); in local preview and tests by an in-memory map.
 * Values above ~200 KB are split into chunks because KVS limits a single value to 240 KiB.
 */
export interface Store {
  get<T>(key: string): Promise<T | undefined>;
  set<T>(key: string, value: T): Promise<void>;
  /** Atomically create the key; returns false if it already existed. Used as an idempotency lock. */
  setIfAbsent<T>(key: string, value: T): Promise<boolean>;
  delete(key: string): Promise<void>;
  list<T>(prefix: string, limit?: number): Promise<{ key: string; value: T }[]>;
}

export class MemoryStore implements Store {
  readonly data = new Map<string, string>();
  async get<T>(key: string): Promise<T | undefined> {
    const v = this.data.get(key);
    return v === undefined ? undefined : (JSON.parse(v) as T);
  }
  async set<T>(key: string, value: T): Promise<void> {
    this.data.set(key, JSON.stringify(value));
  }
  async setIfAbsent<T>(key: string, value: T): Promise<boolean> {
    if (this.data.has(key)) return false;
    this.data.set(key, JSON.stringify(value));
    return true;
  }
  async delete(key: string): Promise<void> {
    this.data.delete(key);
  }
  async list<T>(prefix: string, limit = 100): Promise<{ key: string; value: T }[]> {
    return [...this.data.entries()].filter(([k]) => k.startsWith(prefix)).sort(([a], [b]) => (a < b ? -1 : 1)).slice(0, limit).map(([key, v]) => ({ key, value: JSON.parse(v) as T }));
  }
}

const CHUNK = 200_000;

/** Store a large JSON value as a manifest + chunks. */
export async function putLarge<T>(store: Store, key: string, value: T): Promise<void> {
  const json = JSON.stringify(value);
  const old = await store.get<{ chunks: number }>(key);
  if (json.length <= CHUNK) {
    await store.set(key, { chunks: 0, inline: json });
  } else {
    const n = Math.ceil(json.length / CHUNK);
    for (let i = 0; i < n; i++) await store.set(`${key}#${i}`, json.slice(i * CHUNK, (i + 1) * CHUNK));
    await store.set(key, { chunks: n });
  }
  if (old?.chunks) {
    const now = json.length <= CHUNK ? 0 : Math.ceil(json.length / CHUNK);
    for (let i = now; i < old.chunks; i++) await store.delete(`${key}#${i}`);
  }
}

export async function getLarge<T>(store: Store, key: string): Promise<T | undefined> {
  const head = await store.get<{ chunks: number; inline?: string }>(key);
  if (!head) return undefined;
  if (!head.chunks) return JSON.parse(head.inline ?? 'null') as T;
  let json = '';
  for (let i = 0; i < head.chunks; i++) json += (await store.get<string>(`${key}#${i}`)) ?? '';
  return JSON.parse(json) as T;
}

export async function deleteLarge(store: Store, key: string): Promise<void> {
  const head = await store.get<{ chunks: number }>(key);
  for (let i = 0; i < (head?.chunks ?? 0); i++) await store.delete(`${key}#${i}`);
  await store.delete(key);
}
