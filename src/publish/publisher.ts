import type { JiraApi, JiraResponse } from '../app/jira';
import type { PlanDoc, Priority, WorkItem } from '../agent/plan/types';
import { describeItem } from './describe';
import type { Discovery } from './discovery';
import { buildItems, buildLinks, canEstimateOnBoard, type HierarchyMapping, type PubItem, type PubLink } from './mapping';

/**
 * Publishing engine: a persisted state machine that creates real Jira work items in small, resumable steps.
 *
 *  - One publication per (Jira site, TraceForge project, plan version, Jira project). Repeating it never creates
 *    anything again: every item keeps its Jira id and key in the stored state.
 *  - Before each create request the affected items are recorded as "in flight". If the outcome is unknown (timeout,
 *    network failure, server error), Jira is searched for this publication's items first; only items Jira confirms as
 *    absent, twice and after its index had time to catch up, are created again.
 *  - Parents are always created before children. Nothing is ever deleted or modified after creation.
 */

export type Phase = 'create' | 'estimates' | 'links' | 'verify' | 'done';
export interface PubFile {
  id: 'prd' | 'design';
  label: string;
  name: string;
  mime: string;
  size: number;
  /** Where the backend finds the bytes; null when the document is not available. */
  source: string | null;
  status: 'pending' | 'attached' | 'failed' | 'unavailable' | 'skipped';
  tried?: boolean;
  attachmentId?: string;
  note?: string;
}
export interface Publication {
  id: string;
  /** Everything that makes this publication unique. */
  identity: string;
  label: string;
  projectId: string;
  planId: string;
  planVersion: number;
  designVersion: number;
  account: string;
  site: string;
  jira: Discovery['project'];
  fields: Discovery['fields'];
  mapping: HierarchyMapping;
  board: Discovery['board'];
  canLink: boolean;
  /** Story points still to be set through the board, because the create form does not have the field. */
  estimates?: { fields: string[]; checked: boolean; errors: number; list: { ref: string; points: number; done: boolean }[] } | null;
  items: PubItem[];
  links: PubLink[];
  files: PubFile[];
  phase: Phase;
  status: 'running' | 'partial' | 'complete';
  /** Why it stopped, in words for the user. */
  problem?: string;
  inflight: { refs: string[]; at: number; misses: number; lastSearch?: number } | null;
  /** Jira asked for a pause (HTTP 429) or a check needs a moment; no request before this time. */
  notBefore?: number;
  waitReason?: string;
  fallbacks: string[];
  verified?: { checked: number; missing: string[]; wrongParent: string[] };
  verifyCursor: number;
  startedAt: string;
  updatedAt: string;
  finishedAt?: string;
}

export type StageId = 'initiative' | 'documents' | 'containers' | 'epics' | 'items' | 'subtasks' | 'estimates' | 'links' | 'verify';
export interface PubStage {
  id: StageId;
  label: string;
  done: number;
  total: number;
  failed: number;
  status: 'pending' | 'running' | 'done' | 'failed';
}

const BATCH = 20;
const LINKS_PER_STEP = 20;
/** Jira's search index follows creations with a delay; an item counts as absent only after this long. */
export const INDEX_SETTLE_MS = 25_000;
const SEARCH_EVERY_MS = 8_000;

const enc = encodeURIComponent;
const iso = (t: number) => new Date(t).toISOString();
const ok = (r: JiraResponse) => r.status >= 200 && r.status < 300;

export const identityOf = (p: { site: string; projectId: string; planId: string; planVersion: number; jiraProjectId: string }) => [p.site, p.projectId, p.planId, `v${p.planVersion}`, p.jiraProjectId].join('|');

