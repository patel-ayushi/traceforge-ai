import type { PlanDoc, WiType, WorkItem } from '../agent/plan/types';
import { PERMISSIONS, type Discovery, type PermissionKey, type TypeInfo } from './discovery';

/**
 * Deterministic mapping from the engineering plan's logical hierarchy (Initiative → Epic → Story/Task/Bug → Subtask)
 * to the work types a Jira project really offers. No AI is involved and the plan document is never changed.
 *
 * Jira accepts a parent only from exactly one level above, so when the site's Initiative type sits more than one
 * level above Epic (for example Initiative 3, Feature 2, Epic 1) one container per missing level is introduced.
 */

export interface MappingChoices {
  /** Work type id for the Initiative, or 'none' to start at Epics. */
  initiative?: string;
  /** Work type id per intermediate hierarchy level. */
  levels?: Record<string, string>;
}

export interface HierarchyMapping {
  scenario: 'direct' | 'intermediate' | 'no-initiative';
  initiative: TypeInfo | null;
  /** Containers between the Initiative and the Epics, highest level first. */
  intermediates: TypeInfo[];
  types: Record<Exclude<WiType, 'initiative'>, TypeInfo>;
  /** Plan types the project cannot represent natively; parents then become "relates to" links. */
  substitutes: Partial<Record<WiType, string>>;
  initiativeOptions: TypeInfo[];
  levelOptions: Record<string, TypeInfo[]>;
  chain: string[];
  notes: string[];
}

const byName = (list: TypeInfo[], ...res: RegExp[]) => res.map((re) => list.find((t) => re.test(t.name))).find(Boolean);

export function mapHierarchy(d: Discovery, choices: MappingChoices = {}): { mapping: HierarchyMapping | null; blockers: string[] } {
  const at = (l: number) => d.types.filter((t) => t.level === l);
  const notes: string[] = [];
  const substitutes: HierarchyMapping['substitutes'] = {};
  const key = d.project.key;

  const standard = at(0);
  if (!standard.length) return { mapping: null, blockers: [`${key} has no standard work type (such as Story or Task) that you can create.`] };
  const fallback = byName(standard, /^task$/i, /^story$/i) ?? standard.find((t) => !/bug/i.test(t.name)) ?? standard[0];
  const pick = (type: 'story' | 'task' | 'bug', re: RegExp, label: string) => {
    const t = byName(standard, re);
    if (t) return t;
    substitutes[type] = label;
    notes.push(`${key} has no ${label} work type: ${type === 'story' ? 'stories' : `${type}s`} are created as ${fallback.name} and labelled “traceforge-${type}”.`);
    return fallback;
  };
  const story = pick('story', /^(user )?story$/i, 'Story');
  const task = pick('task', /^task$/i, 'Task');
  const bug = pick('bug', /^(bug|defect)$/i, 'Bug');

  const epic = byName(at(1), /^epic$/i) ?? at(1)[0] ?? null;
  if (!epic) {
    substitutes.epic = 'Epic';
    notes.push(`${key} has no Epic work type: epics are created as ${fallback.name} labelled “traceforge-epic”, and their work items are connected with “relates to” links instead of a parent.`);
  } else if (!/^epic$/i.test(epic.name)) notes.push(`Epics are created as ${epic.name}, the work type at the Epic level of this project.`);
  const subtask = at(-1).find((t) => /^sub-?task$/i.test(t.name)) ?? at(-1)[0] ?? null;
  if (!subtask) {
    substitutes.subtask = 'Subtask';
    notes.push(`${key} has no subtask type: subtasks are created as ${fallback.name} items under the same Epic, labelled “traceforge-subtask”, and connected to their work item with a “relates to” link.`);
  }

  // Above Epic. Every type at level 2+ whose chain down to Epic can be filled is a possible Initiative.
  const above = d.types.filter((t) => t.level >= 2).sort((a, b) => a.level - b.level);
  const reachable = epic ? above.filter((t) => Array.from({ length: t.level - 2 }, (_, i) => i + 2).every((l) => at(l).length)) : [];
  const named = byName(reachable, /^initiative$/i, /initiative/i);
  let initiative: TypeInfo | null = null;
  if (choices.initiative === 'none') initiative = null;
  else if (choices.initiative) initiative = reachable.find((t) => t.id === choices.initiative) ?? named ?? null;
  else initiative = named ?? null;

  const intermediates: TypeInfo[] = [];
  const levelOptions: HierarchyMapping['levelOptions'] = {};
  if (initiative) {
    for (let l = initiative.level - 1; l >= 2; l--) {
      const options = at(l);
      levelOptions[l] = options;
      const t = options.find((o) => o.id === choices.levels?.[l]) ?? byName(options, /^feature$/i, /feature/i, /capability|theme|project/i) ?? options[0];
      intermediates.push(t);
    }
    if (intermediates.length) notes.push(`In this Jira site ${initiative.name} cannot be the direct parent of ${epic!.name}. TraceForge adds ${intermediates.length === 1 ? `one ${intermediates[0].name}` : intermediates.map((t) => `one ${t.name}`).join(' and ')} between them. The engineering plan itself does not change.`);
    if (!/initiative/i.test(initiative.name)) notes.push(`The plan's Initiative is created as ${initiative.name}, as you selected.`);
  } else {
    const unreachable = byName(above, /initiative/i);
    if (choices.initiative === 'none') notes.push('You chose to start at Epics. The Initiative stays in TraceForge, and all work items share one label.');
    else if (unreachable) notes.push(`${unreachable.name} exists here, but ${key} has no work type at hierarchy level ${Array.from({ length: unreachable.level - 2 }, (_, i) => i + 2).find((l) => !at(l).length)}, so it cannot be connected to Epics. Publishing starts at Epics; all work items share one label.`);
    else notes.push(`${key} has no Initiative work type${reachable.length ? ` (you can use ${reachable.map((t) => t.name).join(' or ')} instead)` : ''}. Publishing starts at Epics; the Initiative stays in TraceForge and all work items share one label.`);
  }
  if ((substitutes.epic || substitutes.subtask) && !d.links.relates) notes.push('This site has no “Relates” link type, so those connections are written in the descriptions only.');

  const mapping: HierarchyMapping = {
    scenario: !initiative ? 'no-initiative' : intermediates.length ? 'intermediate' : 'direct',
    initiative,
    intermediates,
    types: { epic: epic ?? fallback, story, task, bug, subtask: subtask ?? fallback },
    substitutes,
    initiativeOptions: reachable,
    levelOptions,
    chain: [...(initiative ? [initiative.name] : []), ...intermediates.map((t) => t.name), (epic ?? fallback).name, [...new Set([story.name, task.name, bug.name])].join(' / '), (subtask ?? fallback).name],
    notes,
  };
  return { mapping, blockers: [] };
}

