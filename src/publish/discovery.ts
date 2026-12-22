import type { JiraApi, JiraResponse } from '../app/jira';

/**
 * Read-only discovery of a Jira project's real configuration, as the signed-in user. Nothing about a site is
 * assumed: work types, hierarchy levels, fields, priorities, link types and permissions all come from Jira.
 */

export interface TypeInfo {
  id: string;
  name: string;
  /** Jira hierarchy level: -1 subtask, 0 standard, 1 epic, 2+ above epic. */
  level: number;
}
export interface TypeFields {
  priority: string[] | null;
  labels: boolean;
  parent: boolean;
  description: boolean;
  storyPoints: { id: string; name: string } | null;
  timeTracking: boolean;
  /** "Epic Name", required by some older company-managed projects. */
  epicName: string | null;
  /** Mandatory fields TraceForge has no value for. */
  requiredUnknown: string[];
}
export interface JiraProjectInfo {
  id: string;
  key: string;
  name: string;
  type: string;
  managed: 'team-managed' | 'company-managed';
}
export interface Discovery {
  site: string;
  project: JiraProjectInfo;
  types: TypeInfo[];
  fields: Record<string, TypeFields>;
  permissions: Record<PermissionKey, boolean>;
  links: { blocks: string | null; relates: string | null };
  /** First board of the project, only used for the link to its backlog. */
  board: { id: number; type: string } | null;
  /** Story point fields of the site. A board can estimate with one that is not on the project's create form. */
  pointFields: string[];
}

export const PERMISSIONS = { BROWSE_PROJECTS: 'Browse projects', CREATE_ISSUES: 'Create work items', EDIT_ISSUES: 'Edit work items', LINK_ISSUES: 'Link work items', CREATE_ATTACHMENTS: 'Create attachments' } as const;
export type PermissionKey = keyof typeof PERMISSIONS;

export class PublishError extends Error {
  constructor(message: string, readonly code: string, readonly status = 409) {
    super(message);
  }
}

const enc = encodeURIComponent;

function ensure(r: JiraResponse, what: string): any {
  if (r.status >= 200 && r.status < 300) return r.body;
  if (r.status === 401 || r.status === 403) throw new PublishError(`Jira did not allow you to read ${what}. Check your permissions, or ask a Jira admin.`, 'permission', 403);
  if (r.status === 404) throw new PublishError(`Jira could not find ${what}, or you do not have access to it.`, 'not-found', 404);
  if (r.status === 429) throw new PublishError('Jira is limiting requests right now. Please try again in a minute.', 'rate-limited', 429);
  throw new PublishError(`Jira could not return ${what} (HTTP ${r.status}). Please try again.`, 'jira-unavailable', 502);
}

const toProject = (p: any): JiraProjectInfo => ({ id: String(p.id), key: String(p.key), name: String(p.name), type: String(p.projectTypeKey ?? 'software'), managed: p.style === 'next-gen' || p.simplified === true ? 'team-managed' : 'company-managed' });

/** Projects in which the user may create work items. */
export async function searchProjects(api: JiraApi, query = ''): Promise<{ projects: JiraProjectInfo[]; total: number }> {
  const q = query.trim().slice(0, 80);
  const b = ensure(await api.request('GET', `/rest/api/3/project/search?maxResults=50&orderBy=name&action=create&status=live${q ? `&query=${enc(q)}` : ''}`), 'the list of projects');
  const projects = (b.values ?? []).map(toProject);
  return { projects, total: Number(b.total ?? projects.length) };
}

const HANDLED = new Set(['summary', 'issuetype', 'project', 'parent', 'description', 'labels', 'priority', 'reporter', 'timetracking']);

async function paged(api: JiraApi, path: string, keys: string[], what: string): Promise<any[]> {
  const out: any[] = [];
  for (let page = 0; page < 10; page++) {
    const b = ensure(await api.request('GET', `${path}${path.includes('?') ? '&' : '?'}startAt=${out.length}&maxResults=100`), what);
    const list = (Array.isArray(b) ? b : keys.map((k) => b[k]).find(Array.isArray)) ?? [];
    out.push(...list);
    if (Array.isArray(b) || !list.length || out.length >= Number(b.total ?? out.length)) break;
  }
  return out;
}

