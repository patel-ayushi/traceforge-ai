import type { EngineeringPlan, HierarchyPlan, PublishState, WorkItem } from '../core/types';
import { containerDescription, workItemDescription } from './adf';
import { nowIso } from '../core/util';

/**
 * Jira publisher. Runs as a resumable state machine: every call to publishStep() performs one bounded unit of
 * work (one bulk-create batch, a slice of links, or the attachments) and the caller persists the state after it.
 * - Duplicate prevention: items already in `mapping` are never re-created; stable IDs are written to an issue
 *   property and a run label so an interrupted batch can be reconciled by search before anything is retried.
 * - Permissions: the caller supplies a JiraApi bound to the *user* (asUser), so Jira enforces the user's own
 *   project permissions. We also pre-check them and stop with a clear message rather than attempt a bypass.
 * - Hierarchy: detected from the project's issue types (hierarchyLevel). Without a level above Epic the
 *   initiative becomes a clearly labelled *linked container* connected with “relates to” links, never
 *   presented as a native parent.
 */

export interface JiraResponse {
  status: number;
  body: any;
  /** From the Retry-After header of an HTTP 429 answer. */
  retryAfterMs?: number;
}

export interface JiraApi {
  readonly simulated: boolean;
  request(method: 'GET' | 'POST' | 'PUT' | 'DELETE', path: string, body?: unknown): Promise<JiraResponse>;
  attach(issueKey: string, fileName: string, bytes: Uint8Array, contentType: string): Promise<JiraResponse>;
}

export class PublishBlocked extends Error {
  constructor(message: string, public readonly detail: string[] = []) {
    super(message);
  }
}

const HANDLED_FIELDS = new Set(['summary', 'issuetype', 'project', 'parent', 'description', 'reporter', 'labels', 'priority', 'assignee']);
const BATCH = 50;
const LINKS_PER_STEP = 25;

type IssueType = { id: string; name: string; subtask: boolean; hierarchyLevel: number };

function enc(s: string): string {
  return encodeURIComponent(s);
}

export async function listProjects(api: JiraApi): Promise<{ id: string; key: string; name: string; style?: string }[]> {
  const r = await api.request('GET', `/rest/api/3/project/search?maxResults=50&orderBy=name&action=create`);
  if (r.status !== 200) return [];
  return (r.body.values ?? []).map((p: any) => ({ id: p.id, key: p.key, name: p.name, style: p.style }));
}

