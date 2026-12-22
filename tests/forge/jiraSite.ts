import type { JiraApi, JiraResponse } from '../../src/app/jira';

/** In-memory Jira Cloud for publishing tests: configurable work types, fields, permissions and injected faults. */
export interface SiteType { id: string; name: string; level: number; required?: string[]; fields?: string[] }
export interface SiteOptions {
  types?: SiteType[];
  deny?: string[];
  storyPoints?: string | null;
  style?: 'next-gen' | 'classic';
  linkTypes?: string[];
  /** Story Points exists on the site and the board uses it, but it is not on the create form. */
  boardPoints?: string | null;
  boardEstimates?: string;
}
export const STANDARD: SiteType[] = [
  { id: '1', name: 'Epic', level: 1 }, { id: '2', name: 'Story', level: 0 }, { id: '3', name: 'Task', level: 0 }, { id: '4', name: 'Bug', level: 0 }, { id: '5', name: 'Subtask', level: -1 },
];
export const DIRECT: SiteType[] = [{ id: '20', name: 'Initiative', level: 2 }, ...STANDARD];
/** The demo site: Initiative 3, Feature 2, Epic 1. */
export const WITH_FEATURE: SiteType[] = [{ id: '30', name: 'Initiative', level: 3 }, { id: '21', name: 'Feature', level: 2 }, ...STANDARD];

export interface SiteIssue { id: string; key: string; type: SiteType; fields: any; property: any; attachments: { id: string; filename: string; size: number; mimeType: string }[] }
/** 'drop': nothing happens and the connection fails. 'lost': Jira does the work but the answer never arrives. */
export type Fault = 'drop' | 'lost' | 429 | 500 | 403;

export class JiraSite implements JiraApi {
  simulated = true;
  issues: SiteIssue[] = [];
  links: { type: string; outward: string; inward: string }[] = [];
  points = new Map<string, string>();
  log: { method: string; path: string; body: any }[] = [];
  /** Fault for the next request whose "METHOD path" matches. */
  faults: { match: RegExp; fault: Fault; times: number }[] = [];
  /** Issues the search index does not show yet. */
  hidden = 0;
  constructor(readonly o: SiteOptions = {}) {}
  get types() { return this.o.types ?? WITH_FEATURE; }
  fail(match: RegExp, fault: Fault, times = 1) { this.faults.push({ match, fault, times }); }
  posts = (path: string) => this.log.filter((l) => l.method === 'POST' && l.path === path).length;
  byRef = (ref: string) => this.issues.filter((i) => i.property?.ref === ref);

  private fault(method: string, path: string): Fault | null {
    const f = this.faults.find((x) => x.times > 0 && x.match.test(`${method} ${path}`));
    if (!f) return null;
    f.times--;
    return f.fault;
  }
  async request(method: any, path: string, body?: any): Promise<JiraResponse> {
    this.log.push({ method, path: path.split('?')[0], body });
    const f = this.fault(method, path);
    if (f === 'drop') throw new Error('socket hang up');
    if (f === 429) return { status: 429, body: {}, retryAfterMs: 5000 };
    if (f === 500 || f === 403) return { status: f, body: {} };
    const r = this.handle(method, path, body);
    if (f === 'lost') throw new Error('timeout');
    return r;
  }
  async attach(issue: string, filename: string, bytes: Uint8Array, contentType: string): Promise<JiraResponse> {
    this.log.push({ method: 'ATTACH', path: issue, body: null });
    const f = this.fault('ATTACH', filename);
    if (f === 'drop') throw new Error('socket hang up');
    if (typeof f === 'number') return { status: f, body: {}, retryAfterMs: 5000 };
    const a = { id: String(900 + this.log.length), filename, size: bytes.length, mimeType: contentType };
    this.find(issue)!.attachments.push(a);
    if (f === 'lost') throw new Error('timeout');
    return { status: 200, body: JSON.stringify([a]) };
  }
  private find = (k: string) => this.issues.find((i) => i.id === k || i.key === k);

