import { describe, expect, it } from 'vitest';
import { integrationDoc, orderlyDoc } from './fixtures';
import { DIRECT, JiraSite, STANDARD, WITH_FEATURE, type SiteOptions } from './jiraSite';
import type { PlanDoc } from '../../src/agent/plan/types';
import { discover, searchProjects } from '../../src/publish/discovery';
import { buildLinks, preflight, type MappingChoices } from '../../src/publish/mapping';
import { identityOf, newPublication, publicationView, publishStep, resumePublication, stagesOf, type Publication } from '../../src/publish/publisher';

const files = () => [
  { id: 'prd' as const, label: 'PRD', name: 'prd.md', mime: 'text/markdown', size: 5, source: 'kv:1', status: 'pending' as const },
  { id: 'design' as const, label: 'Design', name: 'design.pdf', mime: 'application/pdf', size: 7, source: 'u/x', status: 'pending' as const },
];

async function setup(o: SiteOptions = {}, doc: PlanDoc = integrationDoc(), choices: MappingChoices = {}) {
  const jira = new JiraSite(o);
  const d = await discover(jira, 'DEMO');
  const pf = preflight(d, doc, choices);
  const clock = { t: 1_800_000_000_000 };
  const make = () => newPublication({ id: 'pub_0123456789abcdef', identity: identityOf({ site: d.site, projectId: doc.projectId, planId: doc.planId, planVersion: doc.planVersion, jiraProjectId: d.project.id }), account: 'a', doc, discovery: d, mapping: pf.mapping!, files: files(), fallbacks: pf.fallbacks, now: clock.t });
  const saves: string[] = [];
  const io = { now: () => clock.t, save: async (p: Publication) => { saves.push(JSON.stringify(p)); }, file: async (s: string): Promise<Uint8Array | null> => new Uint8Array(s === 'kv:1' ? 5 : 7).fill(65) };
  const run = async (p: Publication, max = 400) => {
    for (let i = 0; i < max && p.status === 'running'; i++) { await publishStep(jira, p, doc, io); if (p.notBefore) clock.t = p.notBefore; else clock.t += 100; }
    return p;
  };
  return { jira, d, pf, make, io, run, clock, saves, doc };
}
const parentType = (jira: JiraSite, ref: string) => { const i = jira.byRef(ref)[0]; return jira.issues.find((x) => x.id === i.fields.parent?.id)?.type.name ?? null; };

describe('Jira discovery', () => {
  it('finds projects and reads types, levels, fields, permissions and link types without assumptions', async () => {
    const { d, jira } = await setup();
    expect((await searchProjects(jira, 'demo')).projects[0]).toMatchObject({ key: 'DEMO', managed: 'company-managed' });
    expect((await searchProjects(jira, 'nothing')).projects).toEqual([]);
    expect(d.types.map((t) => [t.name, t.level])).toContainEqual(['Initiative', 3]);
    expect(d.fields['2'].storyPoints).toEqual({ id: 'customfield_77', name: 'Story Points' });
    expect(d.links.blocks).toBe('Blocks');
  });
  it('discovers the story point field of team-managed projects', async () => {
    const { d } = await setup({ style: 'next-gen', storyPoints: 'customfield_5' });
    expect(d.project.managed).toBe('team-managed');
    expect(d.fields['2'].storyPoints).toEqual({ id: 'customfield_5', name: 'Story point estimate' });
  });
});