export async function detectHierarchy(api: JiraApi, projectKey: string): Promise<{ projectId: string; projectName: string; hierarchy: HierarchyPlan; fields: PublishState['fields']; permissions: Record<string, boolean>; linkTypes: PublishState['linkTypes'] }> {
  const pr = await api.request('GET', `/rest/api/3/project/${enc(projectKey)}`);
  if (pr.status === 404 || pr.status === 403) throw new PublishBlocked(`Project ${projectKey} was not found, or you do not have permission to browse it.`);
  if (pr.status !== 200) throw new PublishBlocked(`Could not read project ${projectKey} (HTTP ${pr.status}).`);
  const projectId = String(pr.body.id);

  const perms = await api.request('GET', `/rest/api/3/mypermissions?projectKey=${enc(projectKey)}&permissions=CREATE_ISSUES,CREATE_ATTACHMENTS,LINK_ISSUES,EDIT_ISSUES`);
  const permissions: Record<string, boolean> = {};
  for (const k of ['CREATE_ISSUES', 'CREATE_ATTACHMENTS', 'LINK_ISSUES', 'EDIT_ISSUES']) permissions[k] = !!perms.body?.permissions?.[k]?.havePermission;
  if (!permissions.CREATE_ISSUES) throw new PublishBlocked(`You do not have the “Create work items” permission in ${projectKey}. Ask a Jira admin to grant it; TraceForge will not bypass project permissions.`);

  const cm = await api.request('GET', `/rest/api/3/issue/createmeta/${enc(projectKey)}/issuetypes?maxResults=100`);
  let types: IssueType[] = (cm.body?.issueTypes ?? cm.body?.values ?? cm.body?.createMetaIssueTypes ?? []).map((t: any) => ({ id: String(t.id), name: t.name, subtask: !!t.subtask, hierarchyLevel: t.hierarchyLevel ?? NaN }));
  if (types.some((t) => Number.isNaN(t.hierarchyLevel))) {
    const it = await api.request('GET', `/rest/api/3/issuetype/project?projectId=${enc(projectId)}`);
    const lv = new Map<string, number>((Array.isArray(it.body) ? it.body : []).map((t: any) => [String(t.id), t.hierarchyLevel]));
    types = types.map((t) => ({ ...t, hierarchyLevel: Number.isNaN(t.hierarchyLevel) ? lv.get(t.id) ?? (t.subtask ? -1 : /epic/i.test(t.name) ? 1 : 0) : t.hierarchyLevel }));
  }
  if (!types.length) throw new PublishBlocked(`No creatable work item types were returned for ${projectKey}.`);

  const notes: string[] = [];
  const byLevel = (l: number) => types.filter((t) => t.hierarchyLevel === l);
  const named = (list: IssueType[], re: RegExp) => list.find((t) => re.test(t.name));
  const above = types.filter((t) => t.hierarchyLevel >= 2).sort((a, b) => a.hierarchyLevel - b.hierarchyLevel);
  const epic = named(byLevel(1), /^epic$/i) ?? byLevel(1)[0] ?? null;
  const base = byLevel(0).filter((t) => !t.subtask);
  const task = named(base, /^task$/i) ?? base.find((t) => !/bug/i.test(t.name)) ?? base[0] ?? null;
  const story = named(base, /^story$/i) ?? null;
  const bug = named(base, /^bug$/i) ?? null;
  const subtask = types.find((t) => t.subtask || t.hierarchyLevel === -1) ?? null;
  if (!task) throw new PublishBlocked(`${projectKey} has no standard work item type (Task/Story) that TraceForge can create.`);

  let initiativeType: HierarchyPlan['initiativeType'] = null;
  let containerStrategy: HierarchyPlan['containerStrategy'] = 'linked-container';
  const native = named(above, /initiative|theme/i) ?? above[0];
  if (native && epic) {
    initiativeType = { id: native.id, name: native.name, native: true };
    containerStrategy = 'native-parent';
    notes.push(`“${native.name}” sits above Epic in this project's hierarchy, so the initiative is created as the native parent of every epic.`);
  } else {
    initiativeType = { id: task.id, name: task.name, native: false };
    notes.push(`No work item type above Epic is available in ${projectKey} (this is normal without Jira Premium/custom hierarchy). The initiative is created as a ${task.name} labelled “traceforge-container”, and epics are connected to it with “relates to” links. It is not a native parent.`);
  }
  if (!epic) notes.push(`No Epic type is available, so epics are created as ${task.name} items with the label “traceforge-epic”, and child items link to them instead of using a parent.`);
  if (!story) notes.push(`No Story type is available; stories are created as ${task.name}.`);
  if (!subtask) notes.push('No sub-task type is available; sub-tasks are created as standard items linked to their parent story.');

  const hierarchy: HierarchyPlan = {
    initiativeType,
    containerStrategy,
    epicType: epic && { id: epic.id, name: epic.name },
    storyType: story && { id: story.id, name: story.name },
    taskType: { id: task.id, name: task.name },
    bugType: bug && { id: bug.id, name: bug.name },
    subtaskType: subtask && { id: subtask.id, name: subtask.name },
    notes,
    unsupportedRequiredFields: [],
  };

  // Required fields per type actually used.
  const fields: PublishState['fields'] = {};
  const used = [initiativeType, epic, story, task, bug, subtask].filter(Boolean) as { id: string; name: string }[];
  for (const t of used) {
    if (fields[t.id]) continue;
    const fr = await api.request('GET', `/rest/api/3/issue/createmeta/${enc(projectKey)}/issuetypes/${enc(t.id)}?maxResults=200`);
    const list: any[] = fr.body?.fields ?? fr.body?.values ?? [];
    const info: PublishState['fields'][string] = { priority: false, labels: false };
    for (const f of list) {
      const id = String(f.fieldId ?? f.key);
      const name = String(f.name ?? '');
      if (id === 'priority') info.priority = true;
      if (id === 'labels') info.labels = true;
      if (/^story point/i.test(name) && f.schema?.type === 'number') info.storyPoints = id;
      if (/^epic name$/i.test(name)) info.epicName = id;
      if (f.required && !f.hasDefaultValue && !HANDLED_FIELDS.has(id) && id !== info.epicName) hierarchy.unsupportedRequiredFields.push({ issueType: t.name, field: name || id });
    }
    fields[t.id] = info;
  }

  const lt = await api.request('GET', '/rest/api/3/issueLinkType');
  const linkTypes: PublishState['linkTypes'] = {};
  for (const l of lt.body?.issueLinkTypes ?? []) {
    if (!linkTypes.blocks && /block/i.test(`${l.name} ${l.outward}`)) linkTypes.blocks = l.name;
    if (!linkTypes.relates && /relat/i.test(`${l.name} ${l.outward}`)) linkTypes.relates = l.name;
  }
  return { projectId, projectName: pr.body.name, hierarchy, fields, permissions, linkTypes };
}

