import type { ChatRequest } from '../../src/agent/llm';
import { needsOf } from '../../src/agent/plan/coverage';
import type { CharterOut, EpicOutline, EpicsOut, ItemOut, PlanOpsOut, PlanOp, ItemSpec } from '../../src/agent/plan/types';
import type { DesignState, Requirement } from '../../src/agent/schemas';
import { defaultHandler, ScriptedLlm, type Handler } from './mock';

/**
 * OFFLINE MOCK of the Engineering Planning Agent, for tests and the local demo server (LLM_PROVIDER=mock).
 * It derives deterministic, schema-valid outputs from the context the application sends (component names,
 * technologies, requirement IDs), so the harness — identifiers, validation, rollups, scheduling, authorization,
 * versioning and rendering — can be exercised without any model. Its output is NOT AI reasoning and is labelled so.
 */

export const MOCK_NOTE = '_Offline mock response — no AI model was called._';

const allText = (req: ChatRequest) => req.messages.map((m) => m.content).join('\n');
const userText = (req: ChatRequest) => /<user_message>\n([\s\S]*?)\n<\/user_message>/.exec(allText(req))?.[1] ?? '';

interface Ctx {
  cloud: string;
  comps: { id: string; name: string; kind: string; tech: string }[];
  decs: string[];
  reqs: { id: string; st: string }[];
  constraints: string;
}

