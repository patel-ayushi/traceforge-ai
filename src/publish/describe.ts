import type { PlanDoc, WorkItem } from '../agent/plan/types';
import type { TypeFields } from './discovery';
import type { PubItem } from './mapping';

/**
 * Readable Jira descriptions (Atlassian Document Format) from the approved plan. Text from the plan is always
 * inserted as plain text nodes, so nothing in a PRD or an AI answer can become markup, links or mentions.
 */
type Node = Record<string, unknown>;

const clean = (s: string, n = 4000) => {
  const v = String(s ?? '').replace(/[\u0000-\u0008\u000b\u000c\u000e-\u001f]/g, '').trim();
  return v.length > n ? `${v.slice(0, n - 1)}…` : v;
};
const text = (t: string, mark?: string): Node => ({ type: 'text', text: t, ...(mark ? { marks: [{ type: mark }] } : {}) });
const para = (...c: Node[]): Node => ({ type: 'paragraph', content: c });
const h = (t: string): Node => ({ type: 'heading', attrs: { level: 3 }, content: [text(t)] });
const list = (items: Node[][]): Node => ({ type: 'bulletList', content: items.map((c) => ({ type: 'listItem', content: [para(...c)] })) });
const fact = (k: string, v: string): Node[] => [text(`${k}: `, 'strong'), text(clean(v, 1500))];
const paras = (t: string): Node[] => clean(t).split(/\n{2,}|\n(?=[-•])/).map((x) => x.trim()).filter(Boolean).map((x) => para(text(x)));

const range = (lo: number, hi: number) => (lo === hi ? `${lo} h` : `${lo}–${hi} h`);

export interface DescribeContext {
  doc: PlanDoc;
  fields: TypeFields;
  /** Dependencies shown in the text only when they cannot be created as links. */
  linksAvailable: boolean;
}

export function describeItem(i: PubItem, w: WorkItem | null, c: DescribeContext): Node {
  const { doc, fields } = c;
  const out: Node[] = [];
  const source = `design v${doc.source.designVersion}, engineering plan v${doc.planVersion}`;
  if (!w) {
    out.push(para(text(`Groups the epics of “${clean(doc.initiative.title, 200)}”. This Jira site needs a ${i.typeName} between the Initiative and its Epics, so TraceForge added it. It holds no work of its own.`)));
    out.push(para(text(`TraceForge ${i.ref} · ${source}`, 'em')));
    return { type: 'doc', version: 1, content: out };
  }
  out.push(...paras(w.description || w.title));
  if (w.expectedOutcome) out.push(h('Expected outcome'), ...paras(w.expectedOutcome));
  if (w.acceptanceCriteria.length) out.push(h('Acceptance criteria'), list(w.acceptanceCriteria.map((a) => [text(clean(a, 1000) || '-')])));
  if (w.implementationNotes) out.push(h('Implementation notes'), ...paras(w.implementationNotes));

  const facts: Node[][] = [];
  if (w.role) facts.push(fact('Suggested role', w.role));
  if (w.storyPoints !== null && !fields.storyPoints) facts.push(fact('Story points', String(w.storyPoints)));
  if (w.children.length && w.rollup.countedFrom === 'children') facts.push(fact('Estimated effort of child items', `${range(w.rollup.hoursLow, w.rollup.hoursHigh)}${w.type === 'epic' || w.type === 'initiative' ? `, ${w.rollup.storyPoints} story points` : ''}`));
  else if (w.estimate) facts.push(fact('Estimated effort', `${range(w.estimate.hoursLow, w.estimate.hoursHigh)} (${w.estimate.confidence} confidence)`));
  if (!fields.priority?.length) facts.push(fact('Priority', w.priority));
  if (w.externalWait) facts.push(fact('External wait', `${w.externalWait.days} day(s): ${w.externalWait.reason}`));
  if (!c.linksAvailable) {
    const deps = doc.dependencies.filter((d) => d.to === w.ref && d.type === 'blocks').map((d) => d.from);
    if (deps.length) facts.push(fact('Depends on', deps.join(', ')));
  }
  if (facts.length) out.push(h('Planning'), list(facts));

  const trace: Node[][] = [];
  const comps = w.trace.components.slice(0, 12);
  if (w.trace.requirements.length) trace.push(fact('Requirements', w.trace.requirements.join(', ')));
  if (w.trace.decisions.length) trace.push(fact('Architecture decisions', w.trace.decisions.join(', ')));
  if (comps.length) trace.push(fact('Components', comps.join(', ')));
  if (trace.length) out.push(h('Traceability'), list(trace));
  out.push(para(text(`TraceForge ${w.ref} · ${source}`, 'em')));
  return { type: 'doc', version: 1, content: out };
}