export function newPublication(p: { id: string; identity: string; account: string; doc: PlanDoc; discovery: Discovery; mapping: HierarchyMapping; files: PubFile[]; fallbacks: string[]; now: number }): Publication {
  const { doc, discovery: d, mapping } = p;
  const items = buildItems(doc, mapping);
  const canLink = d.permissions.LINK_ISSUES;
  const target = documentTarget(items);
  const canAttach = d.permissions.CREATE_ATTACHMENTS;
  const works = indexItems(doc);
  const points = canEstimateOnBoard(d) && d.permissions.EDIT_ISSUES ? items.filter((i) => ['story', 'task', 'bug'].includes(i.kind) && !d.fields[i.typeId].storyPoints && typeof works.get(i.ref)?.storyPoints === 'number').map((i) => ({ ref: i.ref, points: works.get(i.ref)!.storyPoints!, done: false })) : [];
  return {
    id: p.id, identity: p.identity, label: `traceforge-${p.id.replace(/^pub_/, '').slice(0, 12)}`, projectId: doc.projectId, planId: doc.planId, planVersion: doc.planVersion, designVersion: doc.source.designVersion,
    account: p.account, site: d.site, jira: d.project, board: d.board, fields: d.fields, mapping, canLink, estimates: points.length ? { fields: d.pointFields, checked: false, errors: 0, list: points } : null, items, links: canLink ? buildLinks(doc, items, d.links).links : [],
    files: p.files.map((f) => (f.status !== 'pending' ? f : !canAttach ? { ...f, status: 'skipped', note: 'You do not have the “Create attachments” permission.' } : target ? f : { ...f, status: 'skipped', note: 'There is no work item to attach it to.' })),
    phase: 'create', status: 'running', inflight: null, fallbacks: p.fallbacks, verifyCursor: 0, startedAt: iso(p.now), updatedAt: iso(p.now),
  };
}

function indexItems(doc: PlanDoc) {
  const m = new Map<string, WorkItem>();
  const walk = (w: WorkItem) => { m.set(w.ref, w); w.children.forEach(walk); };
  walk(doc.initiative);
  return m;
}

/** Documents belong to the Initiative; without one, to the first Epic, which is stated in the preview. */
export function documentTarget(items: PubItem[]): PubItem | undefined {
  return items.find((i) => i.kind === 'initiative') ?? items.find((i) => i.kind === 'epic');
}

const PRIORITY: Record<Priority, RegExp[]> = { highest: [/^highest$/i, /^(critical|blocker|urgent)$/i, /^high$/i], high: [/^high$/i, /^major$/i], medium: [/^medium$/i, /^normal$/i], low: [/^low$/i, /^minor$/i] };

function payload(pub: Publication, i: PubItem, doc: PlanDoc, byRef: Map<string, WorkItem>): Record<string, unknown> {
  const f = pub.fields[i.typeId];
  const w = byRef.get(i.ref) ?? null;
  const parent = i.parent ? pub.items.find((x) => x.ref === i.parent) : null;
  const fields: Record<string, unknown> = { project: { id: pub.jira.id }, issuetype: { id: i.typeId }, summary: i.title.replace(/\s+/g, ' ').trim().slice(0, 250) };
  if (f.description) fields.description = describeItem(i, w, { doc, fields: f, linksAvailable: pub.canLink && pub.links.some((l) => l.kind === 'blocks') });
  if (parent) fields.parent = { id: parent.id };
  if (f.labels) {
    const sub = pub.mapping.substitutes[i.kind as 'epic'];
    fields.labels = ['traceforge', pub.label, ...(sub ? [`traceforge-${i.kind}`] : []), ...(w?.labels ?? []).map((l) => l.trim().replace(/\s+/g, '-').slice(0, 60)).filter(Boolean).slice(0, 6)];
  }
  if (w && f.priority?.length) {
    const name = PRIORITY[w.priority].map((re) => f.priority!.find((n) => re.test(n))).find(Boolean);
    if (name) fields.priority = { name };
  }
  if (w && f.storyPoints && w.storyPoints !== null) fields[f.storyPoints.id] = w.storyPoints;
  // Time is set on leaf items only: Jira adds children up, so parents with an estimate would be counted twice.
  if (w && f.timeTracking && !w.children.length && w.estimate && i.kind !== 'initiative' && i.kind !== 'epic') fields.timetracking = { originalEstimate: `${Math.max(1, Math.round((w.estimate.hoursLow + w.estimate.hoursHigh) / 2))}h` };
  if (f.epicName) fields[f.epicName] = i.title.slice(0, 120);
  return { fields, properties: [{ key: 'traceforge', value: { publication: pub.id, ref: i.ref, uuid: i.uuid, projectId: pub.projectId, planId: pub.planId, planVersion: pub.planVersion, designVersion: pub.designVersion } }] };
}

