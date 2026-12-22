import type { ArchitectureModel, Component, Discipline, Requirement, WorkItem } from './types';
import { techName } from './catalog';
import { adrId } from './architect';
import { DISCIPLINE_LABEL, DISCIPLINE_ROLE } from './obligations';
import { fmtNum, hash, uniq } from './util';

/**
 * Production Engineering Planner (deterministic decomposition).
 *
 * Generates Epics, Stories, Tasks and Sub-tasks from the APPROVED design snapshot using
 * engineering templates parameterised by the model. This module intentionally does not read
 * the obligation inventory: coverage is audited independently in coverage.ts.
 */

const FIB = [1, 2, 3, 5, 8, 13] as const;
type Points = (typeof FIB)[number];
const HOURS: Record<Points, [number, number]> = { 1: [2, 4], 2: [4, 8], 3: [8, 14], 5: [14, 24], 8: [24, 40], 13: [40, 64] };

export function estimate(base: Points, f: { uncertainty?: boolean; external?: boolean; compliance?: boolean; scale?: boolean }): { points: Points; hours: { low: number; high: number }; rationale: string } {
  let i = FIB.indexOf(base);
  const why: string[] = [`base complexity ${base}`];
  if (f.uncertainty) { i++; why.push('+1 step: depends on low-confidence workload assumptions'); }
  if (f.external) { i++; why.push('+1 step: external dependency/approval'); }
  if (f.compliance) { i++; why.push('+1 step: compliance evidence required'); }
  if (f.scale) { i++; why.push('+1 step: must be validated at high-scale scenario'); }
  i = Math.min(i, FIB.length - 1);
  const points = FIB[i];
  const [low, high] = HOURS[points];
  return { points, hours: { low, high }, rationale: `${why.join('; ')}. Assumes experienced engineers with AI-assisted tooling and normal review/test overhead; points are relative, hours are a planning range, not a commitment.` };
}

export interface PlanContext {
  runId: string;
  version: number;
  model: ArchitectureModel;
  requirements: Requirement[];
}

const CLOUD: Record<string, string> = { azure: 'Azure', aws: 'AWS', gcp: 'Google Cloud' };