export function newPublishState(runId: string, projectKey: string, designVersion: number): PublishState {
  const at = nowIso();
  return {
    runId, projectKey, designVersion, status: 'pending', phase: 'create', hierarchy: null, mapping: {}, failures: [], attachments: [], links: [],
    startedAt: at, updatedAt: at, log: [], runLabel: `traceforge-${runId.toLowerCase().replace(/[^a-z0-9]/g, '').slice(0, 24)}`, inflight: [], linkCursor: 0, fields: {}, linkTypes: {}, permissions: {},
  };
}

function log(s: PublishState, message: string) {
  s.log.push({ at: nowIso(), message });
  if (s.log.length > 200) s.log.splice(0, s.log.length - 200);
  s.updatedAt = nowIso();
}

const ORDER: Record<string, number> = { Initiative: 0, Epic: 1, Story: 2, Task: 2, Bug: 2, 'Sub-task': 3 };

function typeFor(i: WorkItem, h: HierarchyPlan): { id: string; name: string } {
  switch (i.type) {
    case 'Initiative': return h.initiativeType!;
    case 'Epic': return h.epicType ?? h.taskType!;
    case 'Story': return h.storyType ?? h.taskType!;
    case 'Bug': return h.bugType ?? h.taskType!;
    case 'Sub-task': return h.subtaskType ?? h.taskType!;
    default: return h.taskType!;
  }
}

/** Whether `item`'s parent can be expressed as a native Jira parent. */
function nativeParent(i: WorkItem, h: HierarchyPlan, byId: Map<string, WorkItem>): boolean {
  if (!i.parentId) return false;
  const p = byId.get(i.parentId);
  if (!p) return false;
  if (i.type === 'Epic') return h.containerStrategy === 'native-parent';
  if (i.type === 'Sub-task') return !!h.subtaskType;
  if (p.type === 'Epic') return !!h.epicType;
  return false;
}

export interface PublishContext {
  systemName: string;
  prdTitle: string;
  attachments: () => Promise<{ name: string; bytes: Uint8Array; contentType: string; note?: string }[]>;
}

export function publishable(plan: EngineeringPlan): WorkItem[] {
  return [...plan.items].sort((a, b) => ORDER[a.type] - ORDER[b.type]);
}

/** Reconcile an interrupted batch: find issues already created for this run and record their keys. */
async function recover(api: JiraApi, s: PublishState): Promise<void> {
  if (!s.inflight.length) return;
  const jql = `project = "${s.projectKey}" AND labels = "${s.runLabel}" ORDER BY created ASC`;
  let next: string | undefined;
  let found = 0;
  for (let page = 0; page < 10; page++) {
    const r = await api.request('GET', `/rest/api/3/search/jql?jql=${enc(jql)}&fields=summary&properties=traceforge&maxResults=100${next ? `&nextPageToken=${enc(next)}` : ''}`);
    if (r.status !== 200) break;
    for (const is of r.body.issues ?? []) {
      const sid = is.properties?.traceforge?.stableId;
      if (sid && !s.mapping[sid]) {
        s.mapping[sid] = is.key;
        found++;
      }
    }
    next = r.body.nextPageToken;
    if (!next) break;
  }
  log(s, `Recovered ${found} item(s) created during an interrupted batch; they will not be created again.`);
  s.inflight = [];
}