const errorText = (e: any, status: number) => {
  const m = [...Object.entries(e?.errors ?? {}).map(([k, v]) => `${k}: ${String(v)}`), ...(e?.errorMessages ?? []).map(String)].join('; ');
  return (m || `Jira answered HTTP ${status}.`).slice(0, 400);
};

function pause(pub: Publication, r: JiraResponse, now: number) {
  pub.notBefore = now + Math.min(300_000, Math.max(1_000, r.retryAfterMs ?? 15_000));
  pub.waitReason = 'Jira asked TraceForge to slow down (HTTP 429).';
}

function stop(pub: Publication, problem: string) {
  pub.status = 'partial';
  pub.problem = problem;
}

/** Finds this publication's items in Jira by its unique label and the stored property. */
async function findCreated(api: JiraApi, pub: Publication): Promise<Map<string, { id: string; key: string }> | null> {
  const labelled = pub.items.every((i) => pub.fields[i.typeId].labels);
  const jql = `project = ${pub.jira.id} AND ${labelled ? `labels = "${pub.label}"` : 'created >= "-1d"'} ORDER BY created DESC`;
  const out = new Map<string, { id: string; key: string }>();
  let token: string | undefined;
  for (let page = 0; page < 10; page++) {
    const r = await api.request('GET', `/rest/api/3/search/jql?jql=${enc(jql)}&fields=summary&properties=traceforge&maxResults=100${token ? `&nextPageToken=${enc(token)}` : ''}`);
    if (!ok(r)) return null;
    for (const is of r.body.issues ?? []) {
      const p = is.properties?.traceforge;
      if (p?.publication === pub.id && p.ref) out.set(String(p.ref), { id: String(is.id), key: String(is.key) });
    }
    token = r.body.nextPageToken;
    if (!token) break;
  }
  return out;
}

export interface StepIo {
  now: () => number;
  save: (p: Publication) => Promise<void>;
  /** Reads a stored document; null when it is gone. */
  file: (source: string) => Promise<Uint8Array | null>;
}