  private handle(method: string, raw: string, body: any): JiraResponse {
    const u = new URL(raw, 'https://x.invalid');
    const p = u.pathname;
    const ok = (b: unknown, status = 200) => ({ status, body: b });
    const project = { id: '10', key: 'DEMO', name: 'Demo project', projectTypeKey: 'software', style: this.o.style ?? 'classic' };
    if (p === '/rest/api/3/project/search') return ok({ total: 1, values: [project].filter((x) => x.name.toLowerCase().includes((u.searchParams.get('query') ?? '').toLowerCase())) });
    if (/^\/rest\/api\/3\/project\/(DEMO|10)$/.test(p)) return ok(project);
    if (p === '/rest/api/3/mypermissions') return ok({ permissions: Object.fromEntries((u.searchParams.get('permissions') ?? '').split(',').map((k) => [k, { havePermission: !this.o.deny?.includes(k) }])) });
    if (p === '/rest/api/3/issuetype/project') return ok(this.types.map((t) => ({ id: t.id, name: t.name, hierarchyLevel: t.level })));
    if (p === '/rest/api/3/issue/createmeta/10/issuetypes') return ok({ total: this.types.length, issueTypes: this.types.map((t) => ({ id: t.id, name: t.name, subtask: t.level < 0 })) });
    const cm = /^\/rest\/api\/3\/issue\/createmeta\/10\/issuetypes\/(\d+)$/.exec(p);
    if (cm) {
      const t = this.types.find((x) => x.id === cm[1])!;
      const names = t.fields ?? ['summary', 'issuetype', 'project', 'parent', 'description', 'labels', 'priority', 'timetracking'];
      const fields: any[] = names.map((n) => ({ fieldId: n, name: n, required: n === 'summary', ...(n === 'priority' ? { allowedValues: ['Highest', 'High', 'Medium', 'Low'].map((name) => ({ name })) } : {}) }));
      if (this.o.storyPoints !== null && t.level === 0) fields.push({ fieldId: this.o.storyPoints ?? 'customfield_77', name: this.o.style === 'next-gen' ? 'Story point estimate' : 'Story Points', required: false, schema: { type: 'number' } });
      for (const r of t.required ?? []) fields.push({ fieldId: `customfield_${r.length}`, name: r, required: true, hasDefaultValue: false });
      return ok({ total: fields.length, fields });
    }
    if (p === '/rest/api/3/issueLinkType') return ok({ issueLinkTypes: (this.o.linkTypes ?? ['Blocks', 'Relates']).map((name) => ({ name, outward: name === 'Blocks' ? 'blocks' : 'relates to', inward: name === 'Blocks' ? 'is blocked by' : 'relates to' })) });
    if (p === '/rest/api/3/serverInfo') return ok({ baseUrl: 'https://demo.atlassian.net' });
    if (p === '/rest/api/3/field') return ok(this.o.boardPoints ? [{ id: this.o.boardPoints, name: 'Story Points', schema: { type: 'number' } }] : []);
    const es = /^\/rest\/agile\/1\.0\/issue\/(\d+)\/estimation$/.exec(p);
    if (es) { if (method === 'PUT') this.points.set(this.find(es[1])!.property.ref, body.value); return ok({ fieldId: this.o.boardEstimates ?? this.o.boardPoints, value: body?.value }); }
    if (p === '/rest/agile/1.0/board') return ok({ values: [{ id: 5, type: 'scrum' }] });
    if (p === '/rest/api/3/issue/bulk') {
      const issues: any[] = [];
      const errors: any[] = [];
      (body.issueUpdates as any[]).forEach((x, n) => {
        const t = this.types.find((y) => y.id === x.fields.issuetype.id)!;
        const parent = x.fields.parent ? this.find(x.fields.parent.id) : null;
        const bad = x.fields.parent && (!parent || parent.type.level !== t.level + 1) ? 'Given parent work item does not belong to appropriate hierarchy.' : t.level < 0 && !parent ? 'Subtask needs a parent.' : null;
        if (bad) return errors.push({ status: 400, failedElementNumber: n, elementErrors: { errorMessages: [], errors: { parent: bad } } });
        const num = this.issues.length + 1;
        const i: SiteIssue = { id: String(1000 + num), key: `DEMO-${num}`, type: t, fields: x.fields, property: x.properties?.[0]?.value, attachments: [] };
        this.issues.push(i);
        issues.push({ id: i.id, key: i.key });
      });
      return ok({ issues, errors }, issues.length ? 201 : 400);
    }
    if (p === '/rest/api/3/search/jql') {
      const label = /labels = "([^"]+)"/.exec(u.searchParams.get('jql')!)?.[1];
      if (this.hidden > 0) { this.hidden--; return ok({ issues: [] }); }
      return ok({ issues: this.issues.filter((i) => !label || i.fields.labels?.includes(label)).map((i) => ({ id: i.id, key: i.key, properties: { traceforge: i.property } })) });
    }
    if (p === '/rest/api/3/issue/bulkfetch') return ok({ issues: body.issueIdsOrKeys.map((k: string) => this.find(k)).filter(Boolean).map((i: SiteIssue) => ({ id: i.id, key: i.key, fields: { parent: i.fields.parent, issuetype: { id: i.type.id } } })) });
    if (p === '/rest/api/3/issueLink') { this.links.push({ type: body.type.name, outward: body.outwardIssue.key, inward: body.inwardIssue.key }); return ok('', 201); }
    const g = /^\/rest\/api\/3\/issue\/([^/]+)$/.exec(p);
    if (g && this.find(g[1])) return ok({ id: g[1], fields: { attachment: this.find(g[1])!.attachments } });
    return { status: 404, body: {} };
  }
}