function payload(i: WorkItem, s: PublishState, plan: EngineeringPlan, byId: Map<string, WorkItem>, ctx: PublishContext): Record<string, unknown> {
  const h = s.hierarchy!;
  const t = typeFor(i, h);
  const info = s.fields[t.id] ?? { priority: false, labels: false };
  const isContainer = i.type === 'Initiative' && !h.initiativeType?.native;
  const prefix = isContainer ? '[Initiative · linked container] ' : i.type === 'Epic' && !h.epicType ? '[Epic] ' : '';
  const summary = `${prefix}${i.title}`.replace(/[\r\n]+/g, ' ').slice(0, 254);
  const fields: Record<string, unknown> = {
    project: { key: s.projectKey },
    issuetype: { id: t.id },
    summary,
    description: i.type === 'Initiative' ? containerDescriptionFor(i, ctx, plan, h) : workItemDescription(i, { systemName: ctx.systemName, version: plan.designVersion, runId: plan.runId, keyOf: (id) => s.mapping[id] }),
  };
  if (nativeParent(i, h, byId)) fields.parent = { key: s.mapping[i.parentId!] };
  if (info.labels) fields.labels = ['traceforge', s.runLabel, `tf-${i.discipline}`, ...(isContainer ? ['traceforge-container'] : []), ...(i.type === 'Epic' && !h.epicType ? ['traceforge-epic'] : []), ...(i.origin === 'corrective' ? ['traceforge-corrective'] : [])];
  if (info.priority) fields.priority = { name: i.priority };
  if (info.storyPoints && i.points && i.type !== 'Sub-task' && i.type !== 'Initiative' && i.type !== 'Epic') fields[info.storyPoints] = i.points;
  if (info.epicName && i.type === 'Epic') fields[info.epicName] = i.title.slice(0, 250);
  return { fields, properties: [{ key: 'traceforge', value: { runId: plan.runId, stableId: i.id, designVersion: plan.designVersion } }] };
}

function containerDescriptionFor(i: WorkItem, ctx: PublishContext, plan: EngineeringPlan, h: HierarchyPlan) {
  const d = containerDescription(ctx.systemName, plan.designVersion, !!h.initiativeType?.native) as any;
  const extra = workItemDescription(i, { systemName: ctx.systemName, version: plan.designVersion, runId: plan.runId, keyOf: () => undefined }) as any;
  d.content.push(...extra.content.slice(1));
  return d;
}