// ───────────────────────── publication items ─────────────────────────

export type PubKind = WiType | 'container';
export interface PubItem {
  /** Plan reference (EPIC-001) or a container reference (CONTAINER-L2). */
  ref: string;
  uuid: string;
  kind: PubKind;
  title: string;
  typeId: string;
  typeName: string;
  /** Creation order group: parents always have a lower number than their children. */
  order: number;
  /** Native Jira parent (reference), or null at the top. */
  parent: string | null;
  /** Logical parent when Jira cannot express it natively; becomes a "relates to" link. */
  relatedParent: string | null;
  status: 'pending' | 'created' | 'failed';
  id?: string;
  key?: string;
  at?: string;
  error?: string;
}
export interface PubLink {
  from: string;
  to: string;
  /** blocks: `from` blocks `to`. */
  kind: 'blocks' | 'relates';
  type: string;
  status: 'pending' | 'linked' | 'failed';
  error?: string;
}

export function buildItems(doc: PlanDoc, m: HierarchyMapping): PubItem[] {
  const out: PubItem[] = [];
  const add = (x: Omit<PubItem, 'status'>) => out.push({ ...x, status: 'pending' });
  const base = 1 + m.intermediates.length;
  let top: string | null = null;
  if (m.initiative) {
    const i = doc.initiative;
    add({ ref: i.ref, uuid: i.uuid, kind: 'initiative', title: i.title, typeId: m.initiative.id, typeName: m.initiative.name, order: 0, parent: null, relatedParent: null });
    top = i.ref;
    m.intermediates.forEach((t, n) => {
      const ref = `CONTAINER-L${t.level}`;
      add({ ref, uuid: `${i.uuid}:${ref}`, kind: 'container', title: `${doc.source.product} Implementation${n ? ` (${t.name})` : ''}`, typeId: t.id, typeName: t.name, order: 1 + n, parent: top, relatedParent: null });
      top = ref;
    });
  }
  for (const e of doc.initiative.children) {
    const native = !m.substitutes.epic;
    add({ ref: e.ref, uuid: e.uuid, kind: 'epic', title: e.title, typeId: m.types.epic.id, typeName: m.types.epic.name, order: base, parent: native ? top : null, relatedParent: null });
    for (const w of e.children) {
      const t = m.types[w.type as 'story' | 'task' | 'bug'];
      add({ ref: w.ref, uuid: w.uuid, kind: w.type, title: w.title, typeId: t.id, typeName: t.name, order: base + 1, parent: native ? e.ref : null, relatedParent: native ? null : e.ref });
      for (const s of w.children) {
        const asSub = !m.substitutes.subtask;
        add({ ref: s.ref, uuid: s.uuid, kind: 'subtask', title: s.title, typeId: m.types.subtask.id, typeName: m.types.subtask.name, order: base + 2, parent: asSub ? w.ref : native ? e.ref : null, relatedParent: asSub ? null : w.ref });
      }
    }
  }
  return out;
}