/** Performs one bounded unit of work and saves the result. Call repeatedly until the status is not "running". */
export async function publishStep(api: JiraApi, pub: Publication, doc: PlanDoc, io: StepIo): Promise<Publication> {
  if (pub.status !== 'running') return pub;
  const now = io.now();
  if (pub.notBefore && now < pub.notBefore) return pub;
  pub.notBefore = undefined;
  pub.waitReason = undefined;
  const save = async () => { pub.updatedAt = iso(io.now()); await io.save(pub); return pub; };
  const created = (i: PubItem, x: { id: string; key: string }) => Object.assign(i, { status: 'created', id: String(x.id), key: String(x.key), at: iso(io.now()), error: undefined });

  // 1. Unknown outcome of an earlier create request: ask Jira before anything is repeated.
  if (pub.inflight) {
    const fl = pub.inflight;
    const found = await findCreated(api, pub).catch(() => null);
    if (found) for (const i of pub.items) if (i.status !== 'created' && found.has(i.ref)) created(i, found.get(i.ref)!);
    const open = pub.items.filter((i) => fl.refs.includes(i.ref) && i.status !== 'created');
    if (!open.length) pub.inflight = null;
    else {
      if (found) fl.misses++;
      if (found && fl.misses >= 2 && now - fl.at >= INDEX_SETTLE_MS) pub.inflight = null;
      else {
        pub.notBefore = now + SEARCH_EVERY_MS;
        pub.waitReason = 'Checking in Jira which items were created before the connection was interrupted.';
      }
    }
    return save();
  }

  if (pub.phase === 'create') {
    const files = pub.files.filter((f) => f.status === 'pending');
    const target = documentTarget(pub.items);
    if (files.length && target?.status === 'created') {
      await attachOne(api, pub, files[0], target, io);
      return save();
    }
    const failed = new Set(pub.items.filter((i) => i.status === 'failed').map((i) => i.ref));
    for (const i of pub.items) if (i.status === 'pending' && i.parent && failed.has(i.parent)) { Object.assign(i, { status: 'failed', error: `Its parent ${i.parent} was not created.` }); failed.add(i.ref); }
    const pending = pub.items.filter((i) => i.status === 'pending');
    if (!pending.length) { pub.phase = 'estimates'; return save(); }
    const order = Math.min(...pending.map((i) => i.order));
    const batch = pending.filter((i) => i.order === order).slice(0, BATCH);
    const byRef = indexItems(doc);

    pub.inflight = { refs: batch.map((i) => i.ref), at: now, misses: 0 };
    await save();
    let r: JiraResponse;
    try {
      r = await api.request('POST', '/rest/api/3/issue/bulk', { issueUpdates: batch.map((i) => payload(pub, i, doc, byRef)) });
    } catch {
      return save(); // unknown outcome: reconciled in the next step
    }
    if (r.status === 429) { pub.inflight = null; pause(pub, r, io.now()); return save(); }
    if (r.status >= 500 || r.status === 408) return save();
    pub.inflight = null;
    if (r.status === 401 || r.status === 403) { stop(pub, 'Jira refused to create work items: your permission to create them in this project is missing or has changed.'); return save(); }
    const issues: any[] = r.body?.issues ?? [];
    const errors: any[] = r.body?.errors ?? [];
    const bad = new Map<number, string>(Array.isArray(errors) ? errors.map((e) => [Number(e.failedElementNumber), errorText(e.elementErrors, e.status ?? r.status)]) : []);
    if (issues.length + bad.size !== batch.length) {
      if (issues.length) {
        // Jira's answer does not say clearly which items exist: look them up instead of guessing.
        pub.inflight = { refs: batch.map((i) => i.ref), at: now, misses: 0 };
        return save();
      }
      const why = errorText(Array.isArray(errors) ? r.body : { ...r.body, errors }, r.status);
      batch.forEach((_, n) => bad.has(n) || bad.set(n, why));
    }
    let k = 0;
    batch.forEach((i, n) => (bad.has(n) ? Object.assign(i, { status: 'failed', error: bad.get(n) }) : created(i, issues[k++])));
    return save();
  }

  if (pub.phase === 'estimates') {
    const e = pub.estimates;
    const idOf = new Map(pub.items.filter((i) => i.status === 'created').map((i) => [i.ref, i.id!]));
    const todo = e?.list.filter((x) => !x.done && idOf.has(x.ref)).slice(0, LINKS_PER_STEP) ?? [];
    if (!e || !todo.length || !pub.board) { pub.phase = 'links'; return save(); }
    // Optional: without it the points are still in every description, so a refusal never makes the result partial.
    const giveUp = () => { pub.estimates = null; pub.fallbacks = [...pub.fallbacks, 'Story points could not be set through the board for all items; they are in the descriptions.']; };
    const path = (ref: string) => `/rest/agile/1.0/issue/${enc(idOf.get(ref)!)}/estimation?boardId=${pub.board!.id}`;
    const problem = (r: JiraResponse | null) => { if (r?.status === 429) pause(pub, r, io.now()); else if (!r || r.status >= 500) { if (++e.errors >= 3) giveUp(); } else giveUp(); };
    if (!e.checked) {
      // The board may estimate in another field, for example time: points must not be written there.
      const r = await api.request('GET', path(todo[0].ref)).catch(() => null);
      if (!r || !ok(r)) { problem(r); return save(); }
      if (!e.fields.includes(String(r.body?.fieldId))) { giveUp(); return save(); }
      e.checked = true;
    }
    for (let n = 0; n < todo.length && !pub.notBefore && pub.estimates; n += 5) {
      const rs = await Promise.all(todo.slice(n, n + 5).map(async (x) => ({ x, r: await api.request('PUT', path(x.ref), { value: String(x.points) }).catch(() => null) })));
      for (const { x, r } of rs) if (r && ok(r)) x.done = true; else if (pub.estimates) problem(r);
    }
    return save();
  }

  if (pub.phase === 'links') {
    const keyOf = new Map(pub.items.map((i) => [i.ref, i.key]));
    const todo = pub.links.filter((l) => l.status === 'pending');
    for (const l of todo) if (!keyOf.get(l.from) || !keyOf.get(l.to)) Object.assign(l, { status: 'failed', error: 'One of the two work items was not created.' });
    const batch = todo.filter((l) => l.status === 'pending').slice(0, LINKS_PER_STEP);
    if (!batch.length) { pub.phase = 'verify'; pub.verifyCursor = 0; pub.verified = { checked: 0, missing: [], wrongParent: [] }; return save(); }
    for (let n = 0; n < batch.length && !pub.notBefore; n += 5) {
      await Promise.all(batch.slice(n, n + 5).map(async (l) => {
        // Creating an identical link twice has no effect in Jira, so an unknown outcome is simply repeated.
        // Checked against real Jira on 2026-12-21: the item sent as inwardIssue is the one that "blocks" the outwardIssue.
        const r = await api.request('POST', '/rest/api/3/issueLink', { type: { name: l.type }, inwardIssue: { key: keyOf.get(l.from) }, outwardIssue: { key: keyOf.get(l.to) } }).catch(() => null);
        if (r && ok(r)) l.status = 'linked';
        else if (r?.status === 429) pause(pub, r, io.now());
        else if (r && r.status < 500) Object.assign(l, { status: 'failed', error: errorText(r.body, r.status) });
        else if (l.error) l.status = 'failed';
        else l.error = 'Jira did not answer.';
      }));
    }
    return save();
  }

  if (pub.phase === 'verify') {
    const made = pub.items.filter((i) => i.status === 'created');
    const slice = made.slice(pub.verifyCursor, pub.verifyCursor + 100);
    if (slice.length) {
      const r = await api.request('POST', '/rest/api/3/issue/bulkfetch', { issueIdsOrKeys: slice.map((i) => i.id), fields: ['parent', 'issuetype'] }).catch(() => null);
      if (r?.status === 429) { pause(pub, r, io.now()); return save(); }
      if (!r || !ok(r)) { stop(pub, 'The created work items could not be checked in Jira. Resume to check again.'); return save(); }
      const got = new Map<string, any>((r.body.issues ?? []).map((x: any) => [String(x.id), x]));
      const idOf = new Map(pub.items.map((i) => [i.ref, i.id]));
      for (const i of slice) {
        const x = got.get(i.id!);
        if (!x) pub.verified!.missing.push(i.ref);
        else if (i.parent && String(x.fields?.parent?.id ?? '') !== idOf.get(i.parent)) pub.verified!.wrongParent.push(i.ref);
        pub.verified!.checked++;
      }
      pub.verifyCursor += slice.length;
      if (pub.verifyCursor < made.length) return save();
    }
    finish(pub, iso(io.now()));
    return save();
  }
  return pub;
}