export function generateWorkItems(ctx: PlanContext): WorkItem[] {
  const { model: m, version } = ctx;
  const reqs = ctx.requirements.filter((r) => !r.tags.includes('exclusion'));
  const items: WorkItem[] = [];
  const R = (...tags: string[]) => reqs.filter((r) => tags.some((t) => r.tags.includes(t))).map((r) => r.id);
  const has = (t: string) => reqs.some((r) => r.tags.includes(t));
  const lowConfidence = m.assumptions.some((a) => a.confidence === 'low' && ['dau', 'msgsPerUserPerDay', 'concurrencyRatio', 'readWriteRatio'].includes(a.key));
  const T = (slot: keyof ArchitectureModel['stack']) => techName(m.stack[slot]);
  const env = m.cloud === 'aws' ? 'accounts' : m.cloud === 'azure' ? 'subscriptions' : 'projects';
  const budget = Number(m.assumptions.find((a) => a.key === 'monthlyBudgetUsd')?.value || 0);
  const scenario = m.domain === 'chat' ? 'event-night' : m.domain === 'commerce' ? 'flash-sale' : 'peak';
  const peak = m.domain === 'chat' ? `${fmtNum(m.capacity.figures.find((f) => f.key === 'designPeakWrites')?.value ?? 0)} msg/s and ${fmtNum(m.capacity.figures.find((f) => f.key === 'peakConnections')?.value ?? 0)} connections` : m.domain === 'commerce' ? `${fmtNum((m.capacity.figures.find((f) => f.key === 'peakOrdersPerSec')?.value ?? 0) * 60)} orders/min` : `${fmtNum(m.capacity.figures.find((f) => f.key === 'peakRps')?.value ?? 0)} req/s`;

  const sid = (...parts: string[]) => `WI-${hash(parts.join('|'))}`;
  const initiativeId = sid('initiative', ctx.runId);
  items.push({
    id: initiativeId, type: 'Initiative', title: `${m.systemName}: build and launch`, parentId: null, discipline: 'readiness',
    businessContext: reqs.filter((r) => r.kind === 'objective').map((r) => r.statement).join(' ') || `Deliver ${m.systemName}.`,
    objective: `Deliver the approved system design v${version} to production with verified operational readiness.`,
    scope: [`Architecture: ${m.style} on ${T('compute')} (${CLOUD[m.cloud]}, ${m.regions.join(' + ')})`, `Data: ${T('primaryDb')}`, ...(m.stack.messaging ? [`Messaging: ${T('messaging')}`] : [])],
    acceptanceCriteria: [`All Epics complete and production readiness review passed`, `SLOs (availability ${m.slo.availability}%, latency ${m.slo.latencyP99Ms} ms) met for 30 days after launch`],
    definitionOfDone: ['All child work items done', 'Approved design and PRD attached'],
    dependsOn: [], requirementIds: reqs.filter((r) => r.kind === 'objective').map((r) => r.id), decisionIds: m.decisions.map((d) => d.id), componentIds: [], obligationHints: [],
    priority: 'High', role: 'Engineering Manager', testing: [], operations: [], sourceVersion: version, origin: 'generated',
  });

  const epicIds: Partial<Record<Discipline, string>> = {};
  const epic = (d: Discipline, title: string, objective: string, extra: Partial<WorkItem> = {}): string => {
    const id = sid('epic', d, title);
    items.push({
      id, type: 'Epic', title, parentId: initiativeId, discipline: d, businessContext: extra.businessContext ?? `${DISCIPLINE_LABEL[d]} for ${m.systemName}.`, objective,
      scope: extra.scope ?? [], acceptanceCriteria: extra.acceptanceCriteria ?? ['All child items meet their acceptance criteria'], definitionOfDone: ['Child items done', 'Documentation updated'],
      dependsOn: [], requirementIds: extra.requirementIds ?? [], decisionIds: extra.decisionIds ?? [], componentIds: extra.componentIds ?? [], obligationHints: [],
      priority: extra.priority ?? 'High', role: DISCIPLINE_ROLE[d], testing: [], operations: [], sourceVersion: version, origin: 'generated',
    });
    return id;
  };

  const task = (d: Discipline, parentId: string, key: string, title: string, spec: {
    type?: WorkItem['type']; context?: string; objective: string; scope: string[]; ac: string[]; dod?: string[]; deps?: string[]; req?: string[]; dec?: string[]; comp?: string[];
    priority?: WorkItem['priority']; base?: Points; est?: Parameters<typeof estimate>[1]; testing?: string[]; ops?: string[]; role?: string; subtasks?: { title: string; ac: string[]; hours: [number, number] }[];
  }): string => {
    const id = sid('item', d, key);
    const type = spec.type ?? 'Task';
    const e = estimate(spec.base ?? 3, spec.est ?? {});
    items.push({
      id, type, title, parentId, discipline: d,
      businessContext: spec.context ?? `Required by the approved design v${version} (${DISCIPLINE_LABEL[d]}).`,
      objective: spec.objective, scope: spec.scope, acceptanceCriteria: spec.ac,
      definitionOfDone: spec.dod ?? ['Code/config reviewed and merged', 'Automated checks green', 'Evidence linked in the work item'],
      dependsOn: (spec.deps ?? []).filter(Boolean), requirementIds: uniq(spec.req ?? []), decisionIds: uniq(spec.dec ?? []), componentIds: uniq(spec.comp ?? []), obligationHints: [key],
      priority: spec.priority ?? 'Medium', role: spec.role ?? DISCIPLINE_ROLE[d], points: e.points, hours: e.hours, estimateRationale: e.rationale,
      testing: spec.testing ?? [], operations: spec.ops ?? [], sourceVersion: version, origin: 'generated',
    });
    for (const [i, st] of (spec.subtasks ?? []).entries()) {
      items.push({
        id: sid('sub', id, String(i)), type: 'Sub-task', title: st.title, parentId: id, discipline: d, businessContext: '', objective: st.title, scope: [], acceptanceCriteria: st.ac,
        definitionOfDone: ['Reviewed and merged'], dependsOn: [], requirementIds: [], decisionIds: [], componentIds: uniq(spec.comp ?? []), obligationHints: [],
        priority: spec.priority ?? 'Medium', role: spec.role ?? DISCIPLINE_ROLE[d], hours: { low: st.hours[0], high: st.hours[1] }, estimateRationale: 'Sub-task hours roll up into the parent estimate; not counted separately in points.',
        testing: [], operations: [], sourceVersion: version, origin: 'generated',
      });
    }
    return id;
  };

  // ── A. Infrastructure ──
  const inf = (epicIds.infrastructure = epic('infrastructure', `Cloud infrastructure on ${CLOUD[m.cloud]}`, `Provision all environments for ${m.systemName} with ${T('iac')}, sized for ${peak}.`, { decisionIds: [adrId('cloud'), adrId('compute'), adrId('primaryDb'), adrId('regionMode')] }));
  const tLanding = task('infrastructure', inf, 'landing-zone', `Set up ${CLOUD[m.cloud]} landing zone: dev, staging and production ${env}`, { objective: `Isolated ${env} per environment with consistent organisation, tagging and budget guardrails.`, scope: [`Create dev, staging and production ${env}`, 'Resource naming convention and mandatory tags (service, env, owner, cost-centre) enforced by policy', budget ? `Budget alerts at 80% and 100% of ${'$' + fmtNum(budget)}/month` : 'Budget alerts per environment'], ac: [`Three isolated ${env} (dev, staging, production) exist and are managed only through ${T('iac')}`, 'Untagged resources are denied by policy (verified with a negative test)', `Budget alerts fire at 80% and 100% of the monthly budget to the engineering manager`], dec: [adrId('cloud')], req: R('budget'), priority: 'Highest', base: 3, subtasks: [{ title: `Create ${env} and baseline policies`, ac: ['Accounts exist with baseline guardrails'], hours: [4, 8] }, { title: 'Tagging policy and budget alerts', ac: ['Policy denies untagged resources; budget alerts configured'], hours: [3, 6] }] });
  const tIam = task('infrastructure', inf, 'iam', 'Configure IAM roles and workload identities (least privilege)', { objective: 'Every workload and pipeline authenticates with short-lived identities scoped to least privilege.', scope: ['Workload/managed identities for API, workers and pipeline', 'Role definitions per component', 'Break-glass access procedure'], ac: ['Every workload uses a managed or workload identity; no static access keys exist in code or pipeline variables', 'IAM role assignments follow least privilege and are reviewed by Security', 'Break-glass access is logged and alerts on use'], deps: [tLanding], req: R('rbac', 'encryption'), priority: 'Highest', base: 5 });
  const tNet = task('infrastructure', inf, 'network', 'Build private network topology with private endpoints for data services', { objective: 'Keep all data services off the public internet.', scope: ['Network per environment and region', 'Private endpoints for database, cache, messaging, secrets', 'Egress through NAT/firewall with allow-list'], ac: ['Database, cache, messaging and secrets are reachable only via private endpoints; public network access is disabled (verified by an external scan)', 'Egress allow-list documented and enforced'], deps: [tLanding], req: R('encryption', 'data-residency'), priority: 'Highest', base: 5 });
  task('infrastructure', inf, 'dns-tls', 'Configure DNS zones and automated TLS certificates', { objective: 'Reliable name resolution and certificates that never expire unnoticed.', scope: ['Public and private DNS zones', 'Automated certificate issuance and renewal'], ac: ['DNS zones delegated and managed in code', 'Certificates renew automatically 30 days before expiry and an alert fires if renewal fails'], deps: [tLanding], req: R('encryption'), base: 2 });
  const tIac = task('infrastructure', inf, 'iac', `Create ${T('iac')} module library and remote state`, { objective: 'All infrastructure reproducible from code.', scope: ['Modules: network, compute, database, messaging, cache, observability', 'Remote state per environment with state locking and encryption', 'Per-environment variable files; no secrets in code'], ac: [`All resources are defined in ${T('iac')} modules and a nightly drift check reports no drift`, 'Remote state uses locking and encryption at rest; only the CI identity can write state', 'Environment-specific variables are stored per environment and contain no secrets'], dec: [adrId('iac')], priority: 'Highest', base: 8, subtasks: [{ title: 'Remote state backend with locking', ac: ['State locked during apply'], hours: [3, 6] }, { title: 'Core modules (network, compute, database)', ac: ['Modules versioned'], hours: [16, 28] }, { title: 'Drift detection job', ac: ['Nightly drift report'], hours: [3, 6] }] });
  const tCompute = task('infrastructure', inf, 'compute', `Provision ${T('compute')} with autoscaling for ${peak}`, { objective: 'Runtime for the API, workers and real-time processes.', scope: [`${T('compute')} environments per region`, 'Autoscaling rules (CPU, concurrency, queue depth)', 'Revision-based zero-downtime rollout'], ac: [`${T('compute')} autoscaling min/max are set from the capacity model and sustain ${peak} in a load test`, 'Deployments roll out with zero failed requests (verified during a release)'], deps: [tIac, tNet], dec: [adrId('compute')], comp: ['CMP-api'], req: R('spike', 'zero-downtime'), priority: 'High', base: 5, est: { uncertainty: lowConfidence } });
  const tDb = task('infrastructure', inf, 'database', `Provision ${T('primaryDb')} with high availability and continuous backup`, { objective: 'Durable, highly available system of record.', scope: ['Zone-redundant high availability', 'Continuous backup with point-in-time restore', 'Parameter tuning and connection limits'], ac: [`${T('primaryDb')} runs zone-redundant high availability; a forced failover completes without data loss`, 'Continuous backup with point-in-time restore is enabled and retention matches policy'], deps: [tIac, tNet], dec: [adrId('primaryDb')], comp: ['CMP-primaryDb'], req: R('durability', 'history'), priority: 'Highest', base: 5, est: { scale: m.domain === 'chat' } });
  let tMsg: string | undefined;
  if (m.stack.messaging) tMsg = task('infrastructure', inf, 'messaging', `Provision ${T('messaging')} topology with dead-letter handling`, { objective: 'Reliable asynchronous delivery for side effects and integrations.', scope: ['Namespaces/topics/queues per consumer', 'Dead-letter configuration and max delivery attempts', `Retention ${m.capabilities.includes('message-replay') ? 'aligned with message retention for replay' : 'for operational recovery'}`], ac: [`${T('messaging')}: each consumer has its own queue/subscription with a dead-letter queue after 5 failed deliveries`, `Message retention is configured (${m.capabilities.includes('message-replay') ? 'replay window = retention policy' : '≥ 7 days'}) and verified`], deps: [tIac, tNet], dec: [adrId('messaging')], comp: ['CMP-messaging'], req: R('push', 'events', 'retry', 'replay'), priority: 'High', base: 3 });
  let tCache: string | undefined;
  if (m.stack.cache) tCache = task('infrastructure', inf, 'cache', `Provision ${T('cache')} with zone replica`, { objective: 'Low-latency ephemeral state.', scope: ['Replicated cache instance', 'Eviction policy and TTL conventions'], ac: [`${T('cache')} has a replica in a second zone; failover tested`, 'Eviction policy is volatile-lru and all keys carry a TTL'], deps: [tIac, tNet], dec: [adrId('cache')], comp: ['CMP-cache'], req: R('presence', 'rate-limit'), base: 2 });
  if (m.stack.realtime) task('infrastructure', inf, 'realtime', `Provision real-time tier (${T('realtime')}) for ${fmtNum(m.capacity.figures.find((f) => f.key === 'peakConnections')?.value ?? 0)} connections`, { objective: 'Hold long-lived WebSocket connections at peak.', scope: ['Gateway deployment with connection-count autoscaling', 'Connection draining on deploy', 'Backplane wiring'], ac: [`A WebSocket soak test sustains the peak connection count with autoscaling on connection count`, 'Connections are drained gracefully during deployments (clients reconnect without message loss)'], deps: [tCompute, ...(tCache ? [tCache] : [])], dec: [adrId('realtime')], comp: ['CMP-realtime'], req: R('realtime'), priority: 'Highest', base: 8, est: { uncertainty: lowConfidence } });
  if (m.stack.search && m.stack.search !== 'db-native-search') task('infrastructure', inf, 'search', `Provision ${T('search')} with replicas and index lifecycle`, { objective: 'Search capacity for history queries.', scope: ['Replicas for query availability', 'Index lifecycle (hot/cold)'], ac: [`${T('search')} runs with 2+ replicas`, 'Index lifecycle moves partitions older than 90 days to a cold tier'], deps: [tIac, tNet], dec: [adrId('search')], comp: ['CMP-search'], req: R('search'), base: 3 });
  if (m.stack.objectStore) task('infrastructure', inf, 'object-storage', `Provision ${T('objectStore')} buckets with lifecycle${m.capabilities.includes('tamper-evident-audit') ? ' and immutability' : ''}`, { objective: 'Durable object storage.', scope: ['Containers/buckets per data class', 'Lifecycle tiering', ...(m.capabilities.includes('tamper-evident-audit') ? ['Immutability (object lock / WORM) for audit archive'] : [])], ac: [`${T('objectStore')} lifecycle policies move objects to cooler tiers and delete at end of retention`, ...(m.capabilities.includes('tamper-evident-audit') ? ['Audit archive bucket has immutability (object lock) enabled; delete attempts fail'] : []), 'Public access is blocked at account level'], deps: [tIac], dec: [adrId('objectStore')], comp: ['CMP-objectStore'], req: R('media', 'audit'), base: 2, est: { compliance: m.capabilities.includes('tamper-evident-audit') } });
  task('infrastructure', inf, 'edge', `Configure ${T('cdn')} with WAF and edge rate limiting`, { objective: 'Protected public entry point.', scope: ['Managed WAF rule set', 'Per-client rate limits', 'Health-probe based origin failover'], ac: ['WAF OWASP managed rule set runs in prevention mode with documented exclusions', 'Edge rate limit per client IP returns 429 above threshold (verified by test)', ...(m.regionMode !== 'single' ? ['Origin failover to the secondary region works on probe failure'] : [])], deps: [tCompute], dec: [adrId('cdn')], comp: ['CMP-edge'], req: R('rate-limit'), base: 3 });
  if (m.regionMode !== 'single') task('infrastructure', inf, 'secondary-region', `Provision ${m.regions[1]} standby region with replicated data`, { objective: `Meet RTO ${m.slo.rtoMinutes} min / RPO ${m.slo.rpoMinutes} min for regional outages.`, scope: ['Standby compute at reduced scale', 'Cross-region database replication', 'Replicated secrets and configuration'], ac: [`${m.regions[1]} stack deployed from the same modules; replication from ${m.regions[0]} is healthy`, 'Standby can be scaled to full capacity within the RTO'], deps: [tDb, tCompute], dec: [adrId('regionMode')], req: R('multi-region'), priority: 'High', base: 8 });

  // ── B. Source control ──
  const scm = (epicIds['source-control'] = epic('source-control', `Source control & developer experience (${T('scm')})`, 'Repositories, policies and local tooling that let engineers ship safely.', { decisionIds: [adrId('scm')] }));
  const tRepo = task('source-control', scm, 'repos', `Initialise ${T('scm')} repositories and structure`, { objective: 'Consistent repository layout.', scope: ['Application mono-repo (modules + workers)', 'Infrastructure repository', 'Shared pipeline library'], ac: [`Repositories exist in ${T('scm')} with README, licence header policy and folder structure agreed by the team`], dec: [adrId('scm')], priority: 'Highest', base: 1 });
  task('source-control', scm, 'branching', 'Branch protection and pull request policy', { objective: 'Prevent unreviewed or failing changes reaching main.', scope: ['Trunk-based branching', 'Protection on main', 'Pull request template with Jira key'], ac: ['Branch protection on main blocks direct pushes and force-pushes', 'Pull requests need 2 approvals and green checks before merge'], deps: [tRepo], base: 1 });
  task('source-control', scm, 'codeowners', 'CODEOWNERS for modules and infrastructure', { objective: 'Right reviewers on every change.', scope: ['CODEOWNERS file per repo'], ac: ['CODEOWNERS assigns an owning team for every module and the infrastructure paths; ownership is enforced on merge'], deps: [tRepo], base: 1 });
  task('source-control', scm, 'dev-env', 'Developer environment: one-command local start', { objective: 'New engineers productive on day one.', scope: ['Docker Compose / devcontainer with local emulators', 'Seed data', 'Local setup guide'], ac: ['A new engineer starts the full stack locally with one command using containers', 'Local setup guide validated by a new engineer'], deps: [tRepo], base: 3 });
  task('source-control', scm, 'deps', 'Automated dependency updates and lockfiles', { objective: 'Keep dependencies current and reproducible.', scope: ['Lockfiles committed', 'Renovate/Dependabot configuration'], ac: ['Lockfiles are committed for every package manager', 'Automated update pull requests for dependencies are raised weekly and grouped by risk'], deps: [tRepo], base: 1 });
  task('source-control', scm, 'standards', 'Linters and formatters enforced in CI', { objective: 'Consistent code style.', scope: ['Lint and format configuration'], ac: ['Lint and format checks run on every pull request and block merge on failure'], deps: [tRepo], base: 1 });

  // ── C. CI/CD ──
  const ci = (epicIds.cicd = epic('cicd', `CI/CD & release engineering (${T('ci')})`, 'Automated, gated path from commit to production.', { decisionIds: [adrId('ci')], requirementIds: R('zero-downtime', 'change-management') }));
  const tPipe = task('cicd', ci, 'pipeline', `${T('ci')} pipelines as code for application and infrastructure`, { objective: 'Every change built and tested automatically.', scope: [`${m.stack.ci === 'jenkins' ? 'Jenkinsfile with shared library' : 'Workflow YAML files'} in each repository`, 'Build, unit tests and integration tests on every pull request', 'Infrastructure plan on PR, apply on merge'], ac: [`${T('ci')} pipeline definitions live in the repository as code (${m.stack.ci === 'jenkins' ? 'Jenkinsfile' : 'workflow file'})`, 'Every pull request runs the build, unit tests and integration tests and reports status', 'Infrastructure changes show a plan on the pull request'], deps: [tRepo], dec: [adrId('ci')], priority: 'Highest', base: 5, est: { external: m.stack.ci === 'jenkins' } });
  task('cicd', ci, 'scanning', 'Static analysis and vulnerability scanning gates', { objective: 'Catch defects and vulnerable dependencies before merge.', scope: ['SAST', 'Dependency (SCA) scan', 'Container image scan', 'Secrets scan'], ac: ['Static analysis (SAST) runs on every pull request', 'Dependency scan and container image scan block merges on high/critical vulnerabilities'], deps: [tPipe], base: 3 });
  task('cicd', ci, 'artifacts', 'Signed images, SBOM and artifact registry', { objective: 'Trustworthy, immutable artifacts.', scope: ['Container registry', 'Image signing', 'SBOM generation'], ac: ['Every image is signed and has an SBOM stored in the registry', 'Deployments reject unsigned images'], deps: [tPipe], base: 3 });
  task('cicd', ci, 'promotion', 'Environment promotion by digest (dev → staging → production)', { objective: 'Promote exactly what was tested.', scope: ['Promotion stages with approvals'], ac: ['The same image digest is promoted from dev to staging to production', 'Production promotion requires approval'], deps: [tPipe], base: 3 });
  task('cicd', ci, 'migrations', 'Database migration stage (expand/contract)', { objective: 'Schema changes without downtime.', scope: ['Migration tool integration', 'Expand/contract conventions'], ac: ['Migrations run automatically in the pipeline before traffic shifts', 'Expand/contract pattern documented and enforced in review'], deps: [tPipe, tDb], comp: ['CMP-primaryDb'], priority: 'High', base: 3 });
  task('cicd', ci, 'progressive', m.slo.availability >= 99.95 ? 'Canary releases with automated rollback' : 'Blue/green releases with automated rollback', { objective: 'Zero-downtime releases with fast recovery.', scope: [m.slo.availability >= 99.95 ? 'Canary 5% → 25% → 100%' : 'Blue/green swap', 'Smoke tests after each step', 'Automatic rollback on failed health/SLO check'], ac: [m.slo.availability >= 99.95 ? 'Canary steps pause on SLO burn and roll back automatically' : 'Blue/green switch-back completes in under 1 minute when health or SLO checks fail', 'Smoke tests run after each deployment and trigger rollback on failure'], deps: [tPipe, tCompute], req: R('zero-downtime'), priority: 'High', base: 5 });
  if (m.stack.itsm) task('cicd', ci, 'change', `${T('itsm')} change record integration`, { objective: 'Comply with change management.', scope: ['Create change request from pipeline', 'Attach evidence', 'Close on success'], ac: [`Production deployments create and reference a ${T('itsm')} change record automatically`, 'Deployment is blocked if the change request is not approved'], deps: [tPipe], req: R('change-management'), dec: [adrId('itsm')], priority: 'High', base: 3, est: { external: true } });
  task('cicd', ci, 'release-notes', 'Release notes from conventional commits', { objective: 'Communicate releases.', scope: ['Changelog generation'], ac: ['Release notes are generated for every production release and linked to Jira'], deps: [tPipe], priority: 'Low', base: 1 });

  // ── D. Application ──
  const owner = new Map<string, Component>();
  const services = m.components.filter((c) => c.kind === 'service' || c.kind === 'worker');
  for (const r of reqs.filter((x) => x.kind === 'functional' || x.kind === 'business-rule')) {
    const c = services.find((s) => s.requirementIds.includes(r.id));
    if (c) owner.set(r.id, c);
  }
  const appEpics: string[] = [];
  const authTaskEpic = epic('application', 'Platform foundations: API, authentication and authorization', 'Shared application foundations used by every module.', { requirementIds: R('sso', 'rbac'), decisionIds: [adrId('identity'), adrId('style')] });
  appEpics.push(authTaskEpic);
  const tAuth = task('application', authTaskEpic, 'authn-authz', `Authentication (${T('identity')}) and per-resource authorization middleware`, { objective: 'Every request authenticated and authorised.', scope: ['Token validation (issuer, audience, expiry)', 'Authorization checks per resource (membership/ownership/role)', 'Problem-details error responses'], ac: ['Requests without a valid OIDC token are rejected with 401', 'Authorization is enforced per resource; cross-tenant/member access attempts return 403 (covered by tests)'], deps: [tIam], req: R('sso', 'rbac'), dec: [adrId('identity')], comp: ['CMP-api'], priority: 'Highest', base: 5, est: { external: true } });
  for (const c of services) {
    const ep = epic('application', c.name.replace(/ module$/, ''), c.responsibility, { componentIds: [c.id], requirementIds: c.requirementIds, decisionIds: c.decisionIds });
    appEpics.push(ep);
    const infraDeps = c.dependsOn.map((d) => (d === 'CMP-primaryDb' ? tDb : d === 'CMP-messaging' ? tMsg : d === 'CMP-cache' ? tCache : undefined)).filter(Boolean) as string[];
    const endpoints = m.apis.filter((a) => a.componentId === c.id);
    const nm = c.name.replace(/ module$/, '');
    const tImpl = task('application', ep, `${c.id}-impl`, c.kind === 'worker' ? `${nm}: consumer implementation` : `${nm}: API endpoints with validation and error handling`, {
      objective: c.responsibility,
      scope: endpoints.length ? endpoints.map((a) => `${a.method} ${a.path} — ${a.summary}`) : [c.responsibility],
      ac: [
        `${nm} input is validated against the published schema; invalid requests return problem-details errors`,
        ...(endpoints.some((a) => a.idempotent && a.method === 'POST') ? [`Repeated ${nm.toLowerCase()} POST requests with the same idempotency key/message ID return the original result (idempotent)`] : []),
        ...(c.kind === 'worker' ? [`${nm} retries transient failures with exponential back-off and moves poison messages to the dead-letter queue after 5 attempts`] : []),
        `Errors are logged with correlation ID and mapped to documented error codes`,
      ],
      deps: [tAuth, ...infraDeps], req: c.requirementIds, dec: c.decisionIds, comp: [c.id], priority: 'High', base: c.kind === 'worker' ? 5 : 5, est: { scale: c.id === 'CMP-messages' || c.id === 'CMP-realtime' },
      testing: ['Unit tests for validation and domain rules', 'Integration tests against real dependencies in containers'],
      subtasks: [{ title: `${nm}: domain logic`, ac: ['Domain rules implemented'], hours: [8, 16] }, { title: `${nm}: unit and integration tests`, ac: ['Unit test and integration test suites green in CI'], hours: [6, 12] }],
    });
    task('application', ep, `${c.id}-tests`, `${nm}: automated test suite`, { objective: 'Regression safety for the component.', scope: ['Unit tests for domain rules', 'Integration tests with containers', 'Contract tests for its APIs/events'], ac: [`${nm} unit test coverage ≥ 80% of domain logic`, `${nm} integration test suite runs against containerised dependencies in CI`], deps: [tImpl], comp: [c.id], base: 3, role: 'QA Engineer' });
    for (const r of reqs.filter((x) => owner.get(x.id)?.id === c.id)) {
      const persona = m.domain === 'commerce' ? (/agent/i.test(r.statement) ? 'customer service agent' : /finance/i.test(r.statement) ? 'finance analyst' : 'customer') : m.domain === 'chat' ? (/coordinator/i.test(r.statement) ? 'group coordinator' : /moderat|trust/i.test(r.statement) ? 'moderator' : 'member') : 'user';
      const measures = r.measures.filter((x) => ['latency', 'duration', 'count', 'storage', 'retention'].includes(x.metric));
      task('application', ep, `story-${r.id}`, r.kind === 'business-rule' ? `Enforce rule: ${r.title}` : `As a ${persona}, ${r.title.charAt(0).toLowerCase() + r.title.slice(1)}`, {
        type: 'Story', context: `${r.id}: “${r.statement}”${r.sources[0] ? ` (PRD ${r.sources[0].sectionTitle} ¶${r.sources[0].paragraphId})` : ''}`,
        objective: `Deliver ${r.id} through ${c.name}.`,
        scope: [`Behaviour required by ${r.id}`, ...endpoints.slice(0, 2).map((a) => `Uses ${a.method} ${a.path}`)],
        ac: [
          `Given the preconditions of ${r.id}, when the ${persona} performs the action, then the system behaves as stated: “${r.statement.replace(/\.$/, '')}”`,
          ...measures.map((x) => `Measured limit honoured: ${x.raw} (automated test asserts the boundary)`),
          `Negative path covered: unauthorised or invalid requests are rejected without side effects`,
        ],
        deps: [tImpl], req: [r.id], dec: c.decisionIds, comp: [c.id], priority: r.priority === 'must' ? 'High' : 'Medium', base: r.kind === 'business-rule' ? 2 : 3,
        testing: ['Acceptance test automated in the e2e suite'],
        subtasks: [{ title: `Implement ${r.id}`, ac: [`${r.id} behaviour implemented`], hours: [4, 10] }, { title: `Automated acceptance test for ${r.id}`, ac: [`Test asserts ${r.id}`], hours: [2, 4] }],
      });
    }
  }
  const orphanReqs = reqs.filter((x) => (x.kind === 'functional' || x.kind === 'business-rule') && !owner.has(x.id));
  if (orphanReqs.length) {
    const ep = epic('application', 'Cross-cutting product behaviour', 'Functional requirements that span modules.', { requirementIds: orphanReqs.map((r) => r.id) });
    for (const r of orphanReqs) task('application', ep, `story-${r.id}`, r.title, { type: 'Story', context: `${r.id}: “${r.statement}”`, objective: `Deliver ${r.id}.`, scope: [r.statement], ac: [`${r.id} acceptance: ${r.statement.replace(/\.$/, '')} — verified by an automated test`], deps: [tAuth], req: [r.id], priority: 'Medium', base: 3 });
  }
  for (const ext of m.components.filter((x) => x.kind === 'external' && x.id.startsWith('CMP-ext-'))) {
    const consumer = m.components.find((c) => c.dependsOn.includes(ext.id));
    const parent = consumer ? items.find((i) => i.type === 'Epic' && i.componentIds.includes(consumer.id))?.id ?? authTaskEpic : authTaskEpic;
    task('application', parent, `${ext.id}-integration`, `Integrate ${ext.name} with timeouts, retries and circuit breaker`, { objective: `Reliable integration with ${ext.name}.`, scope: ['Typed client', 'Timeouts and bounded retries', 'Circuit breaker and fallback', 'Sandbox/contract tests'], ac: [`${ext.name} client enforces a timeout on every call and retries only idempotent operations with back-off`, 'Circuit breaker opens after repeated failures and the dependent feature degrades gracefully', 'Contract tests run against the provider sandbox'], deps: [tAuth], req: ext.requirementIds, comp: [ext.id, ...(consumer ? [consumer.id] : [])], priority: 'High', base: 5, est: { external: true } });
  }

  // ── E. Data ──
  const data = (epicIds.data = epic('data', `Data platform on ${T('primaryDb')}`, 'Schema, integrity, lifecycle and recoverability of all data.', { decisionIds: [adrId('primaryDb')], componentIds: ['CMP-primaryDb'] }));
  const tSchema = task('data', data, 'schema', `Schema and versioned migrations for ${m.entities.length} entities`, { objective: 'Implement the approved data model.', scope: m.entities.map((e) => `${e.name}${e.partitionKey ? ` (partition: ${e.partitionKey})` : ''}`), ac: ['The schema for every entity in the approved data model is created through versioned migrations', 'Migrations are reversible or have a documented roll-forward'], deps: [tDb], comp: ['CMP-primaryDb'], priority: 'Highest', base: 5 });
  task('data', data, 'indexes', 'Indexes for documented access patterns', { objective: 'Predictable query performance.', scope: m.entities.flatMap((e) => (e.indexes ?? []).map((i) => `${e.name}: ${i}`)).slice(0, 10), ac: ['Each documented access pattern has a supporting index verified with a query plan (EXPLAIN / query metrics)'], deps: [tSchema], base: 3 });
  if (m.entities.some((e) => e.partitionKey)) task('data', data, 'partitioning', 'Validate partition key strategy against hot partitions', { objective: 'Even distribution at peak.', scope: ['Synthetic load with skewed conversations/groups'], ac: ['Load test with skewed traffic shows no partition above 70% of its throughput limit (hot partition check)'], deps: [tSchema], dec: [adrId('primaryDb')], base: 3, est: { uncertainty: lowConfidence } });
  task('data', data, 'retention', `Retention and purge job (${m.assumptions.find((a) => a.key === 'retentionDays')?.value ?? '—'} days)`, { objective: 'Enforce retention policy.', scope: ['Purge job or TTL across database, object storage and search', 'Deletion audit records'], ac: ['Data older than the retention period is purged (TTL or scheduled job) across all stores', 'Each purge run writes a deletion audit record with counts'], deps: [tSchema], req: R('history', 'audit'), base: 3 });
  task('data', data, 'backup', `Backup policy and point-in-time restore (RPO ${m.slo.rpoMinutes} min)`, { objective: 'Recover from corruption or operator error.', scope: ['PITR configuration', 'Restore procedure'], ac: [`Point-in-time restore to a new instance succeeds with data loss within RPO ${m.slo.rpoMinutes} min`, 'Backup retention and restore procedure documented'], deps: [tDb], priority: 'High', base: 3 });
  if (m.regionMode !== 'single') task('data', data, 'replication', `Cross-region replication to ${m.regions[1]} with lag monitoring`, { objective: 'Keep standby within RPO.', scope: ['Replication configuration', 'Lag metric export'], ac: [`Replication to ${m.regions[1]} is active and replication lag is exported as a metric with an alert`], deps: [tDb], dec: [adrId('regionMode')], priority: 'High', base: 3 });
  task('data', data, 'consistency', m.domain === 'commerce' ? 'Consistency guarantees: no overselling, bounded refunds' : 'Consistency guarantees: ordering and de-duplication', { objective: 'Prove invariants under concurrency.', scope: ['Concurrency tests', 'Database constraints'], ac: [m.domain === 'commerce' ? 'A parallel checkout test for the last unit of stock never oversells (CHECK constraint + row locks)' : 'A concurrent-send test shows strictly increasing sequence numbers per conversation and no duplicate messages', 'Invariants are enforced by database constraints, not only application code'], deps: [tSchema], req: R('inventory', 'ordering', 'durability'), priority: 'Highest', base: 5 });
  if (has('reconciliation')) task('data', data, 'reconciliation', 'Daily payment reconciliation with exception report', { objective: 'Automate reconciliation.', scope: ['Fetch provider reports', 'Match captures to orders', 'Exception queue'], ac: ['Daily job reconciles captured payments to orders and reports each mismatch as an exception for finance'], deps: [tSchema], req: R('reconciliation'), priority: 'High', base: 5, est: { external: true } });
  if (has('gdpr')) task('data', data, 'erasure', 'GDPR erasure workflow across all stores', { objective: 'Honour erasure requests.', scope: ['Erasure request intake', 'Deletion across database, object storage, search and exports'], ac: ['An erasure request removes or anonymises personal data across all stores within 30 days and is logged'], deps: [tSchema], req: R('gdpr'), priority: 'High', base: 5, est: { compliance: true } });
  if (m.capabilities.includes('message-replay')) task('data', data, 'replay', 'Replayable conversation event log', { objective: 'Support replay from any retained offset.', scope: ['ConversationEvent append in send transaction', 'Replay API and consumer offsets'], ac: ['Clients and consumers can replay conversation events from any retained offset in order', 'Replay runs without re-triggering push notifications (side effects suppressed)'], deps: [tSchema, ...(tMsg ? [tMsg] : [])], req: R('replay'), dec: [adrId('messaging')], priority: 'High', base: 5 });

  // ── F. Observability ──
  const obs = (epicIds.observability = epic('observability', `Observability with ${T('observability')}`, 'See and alert on what matters.', { decisionIds: [adrId('observability'), adrId('tracing'), adrId('dashboards')] }));
  const tLog = task('observability', obs, 'logging', 'Structured logging with correlation IDs and PII redaction', { objective: 'Searchable, safe logs.', scope: ['JSON log schema', 'Correlation ID middleware', 'Redaction filters'], ac: ['All services emit structured JSON logs with trace_id and correlation ID', 'Log redaction removes PII and message bodies (verified by a test fixture)'], deps: [tCompute], base: 3 });
  const tOtel = task('observability', obs, 'otel', `${T('tracing')} distributed tracing`, { objective: 'End-to-end request visibility.', scope: ['SDK in API and workers', `Context propagation through ${m.stack.messaging ? T('messaging') + ' message headers' : 'async calls'}`, `Export to ${T('observability')}`], ac: ['OpenTelemetry tracing: a single trace shows the request from edge through API to database and asynchronous consumers', 'Trace context is propagated in message headers'], deps: [tCompute], dec: [adrId('tracing')], base: 3 });
  task('observability', obs, 'metrics', 'Golden-signal and business metrics', { objective: 'Quantify health and value.', scope: ['Latency, traffic, errors, saturation per service', `Business metrics: ${m.domain === 'chat' ? 'messages sent/delivered, delivery latency, push success' : m.domain === 'commerce' ? 'orders placed/paid/shipped, reservation expiries, payment failures' : 'key actions'}`], ac: ['Latency, error and saturation metrics exist for every service', 'Business metric series are emitted and visible'], deps: [tOtel], req: reqs.filter((r) => r.kind === 'objective').map((r) => r.id), base: 3 });
  task('observability', obs, 'dashboards', `Service and business dashboards in ${T('dashboards').replace(/ dashboards$/i, '')}`, { objective: 'One place to understand the service.', scope: ['Service overview', 'Per-component dashboards', 'Business dashboard'], ac: [`${T('dashboards').replace(/ dashboards$/i, '')} dashboards for service overview, each component and business metrics are provisioned as code`], deps: [tOtel], dec: [adrId('dashboards')], base: 3 });
  task('observability', obs, 'slo', `SLOs (${m.slo.availability}% / ${m.slo.latencyP99Ms} ms) with burn-rate alerts`, { objective: 'Alert on user impact, not noise.', scope: ['SLO definitions', 'Multi-window burn-rate alerts'], ac: [`Availability SLO ${m.slo.availability}% and latency SLO ${m.slo.latencyP99Ms} ms are defined in ${T('observability')}`, 'Multi-window burn-rate alerts page on-call'], deps: [tOtel], req: reqs.filter((r) => r.measures.some((x) => x.metric === 'availability' || x.metric === 'latency')).map((r) => r.id), priority: 'Highest', base: 3 });
  if (m.stack.messaging) task('observability', obs, 'queue-alerts', 'Message backlog and DLQ alerts', { objective: 'Detect stuck asynchronous work.', scope: ['Oldest-message age', 'DLQ depth'], ac: ['Alerts fire when backlog age exceeds 60 s or dead-letter queue depth is above zero for 5 minutes'], deps: tMsg ? [tMsg, tOtel] : [tOtel], comp: ['CMP-messaging'], priority: 'High', base: 2 });
  if (m.regionMode !== 'single') task('observability', obs, 'replication-alert', 'Replication lag alerting', { objective: 'Protect the RPO.', scope: ['Lag thresholds'], ac: [`Replication lag alert fires at 50% of RPO (${Math.round(m.slo.rpoMinutes * 30)} s)`], deps: [tOtel], base: 1 });
  task('observability', obs, 'synthetics', 'Synthetic probes for critical journeys', { objective: 'Detect outages before users.', scope: ['Probes from multiple locations'], ac: ['Synthetic checks exercise the critical journey every minute from 3 locations and alert on failure'], deps: [tCompute], base: 2 });
  void tLog;

  // ── G. Incident ──
  const inc = (epicIds.incident = epic('incident', `Incident & operations management${m.stack.incident ? ` (${T('incident')})` : ''}`, 'Respond to incidents quickly and learn from them.', { requirementIds: R('on-call'), decisionIds: [adrId('incident')] }));
  if (m.stack.incident) {
    task('incident', inc, 'tool', `${T('incident')} services and alert integrations`, { objective: 'Pages reach the right responder.', scope: ['Service per component group', `Integration from ${T('observability')}`], ac: [`${T('incident')} services exist for each component group and receive alerts from ${T('observability')} (integration verified)`], dec: [adrId('incident')], req: R('on-call'), priority: 'High', base: 2, est: { external: true } });
    task('incident', inc, 'oncall', 'On-call schedule and escalation policies', { objective: '24x7 coverage.', scope: ['Primary/secondary rotation', 'Escalation after 15 minutes'], ac: ['Primary and secondary on-call rotation schedule is published', 'Escalation policy escalates unacknowledged pages after 15 minutes'], req: R('on-call'), priority: 'High', base: 2 });
    task('incident', inc, 'severity', 'Incident severity definitions and response process', { objective: 'Shared language for incidents.', scope: ['SEV1–SEV4 definitions', 'Incident commander role', 'Post-incident review template'], ac: ['Severity definitions SEV1–SEV4 with response targets are published', 'Post-incident reviews are held within 5 business days with tracked action items'], base: 2 });
  }
  task('incident', inc, 'runbooks', 'Runbooks for every paging alert', { objective: 'Responders know what to do.', scope: ['Runbook template', 'Runbook per alert'], ac: ['Every paging alert links to a runbook with diagnosis and mitigation steps'], priority: 'High', base: 3 });
  if (m.stack.itsm) task('incident', inc, 'itsm', `${T('itsm')} incident record linkage`, { objective: 'Single incident record.', scope: ['Bidirectional link between pages and incident records'], ac: [`SEV1/SEV2 pages create a ${T('itsm')} incident record automatically`], dec: [adrId('itsm')], base: 2, est: { external: true } });

  // ── H. Security ──
  const sec = (epicIds.security = epic('security', 'Security & compliance', 'Protect members/customers, data and the business.', { requirementIds: R('encryption', 'audit', 'gdpr', 'pci', 'data-residency', 'sso', 'rbac') }));
  task('security', sec, 'threat-model', 'Threat model (STRIDE) and mitigation tracking', { objective: 'Know and mitigate threats.', scope: ['Data flow diagram', 'STRIDE analysis', 'Mitigations as tickets'], ac: ['Threat model reviewed with Security and every high threat has a mitigation tracked'], priority: 'High', base: 3 });
  task('security', sec, 'rbac', 'Role model (member/coordinator/moderator/agent/admin) documented and enforced', { objective: 'Least-privilege roles.', scope: ['Role definitions', 'Claim mapping from IdP'], ac: ['Role-based authorization model is documented and enforced by tests for each role'], deps: [tAuth], req: R('rbac', 'moderation'), base: 3 });
  task('security', sec, 'secrets', `Secrets in ${T('secrets')} with rotation`, { objective: 'No secrets in code.', scope: ['Secret store', 'Rotation schedule', 'Access via workload identity'], ac: [`All secrets are stored in ${T('secrets')} and read via workload identity`, 'Rotation runs on schedule without downtime'], deps: [tIam], dec: [adrId('secrets')], priority: 'High', base: 3 });
  task('security', sec, 'encryption', 'Verify encryption in transit and at rest', { objective: 'Prove encryption controls.', scope: ['TLS configuration scan', 'At-rest encryption evidence'], ac: ['TLS 1.2+ only (scan shows no weak protocols)', 'Encryption at rest enabled for every data store (evidence captured)'], req: R('encryption'), base: 2, est: { compliance: true } });
  task('security', sec, 'pentest', 'DAST and penetration test before launch', { objective: 'Find exploitable issues.', scope: ['DAST in staging', 'External penetration test'], ac: ['DAST runs against staging each release', 'Penetration test completed and all high findings fixed or risk-accepted'], priority: 'High', base: 5, est: { external: true } });
  task('security', sec, 'vuln-mgmt', 'Vulnerability management process', { objective: 'Fix vulnerabilities on time.', scope: ['Triage cadence', 'Remediation SLAs by severity'], ac: ['Vulnerability remediation SLAs (critical 7 days, high 30 days) are defined and tracked on a dashboard'], base: 2 });
  if (has('audit')) task('security', sec, 'audit', 'Audit logging of privileged actions', { objective: 'Accountability.', scope: ['Audit event schema', 'Immutable storage'], ac: ['Privileged (moderator/agent/admin) actions produce audit records with actor, target and timestamp', 'Audit records cannot be modified (verified)'], req: R('audit'), priority: 'High', base: 3, est: { compliance: true } });
  task('security', sec, 'pii', 'Personal data classification and masking', { objective: 'Minimise PII exposure.', scope: ['Data classification', 'Masking in logs and non-production'], ac: ['Personal data fields are classified and masked in logs and non-production environments'], req: R('gdpr', 'data-residency'), base: 3 });
  if (has('data-residency')) task('security', sec, 'residency', 'Enforce data residency by policy', { objective: 'Data stays in allowed regions.', scope: ['Allowed-locations policy'], ac: ['An allowed-region policy denies resource creation outside approved regions (negative test passes)'], req: R('data-residency'), priority: 'High', base: 2, est: { compliance: true } });
  if (has('pci')) task('security', sec, 'pci', 'PCI DSS scope minimisation', { objective: 'Keep card data out of scope.', scope: ['Hosted payment elements', 'Log scrubbing tests'], ac: ['Only payment tokens are handled; card data never reaches Orderly services, logs or storage (scrubbing test)', 'PCI SAQ scope confirmed with compliance'], req: R('pci'), priority: 'Highest', base: 3, est: { compliance: true, external: true } });
  if (has('gdpr')) task('security', sec, 'gdpr', 'GDPR processor agreements and records of processing', { objective: 'Lawful processing.', scope: ['DPA with processors', 'Records of processing'], ac: ['GDPR DPAs with every processor (payments, 3PL, analytics) are signed and recorded', 'Records of processing published'], req: R('gdpr'), base: 2, est: { compliance: true, external: true } });
  if (has('rate-limit')) task('security', sec, 'abuse', 'Per-member rate limiting and flood protection', { objective: 'Stop spam and flooding.', scope: ['Token bucket in cache', 'Abuse metrics'], ac: ['Per-member rate limits return 429 above threshold and are configurable without deploy'], deps: tCache ? [tCache] : [], req: R('rate-limit'), priority: 'High', base: 3 });
  if (m.components.some((c) => c.id === 'CMP-media')) task('security', sec, 'malware', 'Malware scanning of uploaded attachments', { objective: 'No malicious files served.', scope: ['Scan on upload', 'Quarantine'], ac: ['Uploads are malware scanned and remain unavailable until marked clean; infected files are quarantined'], req: R('media'), priority: 'High', base: 3, est: { external: true } });
  if (has('webhooks') || has('payments')) task('security', sec, 'webhooks', 'Webhook signature verification and replay protection', { objective: 'Trust only genuine callbacks.', scope: ['Signature/HMAC verification', 'Event ID de-duplication'], ac: ['Webhooks with invalid signature or HMAC are rejected', 'Replayed webhook events are ignored by event ID'], req: R('webhooks', 'payments'), priority: 'Highest', base: 2 });

  // ── I. Reliability ──
  const rel = (epicIds.reliability = epic('reliability', 'Reliability & disaster recovery', `Meet ${m.slo.availability}% availability and RTO ${m.slo.rtoMinutes} min / RPO ${m.slo.rpoMinutes} min.`, { decisionIds: [adrId('regionMode')], requirementIds: R('multi-region', 'durability') }));
  task('reliability', rel, 'fmea', 'Failure-mode analysis for components and dependencies', { objective: 'Know how the system fails.', scope: m.components.filter((c) => c.kind !== 'client').map((c) => c.name).slice(0, 10), ac: ['Failure-mode analysis covers every component and external dependency with detection and mitigation'], base: 3 });
  task('reliability', rel, 'resilience-patterns', 'Timeouts, bounded retries and circuit breakers', { objective: 'Contain dependency failures.', scope: ['Timeout budgets', 'Retry policy library', 'Circuit breakers'], ac: ['Every outbound call has a timeout and bounded retries with jitter', 'Circuit breakers protect each external dependency'], deps: [tAuth], priority: 'High', base: 3 });
  if (m.stack.messaging) task('reliability', rel, 'dlq', 'Dead-letter triage, redrive and purge procedure', { objective: 'Recover failed messages safely.', scope: ['Tooling to inspect, redrive and purge'], ac: ['Operators can inspect, redrive and purge dead-letter messages with an audited tool', 'Redrive is idempotent (verified)'], deps: tMsg ? [tMsg] : [], comp: ['CMP-messaging'], priority: 'High', base: 3 });
  task('reliability', rel, 'zones', 'Verify zone redundancy', { objective: 'Survive a zone loss.', scope: ['Zone failure simulation'], ac: ['Simulated zone outage causes no SLO breach; compute and data are zone redundant'], deps: [tCompute, tDb], base: 3 });
  task('reliability', rel, 'dr-gameday', m.regionMode !== 'single' ? `Regional failover game day to ${m.regions[1]}` : 'Region rebuild drill', { objective: 'Prove DR works.', scope: ['Failover runbook', 'Game day', 'Fail-back'], ac: [m.regionMode !== 'single' ? `Failover to ${m.regions[1]} is exercised in a game day` : 'Region rebuild from IaC and backups is exercised', `Measured RTO ≤ ${m.slo.rtoMinutes} min and RPO ≤ ${m.slo.rpoMinutes} min recorded`], req: R('multi-region'), dec: [adrId('regionMode')], priority: 'Highest', base: 8, est: { uncertainty: false } });
  task('reliability', rel, 'restore-drill', 'Timed backup restore drill', { objective: 'Prove backups.', scope: ['Restore to isolated environment'], ac: ['A timed restore drill completes within RTO and data is verified'], deps: [tDb], base: 2 });
  task('reliability', rel, 'degradation', 'Load shedding and graceful degradation', { objective: 'Protect critical paths under overload.', scope: [m.domain === 'chat' ? 'Shed typing/presence before message writes' : 'Shed non-critical reads before checkout writes', 'Feature flags for degradation'], ac: ['Under overload, non-critical work is shed first (load shedding verified in a test)', 'When a dependency fails, the product degrades gracefully with a clear user message'], req: R('spike'), priority: 'High', base: 5 });
  task('reliability', rel, 'capacity', 'Capacity plan and scaling triggers', { objective: 'Scale before saturation.', scope: ['Capacity model to runtime thresholds'], ac: ['Capacity plan defines scale triggers and thresholds from the capacity model and is reviewed monthly'], req: R('spike'), base: 2, est: { uncertainty: lowConfidence } });

  // ── J. Quality ──
  const qa = (epicIds.quality = epic('quality', 'Quality engineering', 'Confidence in every release.', {}));
  task('quality', qa, 'strategy', 'Test strategy', { objective: 'Agreed approach to testing.', scope: ['Levels, environments, test data'], ac: ['Test strategy covering unit, integration, contract, e2e, performance and security testing is approved'], base: 2 });
  task('quality', qa, 'contract', 'Contract tests for APIs and events', { objective: 'Prevent breaking changes.', scope: ['Consumer-driven contracts'], ac: ['Contract tests for every public API and event schema run in CI and block breaking changes'], deps: [tPipe], base: 3 });
  task('quality', qa, 'e2e', 'End-to-end tests of critical journeys', { objective: 'Validate journeys in staging.', scope: m.flows.map((f) => f.name), ac: ['End-to-end tests for each critical journey pass in staging before every release'], deps: [tPipe], base: 5 });
  task('quality', qa, 'regression', 'Automated regression suite', { objective: 'Catch regressions.', scope: ['Regression pack'], ac: ['The automated regression suite runs before each release and failures block promotion'], deps: [tPipe], base: 3 });
  task('quality', qa, 'performance', `Performance and load tests at the ${scenario} scenario`, { objective: 'Prove capacity and latency.', scope: [`Load profile for ${peak}`, 'Soak test 4 hours'], ac: [`Load test at the ${scenario} scenario sustains ${peak} with p99/p95 latency within ${m.slo.latencyP99Ms} ms`, 'Soak test shows no memory or connection leaks'], req: reqs.filter((r) => r.measures.some((x) => x.metric === 'latency' || x.metric === 'throughput')).map((r) => r.id), priority: 'Highest', base: 8, est: { uncertainty: lowConfidence } });
  task('quality', qa, 'security-tests', 'Automated security tests in pipeline', { objective: 'Shift security left.', scope: ['DAST baseline', 'AuthZ tests'], ac: ['Automated security tests (DAST baseline and authorization tests) run in the pipeline'], deps: [tPipe], base: 3 });
  task('quality', qa, 'resilience', 'Fault-injection tests', { objective: 'Validate resilience.', scope: ['Dependency outage injection'], ac: ['Fault injection of each dependency confirms timeouts, retries and degradation behave as designed'], base: 5 });
  task('quality', qa, 'uat', 'User acceptance testing', { objective: 'Product sign-off.', scope: ['UAT scripts per requirement'], ac: ['User acceptance testing completed with product sign-off recorded'], base: 3, role: 'Product Manager' });

  // ── K. Documentation ──
  const doc = (epicIds.documentation = epic('documentation', 'Engineering documentation', 'Knowledge that outlives the project team.', {}));
  task('documentation', doc, 'design', 'Publish approved HLD/LLD', { objective: 'Single source of design truth.', scope: [`Approved design v${version}`], ac: [`Approved design document v${version} is published (Confluence) and maintained with each ADR change`], base: 1 });
  task('documentation', doc, 'api', 'Publish OpenAPI and AsyncAPI contracts', { objective: 'Discoverable contracts.', scope: [`${m.apis.length} endpoints`, 'Event schemas'], ac: ['OpenAPI and AsyncAPI specifications are generated from code and published on every release'], base: 2 });
  task('documentation', doc, 'adrs', 'Maintain ADRs in repository', { objective: 'Decision history.', scope: m.decisions.slice(0, 6).map((d) => `${d.id} ${d.title}`), ac: [`All ${m.decisions.length} architecture decision records are stored in the repository and updated when superseded`], base: 1 });
  task('documentation', doc, 'data-model', 'Data model documentation', { objective: 'Understand data ownership.', scope: ['Entities, owners, retention'], ac: ['Data model documentation lists every entity with owner, retention and PII classification'], base: 2 });
  task('documentation', doc, 'onboarding', 'Developer onboarding and local setup guide', { objective: 'Fast onboarding.', scope: ['Onboarding checklist', 'Local setup'], ac: ['Onboarding guide and local setup instructions are validated by a new engineer'], base: 2 });
  task('documentation', doc, 'deploy', 'Deployment and rollback guide', { objective: 'Safe releases.', scope: ['Deploy', 'Rollback', 'Migration policy'], ac: ['Deployment guide documents deploy, rollback and migration steps'], base: 2 });
  task('documentation', doc, 'slo-docs', 'SLA, SLI and SLO documentation', { objective: 'Shared reliability targets.', scope: ['SLI definitions', 'SLO targets', 'Error budget policy'], ac: ['SLI and SLO documentation with error budget policy is published'], base: 1 });
  task('documentation', doc, 'dr-docs', 'Disaster recovery procedure', { objective: 'Executable DR.', scope: ['Failover', 'Restore', 'Fail-back'], ac: ['Disaster recovery procedure is documented and used during the game day'], base: 2 });
  task('documentation', doc, 'support', 'Support and troubleshooting guide', { objective: 'First-line support.', scope: ['Common issues', 'Escalation'], ac: ['Support and troubleshooting guide covers the top known failure scenarios'], base: 2 });

  // ── L. Readiness ──
  const orr = (epicIds.readiness = epic('readiness', 'Production readiness & launch', 'Launch safely and stabilise.', { priority: 'Highest' }));
  task('readiness', orr, 'orr', 'Operational readiness review', { objective: 'Go-live gate.', scope: ['ORR checklist'], ac: ['Operational readiness review completed with all blockers resolved'], priority: 'Highest', base: 2 });
  task('readiness', orr, 'security-review', 'Security readiness review sign-off', { objective: 'Security gate.', scope: ['Threat model, pen test, vulnerabilities'], ac: ['Security readiness review is signed off by the security lead'], priority: 'Highest', base: 2 });
  task('readiness', orr, 'capacity-perf', 'Capacity validation and performance acceptance', { objective: 'Prove readiness for load.', scope: ['Compare load test to capacity model'], ac: ['Capacity validated against the capacity model', 'Performance acceptance signed off by engineering and product'], priority: 'High', base: 2 });
  task('readiness', orr, 'monitoring-verification', 'Monitoring verification with test pages', { objective: 'Alerts reach people.', scope: ['Fire test alerts'], ac: ['Every paging alert fires a test page that is received and acknowledged (alert verified end to end)'], priority: 'High', base: 1 });
  task('readiness', orr, 'on-call-ready', 'On-call readiness: training and shadowing', { objective: 'Prepared responders.', scope: ['Training', 'Shadow shifts'], ac: ['All on-call engineers completed training and one shadow shift'], base: 2 });
  task('readiness', orr, 'go-live', 'Go-live checklist, go/no-go and rollback rehearsal', { objective: 'Controlled launch.', scope: ['Checklist', 'Go/no-go meeting', 'Rollback rehearsal'], ac: ['Go/no-go decision recorded against the go-live checklist', 'Rollback rehearsed for the release candidate in staging'], priority: 'Highest', base: 2 });
  task('readiness', orr, 'smoke-hypercare', 'Production smoke tests and hypercare', { objective: 'Stabilise after launch.', scope: ['Smoke tests', 'Hypercare rota'], ac: ['Production smoke tests pass after deployment', 'Hypercare period runs 2 weeks with exit criteria agreed'], base: 2 });

  return items;
}

export function planTotals(items: WorkItem[]) {
  const byType: Record<string, number> = {};
  for (const i of items) byType[i.type] = (byType[i.type] || 0) + 1;
  const est = items.filter((i) => i.type !== 'Sub-task' && i.points);
  return { byType, points: est.reduce((a, i) => a + (i.points || 0), 0), hours: { low: est.reduce((a, i) => a + (i.hours?.low || 0), 0), high: est.reduce((a, i) => a + (i.hours?.high || 0), 0) } };
}