describe('hierarchy mapping', () => {
  it('A: Initiative directly above Epic', async () => {
    const s = await setup({ types: DIRECT });
    expect(s.pf.mapping!.scenario).toBe('direct');
    const p = await s.run(s.make());
    expect(p.status).toBe('complete');
    expect(s.jira.issues).toHaveLength(6);
    expect(parentType(s.jira, 'EPIC-001')).toBe('Initiative');
  });
  it('B: adds one Feature between Initiative and Epic: seven items, one per type', async () => {
    const s = await setup({ types: WITH_FEATURE });
    expect(s.pf.mapping!.chain).toEqual(['Initiative', 'Feature', 'Epic', 'Story / Task / Bug', 'Subtask']);
    expect(s.pf.added).toHaveLength(1);
    const p = await s.run(s.make());
    expect(p.status).toBe('complete');
    expect(s.jira.issues.map((i) => i.type.name).sort()).toEqual(['Bug', 'Epic', 'Feature', 'Initiative', 'Story', 'Subtask', 'Task']);
    expect(s.jira.issues.every((i) => i.fields.summary.startsWith('[TraceForge Integration Test]'))).toBe(true);
    expect([parentType(s.jira, 'EPIC-001'), parentType(s.jira, 'CONTAINER-L2'), parentType(s.jira, 'STORY-001'), parentType(s.jira, 'SUB-001')]).toEqual(['Feature', 'Initiative', 'Epic', 'Story']);
  });
  it('C: without an Initiative type publishing starts at Epics and says so; documents go to the first Epic', async () => {
    const s = await setup({ types: STANDARD });
    expect(s.pf.mapping!.scenario).toBe('no-initiative');
    expect(s.pf.mapping!.notes.join(' ')).toMatch(/starts at Epics/);
    const p = await s.run(s.make());
    expect(p.status).toBe('complete');
    expect(s.jira.byRef('INIT-001')).toHaveLength(0);
    expect(s.jira.byRef('EPIC-001')[0].attachments).toHaveLength(2);
  });
  it('an Initiative that cannot reach Epics is not used', async () => {
    const s = await setup({ types: [{ id: '30', name: 'Initiative', level: 3 }, ...STANDARD] });
    expect(s.pf.mapping!.scenario).toBe('no-initiative');
    expect(s.pf.mapping!.notes.join(' ')).toMatch(/level 2/);
  });
  it('D: several intermediate types give a default and accept another choice', async () => {
    const types = [...WITH_FEATURE, { id: '22', name: 'Project', level: 2 }];
    const s = await setup({ types });
    expect(s.pf.mapping!.intermediates[0].name).toBe('Feature');
    expect(s.pf.mapping!.levelOptions[2]).toHaveLength(2);
    expect((await setup({ types }, integrationDoc(), { levels: { 2: '22' } })).pf.mapping!.intermediates[0].name).toBe('Project');
    expect((await setup({ types }, integrationDoc(), { initiative: 'none' })).pf.mapping!.scenario).toBe('no-initiative');
  });
  it('E: missing Bug and Subtask types are substituted and connected, never dropped', async () => {
    const s = await setup({ types: WITH_FEATURE.filter((t) => !['Bug', 'Subtask'].includes(t.name)) });
    expect(s.pf.mapping!.notes.join(' ')).toMatch(/no Bug work type/);
    const p = await s.run(s.make());
    expect(p.status).toBe('complete');
    expect(s.jira.issues).toHaveLength(7);
    expect(s.jira.byRef('SUB-001')[0].fields.labels).toContain('traceforge-subtask');
    expect(s.jira.links.some((l) => l.type === 'Relates')).toBe(true);
  });
});

describe('preflight', () => {
  it('blocks on an unknown mandatory field before anything is written', async () => {
    const s = await setup({ types: WITH_FEATURE.map((t) => (t.name === 'Story' ? { ...t, required: ['Cost centre'] } : t)) });
    expect(s.pf.blockers.join(' ')).toMatch(/Story requires “Cost centre”/);
    expect(s.jira.issues).toHaveLength(0);
  });
  it('blocks without the create permission; missing optional permissions only warn', async () => {
    expect((await setup({ deny: ['CREATE_ISSUES'] })).pf.blockers.join(' ')).toMatch(/Create work items/);
    const s = await setup({ deny: ['LINK_ISSUES', 'CREATE_ATTACHMENTS'] });
    expect(s.pf.blockers).toEqual([]);
    expect(s.pf.warnings).toHaveLength(2);
    const p = await s.run(s.make());
    expect(p.status).toBe('complete');
    expect(p.files.every((f) => f.status === 'skipped' && f.note)).toBe(true);
  });
  it('counts agree with the items that get created', async () => {
    const s = await setup({}, orderlyDoc());
    expect(s.pf.counts.reduce((n, c) => n + c.count, 0)).toBe(s.pf.total);
    const p = await s.run(s.make());
    expect(p.status).toBe('complete');
    expect(s.jira.issues).toHaveLength(s.pf.total);
    expect(s.jira.links).toHaveLength(s.pf.links);
  });
});