/** Dependency links from the plan. Self references, duplicates, unknown items and cycles are dropped and reported. */
export function buildLinks(doc: PlanDoc, items: PubItem[], links: Discovery['links']): { links: PubLink[]; problems: string[] } {
  const known = new Set(items.map((i) => i.ref));
  const out: PubLink[] = [];
  const problems: string[] = [];
  const seen = new Set<string>();
  const next = new Map<string, string[]>();
  const reaches = (from: string, to: string) => {
    const stack = [from];
    const done = new Set<string>();
    while (stack.length) {
      const x = stack.pop()!;
      if (x === to) return true;
      if (done.has(x)) continue;
      done.add(x);
      stack.push(...(next.get(x) ?? []));
    }
    return false;
  };
  for (const d of doc.dependencies) {
    const kind = d.type === 'blocks' ? 'blocks' : 'relates';
    const id = kind === 'blocks' ? `${d.from}>${d.to}` : [d.from, d.to].sort().join('~');
    if (d.from === d.to) { problems.push(`${d.from} depends on itself; the link is skipped.`); continue; }
    if (!known.has(d.from) || !known.has(d.to)) { problems.push(`The dependency ${d.from} → ${d.to} refers to an item that is not published; it is skipped.`); continue; }
    if (seen.has(id)) continue;
    seen.add(id);
    if (kind === 'blocks') {
      if (reaches(d.to, d.from)) { problems.push(`The dependency ${d.from} → ${d.to} would close a circle; it is skipped.`); continue; }
      next.set(d.from, [...(next.get(d.from) ?? []), d.to]);
    }
    const type = links[kind];
    if (type) out.push({ from: d.from, to: d.to, kind, type, status: 'pending' });
  }
  if (links.relates) for (const i of items) if (i.relatedParent) out.push({ from: i.relatedParent, to: i.ref, kind: 'relates', type: links.relates, status: 'pending' });
  return { links: out, problems };
}

/** Scrum boards can set story points although the field is missing on the create form. */
export const canEstimateOnBoard = (d: Discovery) => d.board?.type === 'scrum' && d.pointFields.length > 0;

// ───────────────────────── preflight ─────────────────────────

export interface Preflight {
  site: string;
  project: Discovery['project'];
  mapping: HierarchyMapping | null;
  counts: { label: string; kind: PubKind; type: string; count: number }[];
  total: number;
  links: number;
  storyPoints: number;
  added: { ref: string; title: string; type: string }[];
  fallbacks: string[];
  /** Must be resolved before publishing. */
  blockers: string[];
  warnings: string[];
  permissions: { key: PermissionKey; label: string; granted: boolean; needed: 'required' | 'optional' }[];
  items: PubItem[];
}

const LABEL: Record<PubKind, [one: string, many: string]> = { initiative: ['Initiative', 'Initiatives'], container: ['Added container', 'Added containers'], epic: ['Epic', 'Epics'], story: ['Story', 'Stories'], task: ['Task', 'Tasks'], bug: ['Bug', 'Bugs'], subtask: ['Subtask', 'Subtasks'] };

