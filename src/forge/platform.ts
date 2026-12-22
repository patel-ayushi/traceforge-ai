import api, { assumeTrustedRoute } from '@forge/api';
import { kvs, WhereConditions } from '@forge/kvs';
import type { Store } from '../app/store';
import type { JiraApi, JiraResponse } from '../app/jira';

/** Forge Key-Value Store (scoped to this app installation by the platform). */
export class KvsStore implements Store {
  async get<T>(key: string): Promise<T | undefined> {
    return (await kvs.get<T>(key)) ?? undefined;
  }
  async set<T>(key: string, value: T): Promise<void> {
    await kvs.set(key, value);
  }
  async setIfAbsent<T>(key: string, value: T): Promise<boolean> {
    try {
      await kvs.set(key, value, { keyPolicy: 'FAIL_IF_EXISTS' });
      return true;
    } catch (e) {
      const err = e as { code?: string; message?: string; status?: number };
      if (err.status === 409 || /exist|conflict|precondition/i.test(`${err.code ?? ''} ${err.message ?? ''}`)) return false;
      throw e;
    }
  }
  async delete(key: string): Promise<void> {
    await kvs.delete(key);
  }
  async list<T>(prefix: string, limit = 100): Promise<{ key: string; value: T }[]> {
    const out: { key: string; value: T }[] = [];
    let cursor: string | undefined;
    do {
      let q = kvs.query().where('key', WhereConditions.beginsWith(prefix)).limit(Math.min(100, limit - out.length));
      if (cursor) q = q.cursor(cursor);
      const page = await q.getMany<T>();
      out.push(...page.results.map((r) => ({ key: r.key, value: r.value })));
      cursor = page.nextCursor;
    } while (cursor && out.length < limit);
    return out;
  }
}

/**
 * Jira client bound to the current user (asUser): Jira enforces the user's own permissions on every call.
 * Paths are built by our code from encoded components only, never from PRD or model output.
 */
export class ForgeJira implements JiraApi {
  readonly simulated = false;
  async request(method: 'GET' | 'POST' | 'PUT' | 'DELETE', path: string, body?: unknown): Promise<JiraResponse> {
    const res = await api.asUser().requestJira(assumeTrustedRoute(path), {
      method,
      headers: { Accept: 'application/json', ...(body !== undefined ? { 'Content-Type': 'application/json' } : {}) },
      body: body !== undefined ? JSON.stringify(body) : undefined,
    });
    const text = await res.text();
    let parsed: unknown = text;
    try {
      parsed = text ? JSON.parse(text) : {};
    } catch {
      /* non-JSON body */
    }
    const retry = Number(res.headers.get('retry-after'));
    return { status: res.status, body: parsed, ...(res.status === 429 && retry > 0 ? { retryAfterMs: retry * 1000 } : {}) };
  }
  async attach(issueKey: string, fileName: string, bytes: Uint8Array, contentType: string): Promise<JiraResponse> {
    const form = new FormData();
    form.append('file', new Blob([bytes as BlobPart], { type: contentType }), fileName);
    const res = await api.asUser().requestJira(assumeTrustedRoute(`/rest/api/3/issue/${encodeURIComponent(issueKey)}/attachments`), {
      method: 'POST',
      headers: { 'X-Atlassian-Token': 'no-check', Accept: 'application/json' },
      body: form as unknown as string,
    });
    return { status: res.status, body: await res.text() };
  }
}
