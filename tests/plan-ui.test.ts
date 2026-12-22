import crypto from 'node:crypto';
import { describe, expect, it } from 'vitest';
import { allItems, finalizePlan, RefAllocator } from '../src/agent/plan/compute';
import { PlanService } from '../src/agent/plan/service';
import type { WorkItem } from '../src/agent/plan/types';
import { MemoryRepo } from '../src/agent/repo';
import { buildJsonLines, lineText } from '../static/ui/src/local/plan/jsonLines';
import { messagingDesign, PlanMockLlm } from './agent/planMock';

/** MOCKED: the Raw JSON line model used by the UI, on plans produced by the offline mock planner. */
const hash = (s: string) => crypto.createHash('sha256').update(s).digest('hex');

async function plan() {
  const repo = new MemoryRepo();
  const ps = new PlanService(repo, () => new PlanMockLlm(), { hash });
  const id = `prj_${crypto.randomUUID().slice(0, 8)}`;
  const design = messagingDesign();
  repo.createProject({ id, title: 'Relay', createdAt: '', updatedAt: '', status: 'ready', currentVersion: 0, approvedVersion: null, prd: { title: 'Relay', fileName: 'relay-prd.md', format: 'md' } as never, meta: { recommendations: [], usage: { requests: 0, promptTokens: 0, completionTokens: 0, cachedRequests: 0 } } } as never);
  repo.commitVersion({ projectId: id, version: 1, parentVersion: null, createdAt: '', kind: 'initial', request: '', summary: '', changes: null, state: design, mode: 'mock' } as never, 0);
  repo.approve({ projectId: id, version: 1, approvedAt: '', fingerprint: 'x' });
  const j = await ps.wait(ps.generate(id).id);
  if (j.status !== 'succeeded') throw new Error(JSON.stringify(j.error));
  return { doc: ps.getPlan(id).doc, design };
}

describe('Raw JSON view line model', () => {
  it('renders exactly the downloaded JSON, with a range for every work item', async () => {
    const { doc } = await plan();
    const m = buildJsonLines(doc);
    expect(m.lines.map(lineText).join('\n')).toBe(JSON.stringify(doc, null, 2));
    for (const i of allItems(doc)) {
      const r = m.items.get(i.ref)!;
      expect(r).toBeTruthy();
      const slice = m.lines.slice(r[0], r[1] + 1).map(lineText).join('\n').trim().replace(/^"[^"]+": /, '').replace(/,$/, '');
      expect(JSON.parse(slice).uuid).toBe(i.uuid);
      expect(m.owner[r[0] + 1]).toBe(i.ref);
    }
    // Identity first: a selected item's object starts with its reference.
    const t = m.items.get('TASK-001')!;
    expect(lineText(m.lines[t[0] + 1]).trim()).toBe('"ref": "TASK-001",');
    // Folding metadata is consistent.
    for (const [k, l] of m.lines.entries()) if (l.foldEnd !== undefined) expect(l.foldEnd).toBeGreaterThan(k);
  });

  it('large backlog: 2,700+ items build quickly', async () => {
    const { doc, design } = await plan();
    const alloc = RefAllocator.forDoc(doc);
    const tpl = allItems(doc).find((i) => i.type === 'task' && i.children.length)!;
    for (const e of doc.initiative.children) for (let k = 0; k < 90; k++) {
      const ref = alloc.next('task');
      e.children.push({ ...structuredClone(tpl), uuid: crypto.randomUUID(), ref, title: `Synthetic ${ref}`, children: tpl.children.map((c) => ({ ...structuredClone(c), uuid: crypto.randomUUID(), ref: alloc.next('subtask') })) } as WorkItem);
    }
    finalizePlan(doc, design);
    expect(allItems(doc).length).toBeGreaterThan(2500);
    const t0 = performance.now();
    const m = buildJsonLines(doc);
    expect(performance.now() - t0).toBeLessThan(1500);
    expect(m.lines.length).toBeGreaterThan(100_000);
    expect(m.items.size).toBe(allItems(doc).length);
  });
});
