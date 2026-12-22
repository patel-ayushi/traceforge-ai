/**
 * Seeds an ISOLATED demo database (.data-demo/) for offline verification of engineering planning with the mock
 * planner. It never touches .data/ (your real projects) and makes no network requests.
 *
 *   npx tsx scripts/seed-demo.ts
 *   TRACEFORGE_DATA_DIR=.data-demo LLM_PROVIDER=mock PORT=5179 npx tsx server/main.ts
 */
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { Harness } from '../src/agent/harness';
import { allItems, finalizePlan, RefAllocator } from '../src/agent/plan/compute';
import { PlanService } from '../src/agent/plan/service';
import type { WorkItem } from '../src/agent/plan/types';
import type { DesignState, Project } from '../src/agent/schemas';
import { SqliteRepo } from '../server/db';
import { internalDesign, messagingDesign, PlanMockLlm } from '../tests/agent/planMock';

const ROOT = path.resolve(__dirname, '..');
const DIR = path.join(ROOT, '.data-demo');
if (path.resolve(DIR) === path.join(ROOT, '.data')) throw new Error('Refusing to seed the real data directory.');
fs.rmSync(DIR, { recursive: true, force: true });
const repo = new SqliteRepo(DIR);
const hash = (s: string) => crypto.createHash('sha256').update(s).digest('hex');
const llm = new PlanMockLlm();
const h = new Harness(repo, () => llm, { hash });
const ps = new PlanService(repo, () => llm, { hash });
const now = () => new Date().toISOString();

function seedDesign(design: DesignState): string {
  const id = `prj_demo_${crypto.randomUUID().slice(0, 8)}`;
  const p = { id, title: design.analysis.productName, createdAt: now(), updatedAt: now(), status: 'ready', currentVersion: 0, approvedVersion: null, prd: { title: design.analysis.productName, fileName: 'synthetic-prd.md', format: 'md', charCount: 0, paragraphs: 0, sections: [] }, meta: { fileName: 'synthetic-prd.md', format: 'md', recommendations: [], usage: { requests: 0, promptTokens: 0, completionTokens: 0, cachedRequests: 0 } } } as unknown as Project;
  repo.createProject(p);
  repo.commitVersion({ projectId: id, version: 1, parentVersion: null, createdAt: now(), kind: 'initial', request: 'Synthetic fixture', summary: 'Synthetic approved design (demo fixture)', changes: null, state: design, mode: 'mock' } as never, 0);
  repo.updateProject(id, { currentVersion: 1, approvedVersion: 1 } as never);
  repo.approve({ projectId: id, version: 1, approvedAt: now(), fingerprint: hash(JSON.stringify(design)) });
  return id;
}

async function main() {
  // 1. Orderly (e-commerce) through the full Phase 1 mock pipeline; design approved, plan NOT generated (to show the entry point).
  const { project, job } = h.createProject({ text: fs.readFileSync(path.join(ROOT, 'samples/orderly-oms-prd.md'), 'utf8'), fileName: 'orderly-oms-prd.md', format: 'md' });
  await h.wait(job.id);
  h.approve(project.id, 1);
  // 2. Relay (real-time messaging) with a generated plan.
  const relay = seedDesign(messagingDesign());
  await ps.wait(ps.generate(relay).id);
  // 3. Leave Tracker (small internal app) with a generated plan.
  const leave = seedDesign(internalDesign());
  await ps.wait(ps.generate(leave).id);
  // 4. Large synthetic backlog for rendering checks (1,000+ items).
  const big = seedDesign({ ...messagingDesign(), analysis: { ...messagingDesign().analysis, productName: 'Large backlog fixture' } });
  await ps.wait(ps.generate(big).id);
  const rec = repo.getPlan(big)!;
  const doc = structuredClone(rec.doc);
  const alloc = RefAllocator.forDoc(doc);
  const tpl = allItems(doc).find((i) => i.type === 'task' && i.children.length)!;
  for (const e of doc.initiative.children) for (let k = 0; k < 90; k++) {
    const ref = alloc.next('task');
    const kids = tpl.children.map((c) => ({ ...structuredClone(c), uuid: crypto.randomUUID(), ref: alloc.next('subtask'), parentRef: ref }));
    e.children.push({ ...structuredClone(tpl), uuid: crypto.randomUUID(), ref, parentRef: e.ref, title: `Synthetic task ${ref} for large-backlog rendering checks`, children: kids } as WorkItem);
  }
  doc.planVersion = 2;
  doc.history.idCounters = { ...alloc.counters };
  finalizePlan(doc, repo.getVersion(big, 1)!.state);
  repo.commitPlan({ ...rec, version: 2, kind: 'modification', request: 'Synthetic large backlog (demo fixture, not AI output)', summary: 'Synthetic large backlog', changes: null, doc }, 1);
  console.log(`Seeded ${DIR}`);
  for (const id of [project.id, relay, leave, big]) {
    const v = ps.view(id);
    console.log(`  ${v.title.padEnd(26)} ${id}  plan: ${v.plan ? `v${v.plan.planVersion} · ${allItems(v.plan).length} items` : 'not generated'}`);
  }
  repo.close();
}
main();