/** Perform one bounded unit of publishing work. Persist the returned state after every call. */
export async function publishStep(api: JiraApi, s: PublishState, plan: EngineeringPlan, ctx: PublishContext, save: (s: PublishState) => Promise<void>): Promise<PublishState> {
  if (!s.hierarchy) throw new PublishBlocked('Publishing has not been prepared (no hierarchy detected).');
  if (s.hierarchy.unsupportedRequiredFields.length) {
    throw new PublishBlocked('The project requires fields TraceForge cannot fill safely.', s.hierarchy.unsupportedRequiredFields.map((f) => `${f.issueType}: ${f.field}`));
  }
  s.status = 'running';
  const items = publishable(plan);
  const byId = new Map(items.map((i) => [i.id, i]));

  if (s.phase === 'create') {
    await recover(api, s);
    const failed = new Set(s.failures.map((f) => f.id));
    const pending = items.filter((i) => !s.mapping[i.id] && !failed.has(i.id));
    // Items whose parent failed cannot be created under it.
    for (const i of pending) {
      if (i.parentId && failed.has(i.parentId) && nativeParent(i, s.hierarchy, byId)) {
        s.failures.push({ id: i.id, error: `Parent ${i.parentId} was not created.` });
        failed.add(i.id);
      }
    }
    const ready = pending.filter((i) => !failed.has(i.id) && (!nativeParent(i, s.hierarchy!, byId) || s.mapping[i.parentId!]));
    if (!ready.length) {
      s.phase = 'links';
      log(s, `Created ${Object.keys(s.mapping).length} work item(s).`);
      await save(s);
      return s;
    }
    const level = Math.min(...ready.map((i) => ORDER[i.type]));
    const batch = ready.filter((i) => ORDER[i.type] === level).slice(0, BATCH);
    s.inflight = batch.map((i) => i.id);
    await save(s);
    const res = await api.request('POST', '/rest/api/3/issue/bulk', { issueUpdates: batch.map((i) => payload(i, s, plan, byId, ctx)) });
    if (res.status === 429 || res.status >= 500) {
      // Nothing is recorded as failed; the next step reconciles via search and retries.
      log(s, `Jira returned HTTP ${res.status}; will reconcile and retry.`);
      await save(s);
      return s;
    }
    const errs = new Map<number, string>();
    for (const e of res.body?.errors ?? []) {
      const msgs = [...Object.entries(e.elementErrors?.errors ?? {}).map(([k, v]) => `${k}: ${v}`), ...(e.elementErrors?.errorMessages ?? [])];
      errs.set(e.failedElementNumber, msgs.join('; ') || `HTTP ${e.status}`);
    }
    if (res.status >= 400 && !(res.body?.issues ?? []).length && !errs.size) errs.set(-1, `HTTP ${res.status}: ${JSON.stringify(res.body?.errorMessages ?? res.body?.errors ?? '').slice(0, 300)}`);
    const created: { key: string }[] = res.body?.issues ?? [];
    let k = 0;
    batch.forEach((item, idx) => {
      if (errs.has(idx) || errs.has(-1)) s.failures.push({ id: item.id, error: (errs.get(idx) ?? errs.get(-1))!.slice(0, 500) });
      else if (created[k]) s.mapping[item.id] = created[k++].key;
    });
    s.inflight = [];
    log(s, `Created ${created.length} ${batch[0].type.toLowerCase()} item(s)${errs.size ? `; ${errs.size} failed` : ''}.`);
    await save(s);
    return s;
  }

  if (s.phase === 'links') {
    const h = s.hierarchy;
    const wanted: { from: string; to: string; type: string }[] = [];
    // Dependencies: `from` blocks `to`.
    for (const i of items) for (const d of i.dependsOn) if (s.mapping[d] && s.mapping[i.id] && s.linkTypes.blocks) wanted.push({ from: d, to: i.id, type: s.linkTypes.blocks });
    // Non-native parent relationships become explicit "relates to" links.
    for (const i of items) {
      if (i.parentId && !nativeParent(i, h, byId) && s.mapping[i.parentId] && s.mapping[i.id] && s.linkTypes.relates) wanted.push({ from: i.parentId, to: i.id, type: s.linkTypes.relates });
    }
    const done = new Set(s.links.map((l) => `${l.from}>${l.to}>${l.type}`));
    const todo = wanted.filter((l) => !done.has(`${l.from}>${l.to}>${l.type}`));
    if (!s.permissions.LINK_ISSUES && todo.length) {
      log(s, `Skipped ${todo.length} link(s): you do not have the Link work items permission. Dependencies are still listed in each description.`);
      s.phase = 'attachments';
      await save(s);
      return s;
    }
    for (const l of todo.slice(0, LINKS_PER_STEP)) {
      // Checked against real Jira on 2026-12-21: the item sent as inwardIssue is the one that “blocks” the outwardIssue.
      const r = await api.request('POST', '/rest/api/3/issueLink', { type: { name: l.type }, inwardIssue: { key: s.mapping[l.from] }, outwardIssue: { key: s.mapping[l.to] } });
      s.links.push({ from: l.from, to: l.to, type: l.type, status: r.status < 300 ? 'linked' : 'failed' });
    }
    if (todo.length <= LINKS_PER_STEP) {
      s.phase = 'attachments';
      log(s, `Linked ${s.links.filter((l) => l.status === 'linked').length} relationship(s).`);
    }
    await save(s);
    return s;
  }

  if (s.phase === 'attachments') {
    const root = items.find((i) => i.type === 'Initiative');
    const key = root && s.mapping[root.id];
    const already = new Set(s.attachments.filter((a) => a.status === 'attached').map((a) => a.name));
    if (key) {
      for (const f of await ctx.attachments()) {
        if (already.has(f.name)) continue;
        if (!s.permissions.CREATE_ATTACHMENTS) {
          s.attachments.push({ name: f.name, status: 'skipped', note: 'No Create attachments permission in this project.' });
          continue;
        }
        const r = await api.attach(key, f.name, f.bytes, f.contentType);
        s.attachments.push({ name: f.name, status: r.status < 300 ? 'attached' : 'failed', note: r.status < 300 ? f.note : `HTTP ${r.status}${r.status === 413 ? ' (file too large for this site)' : ''}` });
      }
    }
    s.phase = 'done';
    s.status = s.failures.length || s.attachments.some((a) => a.status === 'failed') || s.links.some((l) => l.status === 'failed') ? 'partial' : 'complete';
    log(s, s.status === 'complete' ? 'Publishing complete.' : 'Publishing finished with some failures; use Retry failed items.');
    await save(s);
    return s;
  }
  return s;
}

/** Re-queue failed items/links/attachments. Items already created are never touched again. */
export function retryFailed(s: PublishState): PublishState {
  s.failures = [];
  s.links = s.links.filter((l) => l.status === 'linked');
  s.attachments = s.attachments.filter((a) => a.status === 'attached');
  s.phase = 'create';
  s.status = 'running';
  log(s, 'Retrying failed items.');
  return s;
}