function finish(pub: Publication, at: string) {
  const failed = pub.items.filter((i) => i.status !== 'created').length;
  const links = pub.links.filter((l) => l.status === 'failed').length;
  const files = pub.files.filter((f) => f.status === 'failed').length;
  const v = pub.verified!;
  const why = [
    failed && `${failed} work item(s) were not created`,
    v.missing.length && `${v.missing.length} created item(s) can no longer be found in Jira`,
    v.wrongParent.length && `${v.wrongParent.length} item(s) do not have the expected parent`,
    links && `${links} link(s) were not created`,
    files && `${files} document(s) were not attached`,
  ].filter(Boolean);
  pub.phase = 'done';
  pub.status = why.length ? 'partial' : 'complete';
  pub.problem = why.length ? `${why.join('; ')}.` : undefined;
  pub.finishedAt = at;
}

async function attachOne(api: JiraApi, pub: Publication, f: PubFile, target: PubItem, io: StepIo) {
  if (f.tried) {
    // An earlier upload may have arrived: do not attach the same document twice.
    const r = await api.request('GET', `/rest/api/3/issue/${enc(target.id!)}?fields=attachment`).catch(() => null);
    const hit = r && ok(r) ? (r.body.fields?.attachment ?? []).find((a: any) => a.filename === f.name && Number(a.size) === f.size) : null;
    if (hit) return void Object.assign(f, { status: 'attached', attachmentId: String(hit.id), note: undefined });
    if (!r || !ok(r)) return void Object.assign(f, { status: 'failed', note: 'Jira could not be asked whether the document is already attached.' });
  }
  const bytes = f.source ? await io.file(f.source).catch(() => null) : null;
  if (!bytes?.length) return void Object.assign(f, { status: 'failed', note: 'The document could not be read from TraceForge storage.' });
  f.size = bytes.length;
  f.tried = true;
  await io.save(pub);
  const r = await api.attach(target.id!, f.name, bytes, f.mime).catch(() => null);
  if (r && ok(r)) {
    const b = typeof r.body === 'string' ? safeJson(r.body) : r.body;
    return void Object.assign(f, { status: 'attached', attachmentId: String(b?.[0]?.id ?? ''), note: undefined });
  }
  if (r?.status === 429) return pause(pub, r, io.now());
  Object.assign(f, { status: 'failed', note: !r ? 'The upload was interrupted.' : r.status === 413 ? 'The file is larger than this Jira site allows.' : r.status === 403 || r.status === 404 ? 'You are not allowed to add attachments here.' : `Jira refused the upload (HTTP ${r.status}).` });
}

