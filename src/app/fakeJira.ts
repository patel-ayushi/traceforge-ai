import type { JiraApi, JiraResponse } from './jira';

/**
 * Simulated Jira used ONLY by the local preview and the automated tests. It implements the subset of the
 * Jira Cloud REST v3 API the publisher uses, with configurable hierarchy (with or without a level above Epic),
 * permissions, required fields and fault injection. The UI labels every result produced with it as simulated.
 */
export interface FakeJiraOptions {
  projectKey?: string;
  premium?: boolean; // adds an "Initiative" type at hierarchy level 2
  canCreate?: boolean;
  canLink?: boolean;
  canAttach?: boolean;
  requiredCustomField?: boolean;
  /** Fail the Nth bulk element (global count) once, to exercise partial failure + retry. */
  failElementOnce?: number;
  /** Throw after creating issues in the Nth bulk call, before responding (simulates a crash/timeout). */
  crashAfterBulkCall?: number;
  hierarchyInCreatemeta?: boolean;
}

export interface FakeIssue {
  id: string;
  key: string;
  fields: Record<string, any>;
  properties: Record<string, any>;
  attachments: { filename: string; size: number }[];
}

export class FakeJira implements JiraApi {
  readonly simulated = true;
  readonly issues: FakeIssue[] = [];
  readonly links: { type: string; outward: string; inward: string }[] = [];
  bulkCalls = 0;
  private elementCount = 0;
  private failedOnce = false;
  readonly opts: Required<FakeJiraOptions>;

  constructor(opts: FakeJiraOptions = {}) {
    this.opts = { projectKey: 'TF', premium: false, canCreate: true, canLink: true, canAttach: true, requiredCustomField: false, failElementOnce: -1, crashAfterBulkCall: -1, hierarchyInCreatemeta: true, ...opts };
  }

  private types() {
    const t = [
      { id: '10001', name: 'Task', subtask: false, hierarchyLevel: 0 },
      { id: '10002', name: 'Story', subtask: false, hierarchyLevel: 0 },
      { id: '10003', name: 'Bug', subtask: false, hierarchyLevel: 0 },
      { id: '10004', name: 'Epic', subtask: false, hierarchyLevel: 1 },
      { id: '10005', name: 'Subtask', subtask: true, hierarchyLevel: -1 },
    ];
    if (this.opts.premium) t.push({ id: '10006', name: 'Initiative', subtask: false, hierarchyLevel: 2 });
    return t;
  }

