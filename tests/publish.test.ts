import { describe, expect, it } from 'vitest';
import { TraceForgeService, ServiceError, b64ToBytes } from '../src/app/service';
import { MemoryStore, getLarge, putLarge } from '../src/app/store';
import { FakeJira, type FakeJiraOptions } from '../src/app/fakeJira';
import { sampleText } from './helpers';

async function setup(opts: FakeJiraOptions = {}, user = 'u1') {
  const store = new MemoryStore();
  const jira = new FakeJira(opts);
  const svc = new TraceForgeService({ store, llm: null, jira: () => jira, user: { accountId: user, displayName: 'Tester' } });
  const { runId } = await svc.createRun({ text: sampleText('relay'), fileName: 'relay-chat-prd.md', format: 'md' });
  return { store, jira, svc, runId };
}

async function publishAll(svc: TraceForgeService, runId: string, max = 200) {
  for (let i = 0; i < max; i++) if ((await svc.publishStep(runId)).done) return;
  throw new Error('publishing did not finish');
}

describe('Approval and Jira publishing', () => {
  it('creates nothing in Jira before approval', async () => {
    const { svc, runId, jira } = await setup();
    await svc.chat(runId, 'Why did you choose a queue instead of Kafka?');
    await expect(svc.publishStep(runId)).rejects.toThrow(ServiceError);
    expect(jira.issues).toHaveLength(0);
  });

  it('approves idempotently and publishes every item exactly once', async () => {
    const { svc, runId, jira } = await setup();
    const a1 = await svc.approve(runId, { version: 1, projectKey: 'TF' });
    const a2 = await svc.approve(runId, { version: 1, projectKey: 'TF' });
    expect(a2.alreadyApproved).toBe(true);
    expect(a2.approval.contentHash).toBe(a1.approval.contentHash);
    await publishAll(svc, runId);
    await publishAll(svc, runId); // repeated publish requests are no-ops
    const plan = (await svc.plan(runId))!;
    expect(jira.issues).toHaveLength(plan.items.length);
    expect(new Set(jira.issues.map((i) => i.properties.traceforge.stableId)).size).toBe(plan.items.length);
    const state = (await svc.publishState(runId))!;
    expect(state.status).toBe('complete');
    expect(state.attachments.map((a) => a.status)).toEqual(['attached', 'attached']);
  });

  it('rejects approval of a stale version and freezes the design after approval', async () => {
    const { svc, runId } = await setup();
    await svc.chat(runId, 'Use Jenkins instead of GitHub Actions');
    await expect(svc.approve(runId, { version: 1, projectKey: 'TF' })).rejects.toThrow(/current version is v2/);
    await svc.approve(runId, { version: 2, projectKey: 'TF' });
    const r = await svc.chat(runId, 'Use GitHub Actions instead of Jenkins');
    expect(r.changedVersion).toBeUndefined();
    expect(r.messages[1].kind).toBe('error');
  });

  it('uses a clearly labelled linked container when no level above Epic exists (no Premium needed)', async () => {
    const { svc, runId, jira } = await setup({ premium: false });
    await svc.approve(runId, { version: 1, projectKey: 'TF' });
    await publishAll(svc, runId);
    const root = jira.issues[0];
    expect(root.fields.summary).toMatch(/linked container/i);
    expect(root.fields.labels).toContain('traceforge-container');
    const epics = jira.issues.filter((i) => i.fields.issuetype.id === '10004');
    expect(epics.every((e) => !e.fields.parent)).toBe(true); // never misrepresented as native children
    expect(jira.links.filter((l) => l.type === 'Relates' && l.inward === root.key)).toHaveLength(epics.length);
  });

  it('uses the native Initiative parent when the hierarchy supports it', async () => {
    const { svc, runId, jira } = await setup({ premium: true });
    await svc.approve(runId, { version: 1, projectKey: 'TF' });
    await publishAll(svc, runId);
    const root = jira.issues[0];
    expect(root.fields.issuetype.id).toBe('10006');
    const epics = jira.issues.filter((i) => i.fields.issuetype.id === '10004');
    expect(epics.every((e) => e.fields.parent?.key === root.key)).toBe(true);
  });

  it('recovers from a crash after Jira accepted a batch without creating duplicates', async () => {
    const { svc, runId, jira } = await setup({ crashAfterBulkCall: 3 });
    await svc.approve(runId, { version: 1, projectKey: 'TF' });
    await publishAll(svc, runId);
    const plan = (await svc.plan(runId))!;
    expect(jira.issues).toHaveLength(plan.items.length);
    const state = (await svc.publishState(runId))!;
    expect(state.log.some((l) => /Recovered \d+ item/.test(l.message))).toBe(true);
  });

  it('records partial failures and retries only what failed', async () => {
    const { svc, runId, jira } = await setup({ failElementOnce: 5 });
    await svc.approve(runId, { version: 1, projectKey: 'TF' });
    await publishAll(svc, runId);
    let state = (await svc.publishState(runId))!;
    expect(state.status).toBe('partial');
    expect(state.failures.length).toBeGreaterThan(0);
    const before = jira.issues.length;
    await svc.retryPublish(runId);
    await publishAll(svc, runId);
    state = (await svc.publishState(runId))!;
    const plan = (await svc.plan(runId))!;
    expect(state.status).toBe('complete');
    expect(jira.issues).toHaveLength(plan.items.length);
    expect(jira.issues.length - before).toBe(plan.items.length - before);
  });

  it('respects Jira permissions and required fields instead of bypassing them', async () => {
    const denied = await setup({ canCreate: false });
    await expect(denied.svc.approve(denied.runId, { version: 1, projectKey: 'TF' })).rejects.toThrow(/permission/i);
    expect((await denied.svc.getRun(denied.runId)).approval).toBeNull();
    const required = await setup({ requiredCustomField: true });
    await expect(required.svc.approve(required.runId, { version: 1, projectKey: 'TF' })).rejects.toThrow(/requires fields/i);
    const unknown = await setup();
    await expect(unknown.svc.approve(unknown.runId, { version: 1, projectKey: 'NOPE' })).rejects.toThrow(/not found/i);
  });

  it('links dependencies with the correct direction', async () => {
    const { svc, runId, jira } = await setup();
    await svc.approve(runId, { version: 1, projectKey: 'TF' });
    await publishAll(svc, runId);
    const plan = (await svc.plan(runId))!;
    const state = (await svc.publishState(runId))!;
    const dep = plan.items.find((i) => i.dependsOn.length && state.mapping[i.id])!;
    const blocker = state.mapping[dep.dependsOn[0]];
    expect(jira.links.some((l) => l.type === 'Blocks' && l.inward === blocker && l.outward === state.mapping[dep.id])).toBe(true);
  });

  it('publishes only the corrective item after a controlled gap test', async () => {
    const { svc, runId, jira } = await setup();
    await svc.approve(runId, { version: 1, projectKey: 'TF' });
    await publishAll(svc, runId);
    const n = jira.issues.length;
    const g = await svc.gapTest(runId);
    expect(g.afterPercent).toBeLessThan(g.beforePercent);
    const c = await svc.correctGap(runId);
    expect(c.correctedPercent).toBe(g.beforePercent);
    await publishAll(svc, runId);
    expect(jira.issues.length).toBe(n + 1);
    expect(jira.issues.at(-1)!.fields.labels).toContain('traceforge-corrective');
  });

  it('isolates runs per user', async () => {
    const { store, runId, jira } = await setup();
    const other = new TraceForgeService({ store, llm: null, jira: () => jira, user: { accountId: 'u2' } });
    await expect(other.getRun(runId)).rejects.toThrow(ServiceError);
    expect(await other.listRuns()).toHaveLength(0);
  });

  it('generates a valid design PDF and Markdown download', async () => {
    const { svc, runId } = await setup();
    const pdf = await svc.download(runId, 'pdf');
    const bytes = b64ToBytes(pdf.b64);
    expect(new TextDecoder().decode(bytes.slice(0, 5))).toBe('%PDF-');
    expect(bytes.length).toBeGreaterThan(30_000);
    const md = new TextDecoder().decode(b64ToBytes((await svc.download(runId, 'md')).b64));
    expect(md).toMatch(/Executive summary/);
    expect(md).toMatch(/Draft — not approved/);
  });

  it('stores large values in chunks below the KVS value limit', async () => {
    const store = new MemoryStore();
    const big = { s: 'x'.repeat(650_000) };
    await putLarge(store, 'k', big);
    for (const v of store.data.values()) expect(v.length).toBeLessThan(240 * 1024);
    expect((await getLarge<typeof big>(store, 'k'))!.s.length).toBe(650_000);
    await putLarge(store, 'k', { s: 'small' });
    expect([...store.data.keys()].filter((k) => k.startsWith('k#'))).toHaveLength(0);
  });
});
