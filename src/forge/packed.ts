import { gunzipSync, gzipSync } from 'node:zlib';
import type { Store } from '../app/store';

/**
 * Compressed JSON records in the Key-Value Store. A design version is ~190 KB of JSON and ~55 KB packed, so almost
 * every record fits one value (limit 240 KiB); larger ones are split. Chunks are written under a fresh generation
 * id before the head record switches to them, so a reader never sees a half-written value.
 */
const CHUNK = 180_000;

interface Head {
  g: string;
  n: number;
  /** Present when the whole value fits in the head record. */
  z?: string;
}

const chunkKey = (key: string, g: string, i: number) => `${key}#${g}#${i}`;

export async function putPacked<T>(store: Store, key: string, value: T): Promise<void> {
  const z = gzipSync(Buffer.from(JSON.stringify(value), 'utf8')).toString('base64');
  if (z.length <= CHUNK) {
    const old = await store.get<Head>(key);
    await store.set<Head>(key, { g: '', n: 0, z });
    await dropChunks(store, key, old);
    return;
  }
  const old = await store.get<Head>(key);
  const g = globalThis.crypto.randomUUID().slice(0, 8);
  const n = Math.ceil(z.length / CHUNK);
  for (let i = 0; i < n; i++) await store.set(chunkKey(key, g, i), z.slice(i * CHUNK, (i + 1) * CHUNK));
  await store.set<Head>(key, { g, n });
  await dropChunks(store, key, old);
}

export async function getPacked<T>(store: Store, key: string): Promise<T | undefined> {
  for (let attempt = 0; attempt < 2; attempt++) {
    const head = await store.get<Head>(key);
    if (!head) return undefined;
    let z = head.z ?? '';
    if (head.n) {
      const parts = await Promise.all(Array.from({ length: head.n }, (_, i) => store.get<string>(chunkKey(key, head.g, i))));
      // Replaced while reading: read the new head once more.
      if (parts.some((p) => p === undefined)) continue;
      z = parts.join('');
    }
    return JSON.parse(gunzipSync(Buffer.from(z, 'base64')).toString('utf8')) as T;
  }
  throw new Error('Stored record is incomplete.');
}

export async function deletePacked(store: Store, key: string): Promise<void> {
  const old = await store.get<Head>(key);
  await store.delete(key);
  await dropChunks(store, key, old);
}

async function dropChunks(store: Store, key: string, old?: Head) {
  for (let i = 0; i < (old?.n ?? 0); i++) await store.delete(chunkKey(key, old!.g, i));
}