export function preflight(d: Discovery, doc: PlanDoc, choices: MappingChoices = {}): Preflight {
  const { mapping, blockers } = mapHierarchy(d, choices);
  const warnings: string[] = [];
  const fallbacks: string[] = [];
  const permissions: Preflight['permissions'] = (Object.keys(PERMISSIONS) as PermissionKey[]).map((key) => ({ key, label: PERMISSIONS[key], granted: d.permissions[key], needed: key === 'BROWSE_PROJECTS' || key === 'CREATE_ISSUES' ? 'required' : 'optional' }));
  for (const p of permissions) if (!p.granted && p.needed === 'required') blockers.push(`You do not have the “${p.label}” permission in ${d.project.key}. Ask a Jira admin for it, or choose another project.`);
  if (!d.permissions.LINK_ISSUES) warnings.push('You may not link work items here, so dependencies are written in the descriptions only.');
  if (!d.permissions.CREATE_ATTACHMENTS) warnings.push('You may not add attachments here, so the PRD and the design PDF will not be attached.');

  const items = mapping ? buildItems(doc, mapping) : [];
  const refs = new Set<string>();
  for (const i of items) {
    if (refs.has(i.ref)) blockers.push(`The plan contains ${i.ref} twice.`);
    refs.add(i.ref);
    if (i.parent && !refs.has(i.parent)) blockers.push(`${i.ref} has no valid parent in the plan.`);
    if (!i.title.trim()) blockers.push(`${i.ref} has no title.`);
  }
  if (mapping) {
    const used = [...new Map(items.map((i) => [i.typeId, i.typeName])).entries()];
    const missing = (test: (f: Discovery['fields'][string]) => boolean, kinds?: PubKind[]) => [...new Set(items.filter((i) => (!kinds || kinds.includes(i.kind)) && !test(d.fields[i.typeId])).map((i) => i.typeName))];
    for (const [id, name] of used) {
      const f = d.fields[id];
      if (f.requiredUnknown.length) blockers.push(`${name} requires ${f.requiredUnknown.map((x) => `“${x}”`).join(', ')}, which TraceForge cannot fill. Make it optional (or give it a default value) in ${d.project.key}, or choose another project.`);
    }
    const orphan = missing((f) => f.parent, items.filter((i) => i.parent && i.kind !== 'subtask').map((i) => i.kind));
    if (orphan.length) warnings.push(`Jira does not list a Parent field on the create form of ${orphan.join(', ')}. If Jira refuses the parent, those items are reported and can be resumed.`);
    const sp = missing((f) => !!f.storyPoints, ['story', 'task', 'bug']);
    if (sp.length) fallbacks.push(canEstimateOnBoard(d) ? `Story points are not on the create form of ${sp.join(', ')}: they are set through the project's board after creation and also written in the description.` : `No story point field for ${sp.join(', ')}: points are written in the description.`);
    const pr = missing((f) => !!f.priority?.length);
    if (pr.length) fallbacks.push(`No priority field for ${pr.join(', ')}: the priority is written in the description.`);
    if (items.some((i) => !d.fields[i.typeId].labels)) fallbacks.push('Labels are not available for every work type.');
    const tt = missing((f) => f.timeTracking, ['story', 'task', 'bug', 'subtask']);
    if (tt.length) fallbacks.push(`No time tracking field for ${tt.join(', ')}: hour estimates are written in the description.`);
  }
  const { links, problems } = buildLinks(doc, items, d.links);
  warnings.push(...problems);
  if (doc.dependencies.some((x) => x.type === 'blocks') && !d.links.blocks) warnings.push('This site has no “Blocks” link type, so blocking dependencies are written in the descriptions only.');
  const kinds: PubKind[] = ['initiative', 'container', 'epic', 'story', 'task', 'bug', 'subtask'];
  const pts = (i: WorkItem): number => (i.storyPoints ?? 0) + i.children.reduce((n, c) => n + pts(c), 0);
  return {
    site: d.site,
    project: d.project,
    mapping,
    counts: kinds.map((kind) => { const count = items.filter((i) => i.kind === kind).length; return { kind, label: LABEL[kind][count === 1 ? 0 : 1], type: items.find((i) => i.kind === kind)?.typeName ?? '', count }; }).filter((c) => c.count),
    total: items.length,
    links: d.permissions.LINK_ISSUES ? links.length : 0,
    storyPoints: pts(doc.initiative),
    added: items.filter((i) => i.kind === 'container').map((i) => ({ ref: i.ref, title: i.title, type: i.typeName })),
    fallbacks,
    blockers: [...new Set(blockers)],
    warnings,
    permissions,
    items,
  };
}