  async request(method: string, path: string, body?: any): Promise<JiraResponse> {
    const [p, q = ''] = path.split('?');
    const qs = new URLSearchParams(q);
    const K = this.opts.projectKey;
    if (method === 'GET' && p === '/rest/api/3/project/search') return ok({ values: [{ id: '10000', key: K, name: 'TraceForge Demo (simulated)', style: 'next-gen' }] });
    if (method === 'GET' && p === `/rest/api/3/project/${K}`) return ok({ id: '10000', key: K, name: 'TraceForge Demo (simulated)' });
    if (method === 'GET' && p.startsWith('/rest/api/3/project/')) return { status: 404, body: { errorMessages: ['No project could be found'] } };
    if (method === 'GET' && p === '/rest/api/3/mypermissions') {
      const has = (k: string) => ({ havePermission: k === 'CREATE_ISSUES' ? this.opts.canCreate : k === 'LINK_ISSUES' ? this.opts.canLink : k === 'CREATE_ATTACHMENTS' ? this.opts.canAttach : true });
      return ok({ permissions: Object.fromEntries((qs.get('permissions') ?? '').split(',').map((k) => [k, has(k)])) });
    }
    if (method === 'GET' && p === `/rest/api/3/issue/createmeta/${K}/issuetypes`) {
      return ok({ issueTypes: this.types().map((t) => (this.opts.hierarchyInCreatemeta ? t : { id: t.id, name: t.name, subtask: t.subtask })) });
    }
    if (method === 'GET' && p === '/rest/api/3/issuetype/project') return ok(this.types());
    const fm = p.match(new RegExp(`^/rest/api/3/issue/createmeta/${K}/issuetypes/(\\d+)$`));
    if (method === 'GET' && fm) {
      const fields: any[] = [
        { fieldId: 'summary', name: 'Summary', required: true, hasDefaultValue: false },
        { fieldId: 'issuetype', name: 'Work type', required: true, hasDefaultValue: false },
        { fieldId: 'project', name: 'Space', required: true, hasDefaultValue: false },
        { fieldId: 'description', name: 'Description', required: false },
        { fieldId: 'labels', name: 'Labels', required: false },
        { fieldId: 'priority', name: 'Priority', required: false, hasDefaultValue: true },
        { fieldId: 'parent', name: 'Parent', required: false },
        { fieldId: 'customfield_10016', name: 'Story point estimate', required: false, schema: { type: 'number' } },
      ];
      if (this.opts.requiredCustomField) fields.push({ fieldId: 'customfield_20000', name: 'Cost centre', required: true, hasDefaultValue: false });
      return ok({ fields });
    }
    if (method === 'GET' && p === '/rest/api/3/issueLinkType') return ok({ issueLinkTypes: [{ id: '1', name: 'Blocks', inward: 'is blocked by', outward: 'blocks' }, { id: '2', name: 'Relates', inward: 'relates to', outward: 'relates to' }] });
    if (method === 'POST' && p === '/rest/api/3/issue/bulk') {
      if (!this.opts.canCreate) return { status: 403, body: { errorMessages: ['You do not have permission to create issues in this project.'] } };
      this.bulkCalls++;
      const issues: any[] = [];
      const errors: any[] = [];
      (body.issueUpdates as any[]).forEach((u, idx) => {
        const n = this.elementCount++;
        if (n === this.opts.failElementOnce && !this.failedOnce) {
          this.failedOnce = true;
          errors.push({ status: 400, failedElementNumber: idx, elementErrors: { errors: { summary: 'Simulated validation failure' } } });
          return;
        }
        const parentKey = u.fields.parent?.key;
        if (parentKey && !this.issues.some((i) => i.key === parentKey)) {
          errors.push({ status: 400, failedElementNumber: idx, elementErrors: { errors: { parent: 'Parent does not exist' } } });
          return;
        }
        const id = String(20000 + this.issues.length);
        const key = `${K}-${this.issues.length + 1}`;
        this.issues.push({ id, key, fields: u.fields, properties: Object.fromEntries((u.properties ?? []).map((pp: any) => [pp.key, pp.value])), attachments: [] });
        issues.push({ id, key, self: `https://simulated.invalid/rest/api/3/issue/${id}` });
      });
      if (this.bulkCalls === this.opts.crashAfterBulkCall) throw new Error('Simulated network failure after Jira accepted the batch');
      return { status: issues.length ? 201 : 400, body: { issues, errors } };
    }
    if (method === 'GET' && p === '/rest/api/3/search/jql') {
      const label = (qs.get('jql') ?? '').match(/labels = "([^"]+)"/)?.[1];
      const found = this.issues.filter((i) => (i.fields.labels ?? []).includes(label));
      return ok({ issues: found.map((i) => ({ id: i.id, key: i.key, properties: i.properties })) });
    }
    if (method === 'POST' && p === '/rest/api/3/issueLink') {
      if (!this.opts.canLink) return { status: 403, body: {} };
      this.links.push({ type: body.type.name, outward: body.outwardIssue.key, inward: body.inwardIssue.key });
      return { status: 201, body: {} };
    }
    const gi = p.match(/^\/rest\/api\/3\/issue\/([A-Z]+-\d+)$/);
    if (method === 'GET' && gi) {
      const is = this.issues.find((i) => i.key === gi[1]);
      return is ? ok({ id: is.id, key: is.key, fields: is.fields }) : { status: 404, body: {} };
    }
    return { status: 404, body: { errorMessages: [`Simulated Jira does not implement ${method} ${p}`] } };
  }

  async attach(issueKey: string, fileName: string, bytes: Uint8Array): Promise<JiraResponse> {
    if (!this.opts.canAttach) return { status: 403, body: {} };
    const is = this.issues.find((i) => i.key === issueKey);
    if (!is) return { status: 404, body: {} };
    is.attachments.push({ filename: fileName, size: bytes.length });
    return { status: 200, body: [{ filename: fileName, size: bytes.length }] };
  }
}

function ok(body: unknown): JiraResponse {
  return { status: 200, body };
}