export async function discover(api: JiraApi, projectKey: string): Promise<Discovery> {
  const project = toProject(ensure(await api.request('GET', `/rest/api/3/project/${enc(projectKey)}`), `project ${projectKey}`));
  const [permBody, createTypes, levelTypes, linkBody, server, boards, siteFields] = await Promise.all([
    api.request('GET', `/rest/api/3/mypermissions?projectId=${enc(project.id)}&permissions=${Object.keys(PERMISSIONS).join(',')}`).then((r) => ensure(r, 'your permissions')),
    paged(api, `/rest/api/3/issue/createmeta/${enc(project.id)}/issuetypes`, ['issueTypes', 'values'], 'the work types of this project'),
    api.request('GET', `/rest/api/3/issuetype/project?projectId=${enc(project.id)}`),
    api.request('GET', '/rest/api/3/issueLinkType'),
    api.request('GET', '/rest/api/3/serverInfo'),
    api.request('GET', `/rest/agile/1.0/board?projectKeyOrId=${enc(project.id)}&maxResults=10`).catch(() => null),
    api.request('GET', '/rest/api/3/field').catch(() => null),
  ]);
  const permissions = Object.fromEntries(Object.keys(PERMISSIONS).map((k) => [k, !!permBody.permissions?.[k]?.havePermission])) as Discovery['permissions'];
  const levels = new Map<string, number>((Array.isArray(levelTypes.body) ? levelTypes.body : []).filter((t: any) => typeof t.hierarchyLevel === 'number').map((t: any) => [String(t.id), t.hierarchyLevel]));
  const types: TypeInfo[] = createTypes.map((t: any) => ({ id: String(t.id), name: String(t.name), level: typeof t.hierarchyLevel === 'number' ? t.hierarchyLevel : levels.get(String(t.id)) ?? (t.subtask ? -1 : /^epic$/i.test(t.name) ? 1 : 0) }));

  const fields: Discovery['fields'] = {};
  await Promise.all(types.map(async (t) => {
    const list = await paged(api, `/rest/api/3/issue/createmeta/${enc(project.id)}/issuetypes/${enc(t.id)}`, ['fields', 'values'], `the fields of ${t.name}`);
    const f: TypeFields = { priority: null, labels: false, parent: false, description: false, storyPoints: null, timeTracking: false, epicName: null, requiredUnknown: [] };
    const points: { id: string; name: string }[] = [];
    for (const x of list) {
      const id = String(x.fieldId ?? x.key);
      const name = String(x.name ?? id);
      if (id === 'priority') f.priority = (x.allowedValues ?? []).map((v: any) => String(v.name));
      if (id === 'labels') f.labels = true;
      if (id === 'parent') f.parent = true;
      if (id === 'description') f.description = true;
      if (id === 'timetracking') f.timeTracking = true;
      if (/^story points?( estimate)?$/i.test(name) && x.schema?.type === 'number') points.push({ id, name });
      if (/^epic name$/i.test(name)) f.epicName = id;
      if (x.required && !x.hasDefaultValue && !HANDLED.has(id) && id !== f.epicName) f.requiredUnknown.push(name);
    }
    // Team-managed projects estimate in "Story point estimate", company-managed ones in "Story Points".
    const want = project.managed === 'team-managed' ? /estimate$/i : /points?$/i;
    f.storyPoints = points.find((p) => want.test(p.name)) ?? points[0] ?? null;
    fields[t.id] = f;
  }));

  const lt: any[] = linkBody.status === 200 ? linkBody.body?.issueLinkTypes ?? [] : [];
  const list: any[] = boards?.status === 200 ? boards.body?.values ?? [] : [];
  const board = list.find((b) => b.type === 'scrum') ?? list[0];
  const link = (re: RegExp) => lt.find((l) => re.test(String(l.name)))?.name ?? lt.find((l) => re.test(String(l.outward)))?.name ?? null;
  return {
    site: String(server.body?.baseUrl ?? '').replace(/\/$/, ''),
    project,
    types,
    fields,
    permissions,
    links: { blocks: link(/^blocks?$/i), relates: link(/^relate/i) },
    pointFields: (Array.isArray(siteFields?.body) ? siteFields.body : []).filter((f: any) => /^story points?( estimate)?$/i.test(String(f.name)) && f.schema?.type === 'number').map((f: any) => String(f.id)),
    board: board ? { id: Number(board.id), type: String(board.type) } : null,
  };
}