const safeJson = (s: string): any => { try { return JSON.parse(s); } catch { return null; } };

/** Continues after a problem: only items, links and documents that are not done yet are attempted again. */
export function resumePublication(pub: Publication): Publication {
  if (pub.status !== 'partial') return pub;
  for (const i of pub.items) if (i.status === 'failed') Object.assign(i, { status: 'pending', error: undefined });
  for (const l of pub.links) if (l.status === 'failed') Object.assign(l, { status: 'pending', error: undefined });
  for (const f of pub.files) if (f.status === 'failed' && f.source) Object.assign(f, { status: 'pending', note: undefined });
  Object.assign(pub, { phase: 'create', status: 'running', problem: undefined, finishedAt: undefined, notBefore: undefined, waitReason: undefined });
  return pub;
}

/** Progress for the page: only stages that apply, always with real counts. */
export function stagesOf(pub: Publication): PubStage[] {
  const groups: [StageId, string, PubItem['kind'][]][] = [
    ['initiative', `Creating ${pub.mapping.initiative?.name ?? 'Initiative'}`, ['initiative']],
    ['containers', `Creating ${pub.mapping.intermediates.map((t) => t.name).join(' and ') || 'containers'}`, ['container']],
    ['epics', 'Creating Epics', ['epic']],
    ['items', 'Creating Stories, Tasks and Bugs', ['story', 'task', 'bug']],
    ['subtasks', 'Creating Subtasks', ['subtask']],
  ];
  const mk = (id: StageId, label: string, total: number, done: number, failed: number): PubStage => ({ id, label, total, done, failed, status: done + failed >= total ? (failed ? 'failed' : 'done') : 'pending' });
  const out = groups.map(([id, label, kinds]) => {
    const l = pub.items.filter((i) => kinds.includes(i.kind));
    return mk(id, label, l.length, l.filter((i) => i.status === 'created').length, l.filter((i) => i.status === 'failed').length);
  }).filter((s) => s.total);
  const files = pub.files.filter((f) => !['unavailable', 'skipped'].includes(f.status));
  if (files.length) out.splice(Math.max(1, out.findIndex((s) => s.id === (pub.mapping.initiative ? 'initiative' : 'epics')) + 1), 0, mk('documents', 'Uploading approved documentation', files.length, files.filter((f) => f.status === 'attached').length, files.filter((f) => f.status === 'failed').length));
  if (pub.estimates) out.push(mk('estimates', 'Setting story points', pub.estimates.list.length, pub.estimates.list.filter((x) => x.done).length, 0));
  if (pub.links.length) out.push(mk('links', 'Linking dependencies', pub.links.length, pub.links.filter((l) => l.status === 'linked').length, pub.links.filter((l) => l.status === 'failed').length));
  const made = pub.items.filter((i) => i.status === 'created').length;
  const bad = pub.verified ? pub.verified.missing.length + pub.verified.wrongParent.length : 0;
  out.push({ id: 'verify', label: 'Verifying published work', total: made, done: pub.verified ? pub.verified.checked - bad : 0, failed: bad, status: pub.phase === 'done' ? (bad ? 'failed' : 'done') : 'pending' });
  if (pub.status === 'running') {
    const current = out.find((s) => s.status === 'pending');
    if (current) current.status = 'running';
  }
  return out;
}

/** What the page may see: no account ids, storage keys or field metadata. */
export function publicationView(p: Publication) {
  const { fields: _f, account: _a, identity: _i, estimates: _e, files, inflight, notBefore, ...rest } = p;
  return { ...rest, files: files.map(({ source, tried: _t, ...f }) => ({ ...f, available: !!source })), stages: stagesOf(p), checking: !!inflight, waitSeconds: notBefore ? Math.max(0, Math.ceil((notBefore - Date.now()) / 1000)) : 0, created: p.items.filter((i) => i.status === 'created').length };
}