function parse(text: string): Ctx {
  const comps = [...text.matchAll(/^(\S+) \| ([^|]+?) \| (\w+) \| ([^@\n]+?) @/gm)].map((m) => ({ id: m[1], name: m[2].trim(), kind: m[3], tech: m[4].trim() }));
  const decs = [...text.matchAll(/^(ADR-\d{3}) /gm)].map((m) => m[1]);
  const reqs = [...text.matchAll(/^((?:FR|NFR|BR|SEC|CON|DEP|OPS|CAP)-\d{3}) \((?:must|should|could)\) (.+)$/gm)].map((m) => ({ id: m[1], st: m[2] }));
  const cloud = (/^PLATFORM: ([^(\n]+)/m.exec(text)?.[1] ?? 'the cloud').trim();
  const constraints = /ORGANIZATIONAL CONSTRAINTS \(authoritative\):\n([\s\S]*?)\n\n/.exec(text)?.[1] ?? '';
  return { cloud, comps, decs, reqs, constraints };
}

const KW: Record<string, RegExp> = {
  security: /secur|encrypt|pci|gdpr|auth|privacy|rbac|secret/i,
  quality: /latency|p9\d|throughput|load|performance|availability|uptime/i,
  observability: /monitor|alert|log|trace|metric|observab/i,
  data: /retain|retention|backup|data|store|history|archive/i,
  release: /deploy|release|downtime|rollback/i,
};
const reqsFor = (c: Ctx, re: RegExp, n = 3) => c.reqs.filter((r) => re.test(r.st)).slice(0, n).map((r) => r.id);
const words = (s: string) => s.toLowerCase().split(/[^a-z0-9]+/).filter((w) => w.length > 3);

export function mockEpics(text: string): EpicsOut {
  const c = parse(text);
  const store = c.comps.find((x) => x.kind === 'datastore');
  const services = c.comps.filter((x) => ['service', 'worker'].includes(x.kind)).slice(0, 4);
  const tooling = /\[ci\]|\[iac\]/.test(c.constraints) ? [] : ['CI/CD and infrastructure-as-code tooling are not specified by the design; Terraform and a hosted CI service are assumed.'];
  const e = (key: string, title: string, domain: EpicsOut['epics'][number]['domain'], requirementIds: string[], componentIds: string[], decisionIds: string[] = []) => ({
    key, title, domain, description: `Delivers ${title.toLowerCase()} for the approved architecture, scoped to the components and requirements cited. Work is sized for the default team and sequenced by its dependencies.`, expectedOutcome: `${title} is complete and verified in staging.`, acceptanceCriteria: ['All child items meet their acceptance criteria', 'Evidence is linked from each work item'], priority: 'high' as const, requirementIds, decisionIds, componentIds, basis: (requirementIds.length ? 'requirement' : componentIds.length || decisionIds.length ? 'architecture' : 'engineering-practice') as 'requirement',
  });
  const epics: EpicsOut['epics'] = [
    e('E1', `Provision ${c.cloud} environments`, 'cloud-infrastructure', [], [store?.id].filter(Boolean) as string[], c.decs.slice(0, 2)),
    e('E2', 'Automate infrastructure and delivery pipelines', 'ci-cd', reqsFor(c, KW.release), [], c.decs.slice(2, 3)),
    ...services.map((s, i) => e(`E${3 + i}`, `Deliver ${s.name.replace(/ (service|worker|api)$/i, '')} capability`, 'software-engineering', c.reqs.filter((r) => r.id.startsWith('FR') && words(s.name).some((w) => r.st.toLowerCase().includes(w))).slice(0, 3).map((r) => r.id).concat(c.reqs.filter((r) => r.id.startsWith('FR')).slice(i, i + 1).map((r) => r.id)), [s.id])),
  ];
  const n = epics.length;
  if (store) epics.push(e(`E${n + 1}`, `Build the ${store.tech} data layer`, 'data', reqsFor(c, KW.data), [store.id]));
  const m = epics.length;
  epics.push(
    e(`E${m + 1}`, 'Instrument services and alerting', 'observability', reqsFor(c, KW.observability), []),
    e(`E${m + 2}`, 'Secure identities, secrets and network access', 'security', reqsFor(c, KW.security), []),
    e(`E${m + 3}`, 'Validate performance and resilience', 'quality', reqsFor(c, KW.quality), []),
    e(`E${m + 4}`, 'Prepare production operations and release', 'release', reqsFor(c, KW.release), []),
  );
  const svcKeys = epics.filter((x) => x.domain === 'software-engineering').map((x) => x.key);
  return {
    initiative: { title: `${/APPROVED SYSTEM DESIGN v\d+: ([^—\n]+)/.exec(text)?.[1]?.trim() ?? 'Product'} — build and launch`, description: 'Deliver the approved system design to production with verified operational readiness, traceable to the approved requirements and decisions. Scope covers environments, delivery automation, product capabilities, data, observability, security, quality validation and production operations.', businessObjective: 'Launch the product on the approved architecture with verified readiness.', scope: ['Environments and delivery automation', 'Product capabilities', 'Operational readiness'], outcomes: ['Production release completed', 'SLOs monitored with alerting', 'Runbooks handed over'] },
    epics,
    milestones: [
      { name: 'Environments ready', description: 'Environments and pipelines can deploy every service.', epicKeys: ['E1', 'E2'] },
      { name: 'Core flows integrated', description: 'Product capabilities work end to end in staging.', epicKeys: svcKeys },
      { name: 'Production readiness', description: 'Validation, security and operations complete.', epicKeys: epics.filter((x) => ['quality', 'security', 'observability'].includes(x.domain)).map((x) => x.key) },
    ],
    toolingAssumptions: tooling,
    planningNotes: ['Mock plan for offline verification.'],
  };
}

const asReq = (r: { id: string; st: string }) => ({ id: r.id, statement: r.st, kind: r.id.startsWith('FR') ? 'functional' : r.id.startsWith('CAP') ? 'capacity' : r.id.startsWith('OPS') ? 'operational' : r.id.startsWith('SEC') ? 'security' : r.id.startsWith('BR') ? 'business-rule' : 'nfr' }) as unknown as Requirement;

/** Compact outline in which every requirement shown has an owner that can really deliver it. */
export function mockOutline(text: string): { epics: EpicOutline[] } {
  const c = parse(text);
  const epics: EpicOutline[] = mockEpics(text).epics.map((e) => ({ key: e.key, title: e.title, objective: e.expectedOutcome, domain: e.domain, requirementIds: [...e.requirementIds], componentIds: e.componentIds, decisionIds: e.decisionIds, dependsOn: [] }));
  const queues = c.comps.filter((x) => ['queue', 'stream'].includes(x.kind)).map((x) => x.id);
  epics[0].componentIds = [...epics[0].componentIds, ...queues];
  const builds = epics.filter((e) => !['quality', 'release', 'documentation'].includes(e.domain));
  const features = epics.filter((e) => e.domain === 'software-engineering');
  const own = (e: EpicOutline | undefined, id: string) => { if (e && !e.requirementIds.includes(id)) e.requirementIds.push(id); };
  c.reqs.forEach((r, i) => {
    const n = needsOf(asReq(r));
    if (n.implementation && !builds.some((e) => e.requirementIds.includes(r.id))) own(/^(FR|BR|DEP)/.test(r.id) && features.length ? features[i % features.length] : r.id.startsWith('SEC') ? epics.find((e) => e.domain === 'security') : epics[0], r.id);
    if (n.verification === 'performance') own(epics.find((e) => e.domain === 'quality'), r.id);
    if (n.verification === 'recovery') own(epics.find((e) => e.domain === 'data'), r.id);
  });
  return { epics };
}

export function mockExtend(text: string) {
  const ids = [...(/REQUIREMENTS WITHOUT AN OWNER:\n([\s\S]*?)\n\n/.exec(text)?.[1] ?? '').matchAll(/^([A-Z]+-\d{3}) /gm)].map((m) => m[1]);
  const epics = [...text.matchAll(/^(E\d+): .+? \[([a-z-]+)\]/gm)].map((m) => ({ key: m[1], domain: m[2] }));
  const features = epics.filter((e) => e.domain === 'software-engineering');
  return { assignments: ids.map((requirementId, i) => ({ requirementId, epicKeys: [(features.length ? features : epics)[i % (features.length || epics.length)].key] })), newEpics: [] };
}

export function mockCharter(text: string): CharterOut {
  const keys = [...text.matchAll(/^(E\d+): /gm)].map((m) => m[1]);
  const m = mockEpics(text);
  return { initiative: m.initiative, milestones: [{ ...m.milestones[0], epicKeys: keys.slice(0, 2) }, { ...m.milestones[1], epicKeys: keys.slice(2, -4) }, { ...m.milestones[2], epicKeys: keys.slice(-4) }].filter((x) => x.epicKeys.length), toolingAssumptions: m.toolingAssumptions, planningNotes: m.planningNotes };
}

const phrase = (s: string, n = 9) => s.replace(/[.;:].*$/, '').split(/\s+/).slice(0, n).join(' ');
/** One work item that delivers one stated piece of scope. */
export function mockItemFor(id: string, statement: string, key = 'T1'): ItemOut {
  const load = /^[A-Z]+-\d/.test(id) && needsOf(asReq({ id, st: statement })).verification === 'performance';
  return { key, type: id.startsWith('FR') ? 'story' : 'task', title: load ? `Run load tests to verify ${phrase(statement)}` : `Implement ${phrase(statement)}`, description: `Delivers: ${statement}`, expectedOutcome: `${phrase(statement)} works in staging.`, acceptanceCriteria: [`Staging demonstrates that ${phrase(statement, 16)}`, 'A recovery test and a load test under peak volume are recorded'], implementationNotes: null, priority: 'high', role: load ? 'QA Engineer' : 'Backend Engineer', storyPoints: 5, hoursLow: 12, hoursHigh: 20, confidence: 'medium', estimateRationale: 'Mock estimate for offline verification.', labels: [], requirementIds: /^(FR|NFR|BR|SEC|CON|DEP|OPS|CAP)-/.test(id) ? [id] : [], decisionIds: [], componentIds: [], basis: 'requirement', externalWaitDays: null, externalWaitReason: null, blockedBy: [], subtasks: [] };
}

export function mockReview(text: string) {
  const body = text.slice(text.indexOf('REQUIREMENTS TO CHECK:'));
  return { reviews: [...body.matchAll(/^([A-Z]+-\d{3}) \(\w+\) .+\n  cited by: (.+)$/gm)].map((m) => ({ requirementId: m[1], verdict: (m[2].startsWith('none') ? 'missing' : 'covered') as 'missing' | 'covered', gap: m[2].startsWith('none') ? 'Nothing delivers this requirement.' : '', unlinkedRef: null as string | null, evidence: null as string | null })) };
}

export function mockRepair(text: string) {
  const body = text.slice(text.indexOf('MISSING ENGINEERING WORK:'));
  const epics = [...text.matchAll(/^(EPIC-\d{3,}) (.+)$/gm)].map((m) => ({ ref: m[1], w: words(m[2]) }));
  return { extensions: [], additions: [...body.matchAll(/^(\S+): (.+)\n  gap: /gm)].map((m, i) => ({ epicRef: epics.find((e) => e.ref === m[1])?.ref ?? epics.find((e) => e.w.some((w) => m[2].toLowerCase().includes(w)))?.ref ?? epics[0].ref, item: mockItemFor(m[1], m[2], `T${i + 1}`) })) };
}

type Tpl = Omit<ItemOut, 'key' | 'requirementIds' | 'decisionIds' | 'componentIds' | 'basis' | 'labels' | 'implementationNotes' | 'confidence' | 'externalWaitDays' | 'externalWaitReason' | 'blockedBy' | 'subtasks' | 'acceptanceCriteria' | 'expectedOutcome' | 'description' | 'estimateRationale'> & { subtasks?: [string, number, number][]; blockedBy?: string[]; wait?: [number, string] };

export function mockItems(text: string) {
  const c = parse(text);
  const m = /EPIC (E\d+): (.+?) \[([a-z-]+)\]\n/.exec(text);
  const domain = m?.[3] ?? 'software-engineering';
  const title = m?.[2] ?? 'Capability';
  const cites = [...text.matchAll(/^Cites: (.+)$/gm)].flatMap((x) => x[1].split(', '));
  const reqIds = cites.filter((x) => /^(FR|NFR|BR|SEC|CON|DEP|OPS|CAP)-/.test(x));
  const st = (id: string) => c.reqs.find((r) => r.id === id)?.st ?? id;
  const epic = { description: `Delivers ${title.toLowerCase()} for the approved architecture, scoped to the components and requirements cited. Work is sized for the default team and sequenced by its dependencies.`, expectedOutcome: `${title} is complete and verified in staging.`, acceptanceCriteria: ['All child items meet their acceptance criteria', 'Evidence is linked from each work item'], priority: 'high' as const };
  // Later parts of an epic plan only the requirements they were given.
  if (/covers part (?:[2-9]|\d{2,}) of/.test(text)) return { epic, items: reqIds.map((id, i) => mockItemFor(id, st(id), `T${i + 1}`)) };
  const store = c.comps.find((x) => x.kind === 'datastore');
  const svcName = /Deliver (.+) capability/.exec(title)?.[1] ?? 'core';
  const comp = c.comps.find((x) => x.name.toLowerCase().startsWith(svcName.toLowerCase())) ?? c.comps[0];
  const T: Record<string, Tpl[]> = {
    'cloud-infrastructure': [
      { type: 'task', title: `Provision ${c.cloud} environments and networking`, priority: 'highest', role: 'DevOps Engineer', storyPoints: 5, hoursLow: 16, hoursHigh: 28, subtasks: [['Create dev, staging and production environments', 8, 12], ['Configure private networking and egress rules', 8, 14]] },
      { type: 'task', title: `Provision ${store?.tech ?? 'the primary database'} with high availability`, priority: 'highest', role: 'DevOps Engineer', storyPoints: 5, hoursLow: 14, hoursHigh: 24, blockedBy: ['T1'] },
      { type: 'task', title: 'Configure DNS zones and TLS certificates', priority: 'high', role: 'DevOps Engineer', storyPoints: 2, hoursLow: 6, hoursHigh: 10, blockedBy: ['T1'], wait: [5, 'Certificate issuance and domain validation'] },
      ...(c.comps.some((x) => ['queue', 'stream'].includes(x.kind)) ? [{ type: 'task' as const, title: 'Provision event queues with dead-letter handling', priority: 'high' as const, role: 'DevOps Engineer', storyPoints: 3, hoursLow: 8, hoursHigh: 14, blockedBy: ['T1'] }] : []),
    ],
    'ci-cd': [
      { type: 'task', title: 'Create Terraform module library and remote state', priority: 'highest', role: 'DevOps Engineer', storyPoints: 8, hoursLow: 24, hoursHigh: 40, subtasks: [['Configure remote state with locking', 4, 6], ['Write network, compute and database modules', 16, 28], ['Add nightly drift detection', 4, 6]] },
      { type: 'task', title: 'Build CI pipeline with tests and security scans', priority: 'high', role: 'DevOps Engineer', storyPoints: 5, hoursLow: 14, hoursHigh: 24 },
      { type: 'task', title: 'Automate environment promotion and rollback', priority: 'high', role: 'DevOps Engineer', storyPoints: 5, hoursLow: 14, hoursHigh: 22, blockedBy: ['T2'] },
    ],
    'software-engineering': [
      { type: 'story', title: `Deliver the ${svcName} flow end to end`, priority: 'highest', role: 'Backend Engineer', storyPoints: 8, hoursLow: 30, hoursHigh: 48, subtasks: [[`Implement ${svcName} API endpoints`, 10, 16], ['Implement business rules and validation', 10, 16], ['Implement persistence and error handling', 8, 14]] },
      { type: 'task', title: `Integrate ${comp?.name ?? svcName} with downstream components`, priority: 'high', role: 'Backend Engineer', storyPoints: 5, hoursLow: 14, hoursHigh: 24, blockedBy: ['T1'] },
      { type: 'task', title: `Write contract tests for the ${svcName} API`, priority: 'medium', role: 'QA Engineer', storyPoints: 3, hoursLow: 8, hoursHigh: 14, blockedBy: ['T1'] },
      { type: 'task', title: `Document the ${svcName} API contract`, priority: 'medium', role: 'Tech Lead', storyPoints: 2, hoursLow: 4, hoursHigh: 8, blockedBy: ['T1'] },
    ],
    data: [
      { type: 'task', title: 'Design the schema and automate migrations', priority: 'highest', role: 'Backend Engineer', storyPoints: 5, hoursLow: 14, hoursHigh: 22 },
      { type: 'task', title: 'Validate database backup and restore', priority: 'high', role: 'SRE', storyPoints: 3, hoursLow: 8, hoursHigh: 14 },
      { type: 'task', title: 'Tune indexes and connection pooling', priority: 'medium', role: 'Backend Engineer', storyPoints: 3, hoursLow: 8, hoursHigh: 12, blockedBy: ['T1'] },
    ],
    observability: [
      { type: 'task', title: 'Instrument services with OpenTelemetry tracing', priority: 'high', role: 'SRE', storyPoints: 5, hoursLow: 14, hoursHigh: 22 },
      { type: 'task', title: 'Build service health dashboards', priority: 'medium', role: 'SRE', storyPoints: 3, hoursLow: 8, hoursHigh: 12, blockedBy: ['T1'] },
      { type: 'task', title: 'Configure latency and error-rate alerts', priority: 'high', role: 'SRE', storyPoints: 3, hoursLow: 6, hoursHigh: 10, blockedBy: ['T2'] },
    ],
    security: [
      { type: 'task', title: 'Configure workload identities and RBAC', priority: 'highest', role: 'DevOps Engineer', storyPoints: 5, hoursLow: 12, hoursHigh: 20 },
      { type: 'task', title: 'Store application secrets in a managed vault', priority: 'high', role: 'DevOps Engineer', storyPoints: 3, hoursLow: 6, hoursHigh: 10 },
      { type: 'task', title: 'Run threat modelling and dependency scanning', priority: 'high', role: 'Tech Lead', storyPoints: 3, hoursLow: 8, hoursHigh: 14 },
    ],
    quality: [
      { type: 'task', title: 'Run load tests at the peak design volume', priority: 'high', role: 'QA Engineer', storyPoints: 5, hoursLow: 14, hoursHigh: 24 },
      { type: 'task', title: 'Run failure-injection tests for dependencies', priority: 'high', role: 'SRE', storyPoints: 5, hoursLow: 12, hoursHigh: 20 },
      { type: 'task', title: 'Automate the end-to-end regression suite', priority: 'medium', role: 'QA Engineer', storyPoints: 5, hoursLow: 16, hoursHigh: 26 },
    ],
    release: [
      { type: 'task', title: 'Write incident runbooks and escalation policy', priority: 'high', role: 'SRE', storyPoints: 3, hoursLow: 8, hoursHigh: 14 },
      { type: 'task', title: 'Run the operational readiness review', priority: 'high', role: 'Tech Lead', storyPoints: 2, hoursLow: 4, hoursHigh: 8, blockedBy: ['T1'] },
      { type: 'task', title: 'Execute production release and smoke tests', priority: 'highest', role: 'DevOps Engineer', storyPoints: 3, hoursLow: 8, hoursHigh: 12, blockedBy: ['T2'] },
    ],
  };
  const compIds = cites.filter((x) => c.comps.some((k) => k.id === x));
  const recovery = reqIds.filter((id) => needsOf(asReq({ id, st: st(id) })).verification === 'recovery');
  const citesOf = (i: number, title: string) => (i === 0 ? reqIds : /backup and restore/.test(title) ? recovery : []);
  return {
    epic,
    items: (T[domain] ?? T['software-engineering']).map((t, i) => ({
      key: `T${i + 1}`,
      type: t.type,
      title: t.title,
      description: `${t.title} for this project, scoped to the cited components. Includes automated checks and review; excludes work owned by other epics.`,
      expectedOutcome: `${t.title.replace(/^(\w+)/, (w) => w)} is complete and verified in staging.`,
      acceptanceCriteria: ['The change is deployed to staging through the pipeline', 'Automated checks pass and evidence is linked', ...citesOf(i, t.title).map((id) => `Staging demonstrates that ${phrase(st(id), 16)}`)],
      implementationNotes: null,
      priority: t.priority,
      role: t.role,
      storyPoints: t.storyPoints,
      hoursLow: t.hoursLow,
      hoursHigh: t.hoursHigh,
      confidence: 'medium',
      estimateRationale: 'Mock estimate for offline verification.',
      labels: [domain],
      requirementIds: citesOf(i, t.title),
      decisionIds: [],
      componentIds: compIds,
      basis: i === 0 && reqIds.length ? 'requirement' : compIds.length ? 'architecture' : 'engineering-practice',
      externalWaitDays: t.wait?.[0] ?? null,
      externalWaitReason: t.wait?.[1] ?? null,
      blockedBy: t.blockedBy ?? [],
      subtasks: (t.subtasks ?? []).map(([s, lo, hi]) => ({ title: s, description: `${s} as part of ${t.title.toLowerCase()}.`, role: null, hoursLow: lo, hoursHigh: hi })),
    })),
  };
}

export function mockDeps(text: string) {
  const lines = [...text.matchAll(/^((?:STORY|TASK)-\d{3,}) \[(EPIC-\d{3,})\] (.+)$/gm)].map((m) => ({ ref: m[1], epic: m[2], title: m[3] }));
  const find = (re: RegExp) => lines.find((l) => re.test(l.title));
  const out: { from: string; to: string; type: 'blocks' | 'relates-to'; reason: string }[] = [];
  const env = find(/^Provision .* environments/);
  const tf = find(/Terraform module/);
  const ci = find(/Build CI pipeline/);
  const load = find(/Run load tests/);
  const alerts = find(/latency and error-rate alerts/);
  const orr = find(/operational readiness review/);
  const rel = find(/production release/);
  const svcFirst = lines.filter((l) => /^Deliver the .* flow/.test(l.title));
  if (tf && env) out.push({ from: tf.ref, to: env.ref, type: 'blocks', reason: 'Environments are provisioned from the module library.' });
  for (const s of svcFirst) {
    if (env) out.push({ from: env.ref, to: s.ref, type: 'blocks', reason: 'Services deploy into the environments.' });
    if (load) out.push({ from: s.ref, to: load.ref, type: 'blocks', reason: 'Load tests need the flow implemented.' });
  }
  if (ci && rel) out.push({ from: ci.ref, to: rel.ref, type: 'blocks', reason: 'Releases go through the pipeline.' });
  if (alerts && orr) out.push({ from: alerts.ref, to: orr.ref, type: 'blocks', reason: 'Readiness requires alerting.' });
  if (load && rel) out.push({ from: load.ref, to: rel.ref, type: 'blocks', reason: 'Release requires passing load tests.' });
  return { dependencies: out };
}

const NUM: Record<string, number> = { one: 1, two: 2, three: 3, four: 4, five: 5, six: 6, seven: 7, eight: 8, nine: 9, ten: 10, twelve: 12 };
const REF = '((?:EPIC|STORY|TASK|BUG|SUB)-\\d{3,})';

function spec(type: ItemSpec['type'], title: string, extra: Partial<ItemSpec> = {}): ItemSpec {
  return { type, title, description: `${title} for this project; scope limited to the request and verified in staging.`, expectedOutcome: `${title} is complete and verified.`, acceptanceCriteria: ['Behaviour verified in staging', 'Evidence linked from the work item'], implementationNotes: null, priority: 'medium', role: type === 'subtask' ? 'Backend Engineer' : 'Backend Engineer', domain: null, storyPoints: type === 'subtask' || type === 'epic' ? null : 3, hoursLow: 8, hoursHigh: 14, confidence: 'medium', estimateRationale: 'Mock estimate for offline verification.', labels: [], requirementIds: [], decisionIds: [], componentIds: [], basis: 'engineering-practice', subtasks: [], ...extra };
}

const blank = (op: PlanOp['op'], extra: Partial<PlanOp>): PlanOp => ({ op, ref: null, refs: null, parentRef: null, beforeRef: null, item: null, fields: null, parts: null, from: null, to: null, dependencyType: null, assumptions: null, reason: 'Requested by the user.', ...extra });
const fieldsNull = { title: null, description: null, expectedOutcome: null, acceptanceCriteria: null, implementationNotes: null, priority: null, role: null, storyPoints: null, hoursLow: null, hoursHigh: null, confidence: null, estimateRationale: null, labels: null, requirementIds: null, decisionIds: null, componentIds: null };

export function mockOps(req: ChatRequest): PlanOpsOut {
  const t = userText(req);
  const ctx = allText(req);
  const titleOf = (ref: string) => new RegExp(`^${ref} — (.+?) \\(`, 'm').exec(ctx)?.[1] ?? ref;
  const apply = (operations: PlanOp[], message: string): PlanOpsOut => ({ understood: t, action: 'apply', message: `${message} (offline mock)`, operations });
  let m: RegExpExecArray | null;
  if ((m = new RegExp(`merge @?${REF} and @?${REF}`, 'i').exec(t))) return apply([blank('merge_items', { ref: m[1].toUpperCase(), refs: [m[2].toUpperCase()] })], `Merged ${m[2]} into ${m[1]}.`);
  if ((m = new RegExp(`split @?${REF}`, 'i').exec(t))) {
    const ref = m[1].toUpperCase();
    const base = titleOf(ref);
    const type = ref.startsWith('STORY') ? 'story' : ref.startsWith('SUB') ? 'subtask' : 'task';
    return apply([blank('split_item', { ref, parts: [spec(type, `${base} — core path`), spec(type, `${base} — edge cases and failure handling`)] })], `Split ${ref} into two independently deliverable items.`);
  }
  if ((m = new RegExp(`move @?${REF} (?:in)?to @?${REF}`, 'i').exec(t))) return apply([blank('move_item', { ref: m[1].toUpperCase(), parentRef: m[2].toUpperCase() })], `Moved ${m[1]} to ${m[2]}.`);
  if ((m = new RegExp(`(?:remove|delete|drop) @?${REF}`, 'i').exec(t))) return apply([blank('remove_item', { ref: m[1].toUpperCase() })], `Removed ${m[1]}.`);
  if ((m = /assuming (\w+) (?:experienced )?engineers/i.exec(t))) return apply([blank('set_assumptions', { assumptions: { teamSize: NUM[m[1].toLowerCase()] ?? Number(m[1]), team: null, sprintWeeks: null, hoursPerDay: null, utilization: null, startDate: null, velocity: null } })], 'Updated the team size; the schedule is recalculated.');
  if ((m = new RegExp(`${REF}.*?\\b(\\d+) (?:story )?points`, 'i').exec(t))) return apply([blank('update_item', { ref: m[1].toUpperCase(), fields: { ...fieldsNull, storyPoints: Number(m[2]) } })], `Re-estimated ${m[1]}.`);
  if ((m = new RegExp(`rename @?${REF} to ["“]?(.+?)["”]?\\.?$`, 'i').exec(t))) return apply([blank('update_item', { ref: m[1].toUpperCase(), fields: { ...fieldsNull, title: m[2] } })], `Renamed ${m[1]}.`);
  if ((m = new RegExp(`@?${REF} (?:depends? on|is blocked by|blocked by) @?${REF}`, 'i').exec(t))) return apply([blank('add_dependency', { from: m[1].toUpperCase(), to: m[2].toUpperCase(), dependencyType: 'depends-on' })], `${m[1]} now depends on ${m[2]}.`);
  if ((m = /add an? (task|story) (?:for|to) (.+?)(?: (?:to|in|under) @?((?:EPIC)-\d{3,}))?\.?$/i.exec(t))) {
    const epics = [...ctx.matchAll(/^(EPIC-\d{3,}) (.+?) \[/gm)].map((x) => ({ ref: x[1], title: x[2] }));
    const topic = m[2];
    const parent = m[3]?.toUpperCase() ?? epics.find((e) => topic.toLowerCase().split(/\W+/).some((w) => w.length > 4 && e.title.toLowerCase().includes(w)))?.ref ?? epics[0]?.ref ?? null;
    const title = topic.charAt(0).toUpperCase() + topic.slice(1);
    return apply([blank('add_item', { parentRef: parent, item: spec(m[1].toLowerCase() as 'task', /^(run|test|validate|implement|configure|document|provision)/i.test(title) ? title : `Validate ${topic}`, { subtasks: [{ title: 'Prepare the test procedure', description: 'Write the step-by-step procedure and success criteria.', role: null, hoursLow: 2, hoursHigh: 4 }, { title: 'Execute and record the results', description: 'Run the procedure in staging and link the evidence.', role: null, hoursLow: 4, hoursHigh: 6 }] }) })], `Added a ${m[1].toLowerCase()} under ${parent}.`);
  }
  return { understood: t, action: 'none', message: 'The offline mock planner did not recognise this change. (Mock responses only cover a few command shapes; live inference handles free-form requests.)', operations: [] };
}

export function mockRead(req: ChatRequest): string {
  const ctx = allText(req);
  const refs = /REFERENCED WORK ITEMS:\n([\s\S]*?)(?:\n\n[A-Z ]+:|\n*$)/.exec(ctx)?.[1] ?? '';
  const heads = refs.split('\n').filter((l) => / — /.test(l) && /^[A-Z]+-\d{3,}/.test(l));
  const totals = /^TOTALS: (.+)$/m.exec(ctx)?.[1] ?? '';
  const delivery = /^DELIVERY: (.+)$/m.exec(ctx)?.[1] ?? '';
  return `${MOCK_NOTE}\n\n${heads.length ? `Referenced: ${heads.map((h) => `**${h.split(' — ')[0]}** ${h.split(' — ')[1]?.replace(/ \(.*$/, '')}`).join('; ')}.\n\n` : ''}Plan totals: ${totals}\n\nDelivery: ${delivery}`;
}

export const planHandler: Handler = (req) => {
  const p = req.purpose;
  const text = allText(req);
  if (p === 'plan-epics') return JSON.stringify(mockOutline(text));
  if (p === 'plan-epics:extend') return JSON.stringify(mockExtend(text));
  if (p === 'plan-charter') return JSON.stringify(mockCharter(text));
  if (p.startsWith('plan-coverage:')) return JSON.stringify(mockReview(text));
  if (p.startsWith('plan-repair:')) return JSON.stringify(mockRepair(text));
  if (p.startsWith('plan-items:')) return JSON.stringify(mockItems(text));
  if (p === 'plan-dependencies') return JSON.stringify(mockDeps(text));
  if (p === 'plan-ops') return JSON.stringify(mockOps(req));
  if (p.startsWith('plan-read')) return { content: mockRead(req) };
  return null;
};

/** Scripted LLM that answers planning requests offline and falls back to the Phase 1 design fixtures. */
export class PlanMockLlm extends ScriptedLlm {
  readonly provider: string = 'Offline mock (no inference)';
  readonly model: string = 'mock-planner';
  constructor() {
    super((req, n) => planHandler(req, n) ?? defaultHandler(req, n));
  }
}

// ───────────────────────── Synthetic approved designs (isolated fixtures) ─────────────────────────

function design(product: string, type: string, provider: string, cloudKey: 'aws' | 'azure' | 'gcp', comps: [string, string, string, string][], reqs: [string, string][], constraints: [string, string][], decisions: [string, string, string][]): DesignState {
  return {
    analysis: { productName: product, productType: type, summary: `${product}: ${type}.`, businessContext: '', objectives: [{ id: 'OBJ-001', text: `Launch ${product}`, paragraphIds: [] }], personas: [], inScope: [], nonGoals: [], issues: [], rejectedUncited: 0 },
    requirements: reqs.map(([id, statement]) => ({ id, kind: id.startsWith('FR') ? 'functional' : id.startsWith('SEC') ? 'security' : 'nfr', statement, priority: 'must', paragraphIds: [], provenance: 'prd', tags: [], addedInVersion: 1 })),
    assumptions: [],
    capacityModel: [],
    capacity: [],
    constraints: constraints.map(([category, value], i) => ({ id: `PREF-00${i + 1}`, category: category as 'ci', value, source: 'prd', paragraphIds: [], sinceVersion: 1 })),
    architecture: {
      systemName: product, style: 'modular services', styleRationale: '', platform: { provider, cloudKey, regions: ['primary'], regionStrategy: 'single region, zone-redundant' },
      components: comps.map(([id, name, kind, technology]) => ({ id, name, kind: kind as 'service', technology, hosting: provider, language: null, responsibilities: [], interfaces: [], inputs: [], outputs: [], dataOwned: [], dependsOn: [], scaling: '', failureBehavior: '', operations: '', requirementIds: [] })),
      relationships: [], entities: [], workflows: [], deployment: { environments: ['dev', 'staging', 'prod'], notes: [] },
    },
    decisions: decisions.map(([id, title, chosen]) => ({ id, category: 'other', title, problem: '', requirementIds: [], componentIds: [], chosen, alternatives: [], rationale: '', tradeoffs: [], risks: [], revisitWhen: [], updatedInVersion: 1 })),
    sections: [],
    diagrams: [],
    validation: { ok: true, warnings: [] },
  };
}

export function messagingDesign(): DesignState {
  return design('Relay', 'Real-time messaging platform', 'Google Cloud', 'gcp',
    [['CMP-gw', 'Realtime gateway', 'gateway', 'Cloud Run WebSocket gateway'], ['CMP-msg', 'Message service', 'service', 'Go on Cloud Run'], ['CMP-presence', 'Presence service', 'service', 'Go on Cloud Run'], ['CMP-fanout', 'Fan-out worker', 'worker', 'Pub/Sub consumer'], ['CMP-db', 'Message store', 'datastore', 'Cloud Spanner'], ['CMP-cache', 'Presence cache', 'cache', 'Memorystore Redis']],
    [['FR-001', 'Deliver messages in real time to online members'], ['FR-002', 'Show member presence within seconds'], ['FR-003', 'Replay message history on reconnect'], ['NFR-001', 'p99 delivery latency under 300 ms'], ['NFR-002', '99.95% availability'], ['SEC-001', 'Encrypt messages in transit and at rest']],
    [['ci', 'GitHub Actions'], ['iac', 'Terraform'], ['observability', 'Grafana and Prometheus'], ['incident', 'PagerDuty']],
    [['ADR-001', 'Cloud platform', 'Google Cloud'], ['ADR-002', 'Message store', 'Cloud Spanner'], ['ADR-003', 'Fan-out', 'Pub/Sub']]);
}

export function internalDesign(): DesignState {
  return design('Leave Tracker', 'Small internal HR business application', 'Microsoft Azure', 'azure',
    [['CMP-web', 'Web portal', 'client', 'React SPA'], ['CMP-api', 'Leave API', 'service', 'ASP.NET Core on App Service'], ['CMP-db', 'Leave database', 'datastore', 'Azure SQL Database']],
    [['FR-001', 'Employees request leave'], ['FR-002', 'Managers approve or reject requests'], ['NFR-001', 'Available during business hours'], ['SEC-001', 'Single sign-on with Entra ID']],
    [['ci', 'Jenkins'], ['scm', 'Bitbucket'], ['itsm', 'ServiceNow']],
    [['ADR-001', 'Hosting', 'Azure App Service'], ['ADR-002', 'Database', 'Azure SQL Database']]);
}