describe('created work items', () => {
  it('writes readable descriptions, estimates, priority, labels and TraceForge metadata; no assignee and no JSON', async () => {
    const s = await setup();
    await s.run(s.make());
    const story = s.jira.byRef('STORY-001')[0];
    const text = JSON.stringify(story.fields.description);
    expect(story.fields.description).toMatchObject({ type: 'doc', version: 1 });
    expect(text).toContain('STORY-001');
    expect(text).toMatch(/Acceptance criteria/i);
    expect(text).not.toMatch(/acceptanceCriteria|undefined|\[object/);
    expect(story.fields.customfield_77).toBe(3);
    expect(story.fields.priority.name).toBeTruthy();
    expect(story.fields.assignee).toBeUndefined();
    expect(story.property).toMatchObject({ ref: 'STORY-001', planVersion: 1 });
    expect(s.jira.byRef('SUB-001')[0].fields.timetracking).toEqual({ originalEstimate: '3h' });
    // The parent has a subtask with time, so it gets none itself (no double counting).
    expect(story.fields.timetracking).toBeUndefined();
  });
  it('writes story points in the description when the site has no such field, and reports it', async () => {
    const s = await setup({ storyPoints: null });
    expect(s.pf.fallbacks.join(' ')).toMatch(/story point/i);
    await s.run(s.make());
    const texts = [...JSON.stringify(s.jira.byRef('STORY-001')[0].fields.description).matchAll(/"text":"([^"]*)"/g)].map((m) => m[1]).join('');
    expect(texts).toContain('Story points: 3');
  });
  it('sets story points through the board when only the create form lacks the field', async () => {
    const s = await setup({ storyPoints: null, boardPoints: 'customfield_9' });
    expect(s.pf.fallbacks.join(' ')).toMatch(/through the project's board/);
    s.jira.fail(/PUT .*estimation/, 429);
    s.jira.fail(/PUT .*estimation/, 'drop');
    const p = await s.run(s.make());
    expect(p.status).toBe('complete');
    expect(Object.fromEntries(s.jira.points)).toEqual({ 'STORY-001': '3', 'TASK-001': '2', 'BUG-001': '1' });
    expect(stagesOf(p).find((x) => x.id === 'estimates')).toMatchObject({ done: 3, total: 3, status: 'done' });
  });
  it('never writes points into a board that estimates in another field, and stays complete', async () => {
    for (const o of [{ boardEstimates: 'timeoriginalestimate' }, {}]) {
      const s = await setup({ storyPoints: null, boardPoints: 'customfield_9', ...o });
      if (!o.boardEstimates) s.jira.fail(/PUT .*estimation/, 403, 3);
      const p = await s.run(s.make());
      expect(p.status).toBe('complete');
      expect(s.jira.points.size).toBe(0);
      expect(p.fallbacks.join(' ')).toMatch(/could not be set/);
    }
  });
  it('creates every parent before its children and links blocker to blocked once', async () => {
    const s = await setup({}, orderlyDoc());
    await s.run(s.make());
    s.jira.issues.forEach((i, n) => i.fields.parent && expect(s.jira.issues.findIndex((x) => x.id === i.fields.parent.id)).toBeLessThan(n));
    const t = await setup();
    await t.run(t.make());
    expect(t.jira.links).toEqual([{ type: 'Blocks', inward: t.jira.byRef('TASK-001')[0].key, outward: t.jira.byRef('STORY-001')[0].key }]);
  });
  it('drops self references, duplicates, unknown items and cycles', async () => {
    const doc = integrationDoc();
    const dep = (from: string, to: string) => ({ ...doc.dependencies[0], from, to });
    doc.dependencies = [dep('TASK-001', 'STORY-001'), dep('TASK-001', 'STORY-001'), dep('STORY-001', 'STORY-001'), dep('STORY-001', 'BUG-001'), dep('BUG-001', 'TASK-001'), dep('TASK-001', 'TASK-999')];
    const s = await setup();
    const r = buildLinks(doc, s.pf.items, s.d.links);
    expect(r.links.map((l) => `${l.from}>${l.to}`)).toEqual(['TASK-001>STORY-001', 'STORY-001>BUG-001']);
    expect(r.problems).toHaveLength(3);
  });
  it('does not change the approved plan and keeps original references', async () => {
    const doc = orderlyDoc();
    const before = JSON.stringify(doc);
    const s = await setup({}, doc);
    const p = await s.run(s.make());
    expect(JSON.stringify(doc)).toBe(before);
    expect(p.items.every((i) => i.key && i.id && i.at)).toBe(true);
    expect(p.items.map((i) => i.ref)).toContain('EPIC-001');
  });
  it('attaches the documents to the Initiative with correct name and type', async () => {
    const s = await setup();
    await s.run(s.make());
    expect(s.jira.byRef('INIT-001')[0].attachments.map((a) => [a.filename, a.mimeType, a.size])).toEqual([['prd.md', 'text/markdown', 5], ['design.pdf', 'application/pdf', 7]]);
  });
});

const noDuplicates = (jira: JiraSite, total: number) => { expect(jira.issues).toHaveLength(total); expect(new Set(jira.issues.map((i) => i.property.ref)).size).toBe(total); };

describe('recovery and idempotency', () => {
  it('a lost answer to a create request is reconciled, not repeated', async () => {
    const s = await setup({}, orderlyDoc());
    for (let i = 0; i < 3; i++) s.jira.fail(/issue\/bulk$/, 'lost');
    const p = await s.run(s.make());
    expect(p.status).toBe('complete');
    noDuplicates(s.jira, s.pf.total);
  });
  it('waits for a slow search index before it creates anything again', async () => {
    const s = await setup();
    s.jira.fail(/issue\/bulk$/, 'lost');
    s.jira.hidden = 2;
    const p = await s.run(s.make());
    expect(p.status).toBe('complete');
    noDuplicates(s.jira, 7);
  });
  it('creates the items when the request never reached Jira, also after a server error', async () => {
    const s = await setup();
    s.jira.fail(/issue\/bulk$/, 'drop');
    s.jira.fail(/issue\/bulk$/, 500);
    const p = await s.run(s.make());
    expect(p.status).toBe('complete');
    noDuplicates(s.jira, 7);
  });
  it('continues from the last saved state after the function was killed at any point', async () => {
    const s = await setup();
    await s.run(s.make());
    const states = s.saves.slice();
    // The process dies right after each save: the saved state continues against the site as it was at that moment.
    for (const at of [0, 1, 2, 3, 5, 8, states.length - 2]) {
      const t = await setup();
      const p = t.make();
      let n = 0;
      const io = { ...t.io, save: async (x: Publication) => { await t.io.save(x); if (n++ === at) throw new Error('killed'); } };
      try { while (p.status === 'running') { await publishStep(t.jira, p, t.doc, io); t.clock.t += 100; } } catch { /* killed */ }
      const q = await t.run(JSON.parse(t.saves.at(-1)!) as Publication);
      expect(q.status).toBe('complete');
      noDuplicates(t.jira, 7);
      expect(t.jira.byRef('INIT-001')[0].attachments).toHaveLength(2);
    }
  });
  it('honours HTTP 429 with a stored waiting time and no request before it ends', async () => {
    const s = await setup();
    s.jira.fail(/issue\/bulk$/, 429);
    const p = s.make();
    await publishStep(s.jira, p, s.doc, s.io);
    expect(p.notBefore! - s.clock.t).toBe(5000);
    const calls = s.jira.log.length;
    await publishStep(s.jira, p, s.doc, s.io);
    expect(s.jira.log).toHaveLength(calls);
    expect((await s.run(p)).status).toBe('complete');
    noDuplicates(s.jira, 7);
  });
  it('failed attachments make it partial; resuming attaches only what is missing', async () => {
    const s = await setup();
    s.jira.fail(/ATTACH design/, 500);
    const p = await s.run(s.make());
    expect(p.status).toBe('partial');
    expect(p.problem).toMatch(/1 document/);
    await s.run(resumePublication(p));
    expect(p.status).toBe('complete');
    noDuplicates(s.jira, 7);
    expect(s.jira.byRef('INIT-001')[0].attachments).toHaveLength(2);
  });
  it('an upload whose answer was lost is not attached twice', async () => {
    const s = await setup();
    s.jira.fail(/ATTACH prd/, 'lost');
    const p = await s.run(s.make());
    expect(p.status).toBe('partial');
    await s.run(resumePublication(p));
    expect(p.status).toBe('complete');
    expect(s.jira.byRef('INIT-001')[0].attachments).toHaveLength(2);
  });
  it('permission loss in the middle stops with a clear reason, keeps created items and can be resumed', async () => {
    const s = await setup();
    const p = s.make();
    await publishStep(s.jira, p, s.doc, s.io);
    s.jira.fail(/issue\/bulk$/, 403);
    await s.run(p);
    expect(p.status).toBe('partial');
    expect(p.problem).toMatch(/permission/);
    expect(s.jira.issues).toHaveLength(1);
    await s.run(resumePublication(p));
    expect(p.status).toBe('complete');
    noDuplicates(s.jira, 7);
  });
  it('running a finished publication again does nothing', async () => {
    const s = await setup();
    const p = await s.run(s.make());
    const n = s.jira.log.length;
    await publishStep(s.jira, p, s.doc, s.io);
    expect(s.jira.log).toHaveLength(n);
  });
  it('never reports more progress than Jira confirmed', async () => {
    const s = await setup({}, orderlyDoc());
    const p = s.make();
    for (let i = 0; i < 400 && p.status === 'running'; i++) {
      await publishStep(s.jira, p, s.doc, s.io);
      s.clock.t = p.notBefore ?? s.clock.t + 100;
      const st = stagesOf(p).filter((x) => ['initiative', 'containers', 'epics', 'items', 'subtasks'].includes(x.id));
      expect(st.reduce((n, x) => n + x.done, 0)).toBe(s.jira.issues.length);
    }
    expect(stagesOf(p).every((x) => x.status === 'done' && x.done === x.total)).toBe(true);
    const v = JSON.stringify(publicationView(p));
    expect(v).not.toContain('kv:1');
    expect(v).not.toContain('customfield');
  });
});
