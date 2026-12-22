import type { ArchitectureModel, Discipline, Obligation, Requirement } from './types';
import { techName } from './catalog';
import { adrId } from './architect';
import { STOPWORDS, slug, stem, tokenize, uniq } from './util';

/**
 * Engineering Obligation Inventory.
 *
 * Built ONLY from the approved design snapshot, the requirements and discipline checklists —
 * never from the generated backlog — so it can independently audit the backlog.
 * Each obligation declares textual evidence groups that a work item's acceptance criteria must
 * satisfy; a Jira link alone never counts as coverage.
 */

export const DISCIPLINE_LABEL: Record<Discipline, string> = {
  infrastructure: 'Cloud & infrastructure',
  'source-control': 'Source control & developer experience',
  cicd: 'CI/CD & release engineering',
  application: 'Application development',
  data: 'Database & data engineering',
  observability: 'Monitoring & observability',
  incident: 'Incident & operations management',
  security: 'Security & compliance',
  reliability: 'Reliability & disaster recovery',
  quality: 'Quality engineering',
  documentation: 'Engineering documentation',
  readiness: 'Production readiness',
};

const CODE: Record<Discipline, string> = { infrastructure: 'INF', 'source-control': 'SCM', cicd: 'CI', application: 'APP', data: 'DATA', observability: 'OBS', incident: 'INC', security: 'SEC', reliability: 'REL', quality: 'QA', documentation: 'DOC', readiness: 'ORR' };

const ROLE: Record<Discipline, string> = { infrastructure: 'Cloud Engineer', 'source-control': 'Staff Engineer', cicd: 'Release Engineer', application: 'Backend Engineer', data: 'Data Engineer', observability: 'SRE', incident: 'SRE', security: 'Security Engineer', reliability: 'SRE', quality: 'QA Engineer', documentation: 'Tech Lead', readiness: 'Engineering Manager' };
export { ROLE as DISCIPLINE_ROLE };

/** Lowercase name fragments usable as evidence for a technology. */
function techTerms(id: string | null): string[] {
  if (!id) return [];
  const name = techName(id).toLowerCase();
  const head = name.replace(/\(.*?\)/g, '').replace(/\+.*/, '').trim();
  const short = head.replace(/^(azure|amazon|aws|google|cloud|managed)\s+/g, '').trim();
  return uniq([head, short, id.replace(/^(azure|aws|gcp)-/, '').replace(/-/g, ' ')].filter((x) => x.length > 2));
}

export function salientTerms(statement: string, n = 2): string[][] {
  const toks = tokenize(statement).filter((t) => t.length > 3 && !STOPWORDS.has(t) && !/^\d/.test(t) && !/^(able|within|during|after|time|ensure|allow|real|data)$/.test(t));
  const counts = new Map<string, number>();
  for (const t of toks) counts.set(stem(t), (counts.get(stem(t)) || 0) + 1);
  const picked: string[] = [];
  for (const t of toks) {
    const s = stem(t);
    if (picked.some((p) => stem(p) === s)) continue;
    picked.push(t);
    if (picked.length >= n) break;
  }
  return picked.map((t) => [stem(t).length >= 4 ? stem(t) : t]);
}

export function buildObligations(m: ArchitectureModel, reqsAll: Requirement[]): Obligation[] {
  const reqs = reqsAll.filter((r) => !r.tags.includes('exclusion'));
  const out: Obligation[] = [];
  const R = (...tags: string[]) => reqs.filter((r) => tags.some((t) => r.tags.includes(t))).map((r) => r.id);
  const has = (t: string) => reqs.some((r) => r.tags.includes(t));
  const add = (
    discipline: Discipline,
    key: string,
    statement: string,
    criticality: Obligation['criticality'],
    evidence: string[][],
    refs: { req?: string[]; comp?: string[]; dec?: string[] } = {},
    opts: { applicability?: Obligation['applicability']; naReason?: string; type?: 'Story' | 'Task'; rationale?: string } = {},
  ) => {
    const id = `OBL-${CODE[discipline]}-${slug(key, 32)}`;
    if (out.some((o) => o.id === id)) return;
    const ev = evidence.map((g) => g.map((x) => x.toLowerCase())).filter((g) => g.length);
    out.push({
      id, discipline, statement, criticality,
      rationale: opts.rationale ?? `${DISCIPLINE_LABEL[discipline]} checklist applied to the approved design.`,
      requirementIds: refs.req ?? [], componentIds: refs.comp ?? [], decisionIds: refs.dec ?? [],
      evidence: ev,
      applicability: opts.applicability ?? 'applicable', naReason: opts.naReason,
      corrective: {
        title: statement.length > 90 ? statement.slice(0, 88).replace(/\s+\S*$/, '') + '…' : statement,
        type: opts.type ?? 'Task',
        discipline,
        scope: [statement, ...(refs.comp?.length ? [`Components: ${refs.comp.map((c) => m.components.find((x) => x.id === c)?.name ?? c).join(', ')}`] : [])],
        acceptance: [
          `${statement} — implemented and verified in staging.`,
          `Evidence recorded for: ${ev.map((g) => g[0]).join('; ')}.`,
        ],
      },
    });
  };
  const T = (slot: keyof ArchitectureModel['stack']) => techTerms(m.stack[slot]);
  const D = (slot: string) => [adrId(slot)];
  const multiRegion = m.regionMode !== 'single';

  // ── A. Infrastructure ──
  add('infrastructure', 'environments', `Separate dev, staging and production ${m.cloud === 'aws' ? 'accounts' : m.cloud === 'azure' ? 'subscriptions' : 'projects'} with consistent resource organisation and tagging`, 'high', [['account', 'subscription', 'project'], ['staging'], ['tag']], { dec: D('cloud') });
  add('infrastructure', 'iam', 'IAM roles and workload identities follow least privilege; no long-lived static credentials', 'critical', [['iam', 'role', 'managed identit', 'workload identit'], ['least privilege', 'least-privilege']], { req: R('encryption', 'rbac') });
  add('infrastructure', 'network', 'Private networking: data services reachable only via private endpoints; no public database endpoints', 'critical', [['private endpoint', 'private link', 'privatelink', 'vpc endpoint'], ['public']], { req: R('encryption', 'data-residency') });
  add('infrastructure', 'dns-tls', 'DNS zones and automated TLS certificate issuance and renewal', 'high', [['dns'], ['certificate']], { req: R('encryption') });
  add('infrastructure', 'compute', `Provision ${techName(m.stack.compute)} environments with autoscaling limits sized from the capacity model`, 'high', [T('compute'), ['autoscal']], { comp: ['CMP-api'], dec: D('compute') });
  add('infrastructure', 'database', `Provision ${techName(m.stack.primaryDb)} with high availability and continuous backup`, 'critical', [T('primaryDb'), ['high availability', 'zone-redundant', 'zone redundant', 'multi-az'], ['backup']], { comp: ['CMP-primaryDb'], dec: D('primaryDb') });
  if (m.stack.messaging) add('infrastructure', 'messaging', `Provision ${techName(m.stack.messaging)} with dead-letter handling and retention configured`, 'high', [T('messaging'), ['dead-letter', 'dlq', 'poison'], ['retention', 'ttl', 'time-to-live']], { comp: ['CMP-messaging'], dec: D('messaging') });
  else add('infrastructure', 'messaging', 'Provision asynchronous messaging', 'medium', [], {}, { applicability: 'not-applicable', naReason: m.notApplicable.find((n) => n.slot === 'messaging')?.reason });
  if (m.stack.cache) add('infrastructure', 'cache', `Provision ${techName(m.stack.cache)} with replication and eviction policy`, 'high', [T('cache'), ['eviction', 'ttl'], ['replica', 'replication']], { comp: ['CMP-cache'], dec: D('cache') });
  else add('infrastructure', 'cache', 'Provision cache tier', 'low', [], {}, { applicability: 'not-applicable', naReason: m.notApplicable.find((n) => n.slot === 'cache')?.reason });
  if (m.stack.realtime) add('infrastructure', 'realtime', `Provision the real-time tier (${techName(m.stack.realtime)}) for ${Math.round(m.capacity.figures.find((f) => f.key === 'peakConnections')?.value ?? 0).toLocaleString('en-US')} peak connections`, 'critical', [['websocket', 'connection'], ['autoscal', 'capacity'], ['drain']], { comp: ['CMP-realtime'], dec: D('realtime') });
  else add('infrastructure', 'realtime', 'Provision real-time delivery tier', 'low', [], {}, { applicability: 'not-applicable', naReason: m.notApplicable.find((n) => n.slot === 'realtime')?.reason });
  if (m.stack.search && m.stack.search !== 'db-native-search') add('infrastructure', 'search', `Provision ${techName(m.stack.search)} with replicas and index lifecycle`, 'high', [T('search'), ['replica'], ['index']], { comp: ['CMP-search'], dec: D('search') });
  if (m.stack.objectStore) add('infrastructure', 'object-storage', `Provision ${techName(m.stack.objectStore)} with lifecycle policies${m.capabilities.includes('tamper-evident-audit') ? ' and immutability (WORM) for audit archives' : ''}`, m.capabilities.includes('tamper-evident-audit') ? 'critical' : 'medium', [T('objectStore'), ['lifecycle'], ...(m.capabilities.includes('tamper-evident-audit') ? [['immutab', 'object lock', 'worm']] : [])], { comp: ['CMP-objectStore'], dec: D('objectStore') });
  add('infrastructure', 'edge-waf', `Configure ${techName(m.stack.cdn)} with WAF managed rules and edge rate limiting`, 'high', [['waf'], ['rate limit', 'rate-limit']], { comp: ['CMP-edge'], dec: D('cdn'), req: R('rate-limit') });
  add('infrastructure', 'iac-modules', `${techName(m.stack.iac)} modules for every provisioned resource`, 'high', [T('iac'), ['module']], { dec: D('iac') });
  add('infrastructure', 'iac-state', `${techName(m.stack.iac)} remote state with locking and encryption per environment`, 'high', [['state'], ['lock'], ['encrypt']], { dec: D('iac') });
  add('infrastructure', 'env-config', 'Environment-specific configuration (variables per environment) with no secrets in code', 'medium', [['environment'], ['variable', 'tfvars', 'configuration']], {});
  if (multiRegion) add('infrastructure', 'secondary-region', `Provision the ${m.regions[1]} ${m.regionMode === 'active-passive' ? 'standby' : 'active'} region with replicated data services`, 'critical', [[m.regions[1].toLowerCase(), 'secondary region', 'standby region'], ['replicat']], { dec: D('regionMode'), req: R('multi-region') });
  add('infrastructure', 'cost-controls', 'Budgets and cost alerts at 80% and 100% of the monthly budget', 'medium', [['budget'], ['alert'], ['80%']], { req: R('budget') });
  add('infrastructure', 'infra-monitoring', 'Infrastructure metrics (compute, database, messaging) collected and visible', 'medium', [['infrastructure'], ['metric']], {});

  // ── B. Source control & DevEx ──
  add('source-control', 'repos', `Initialise ${techName(m.stack.scm)} repositories with agreed structure`, 'high', [T('scm'), ['repositor']], { dec: D('scm') });
  add('source-control', 'branching', 'Branching strategy and branch protection on main', 'high', [['branch'], ['protection', 'trunk']], {});
  add('source-control', 'pr-policy', 'Pull request policy: required reviews and passing checks before merge', 'high', [['pull request'], ['approval', 'review']], {});
  add('source-control', 'codeowners', 'CODEOWNERS for module and infrastructure paths', 'medium', [['codeowners', 'code owners']], {});
  add('source-control', 'dev-env', 'Reproducible local development environment with documented one-command start', 'medium', [['local'], ['container', 'compose', 'devcontainer'], ['one command', 'single command', 'one-command']], {});
  add('source-control', 'deps', 'Dependency management with automated update PRs and lockfiles', 'medium', [['dependenc'], ['automated update', 'renovate', 'dependabot'], ['lockfile', 'lock file']], {});
  add('source-control', 'standards', 'Coding standards enforced by linters and formatters in CI', 'low', [['lint'], ['format']], {});

  // ── C. CI/CD ──
  add('cicd', 'pipeline', `${techName(m.stack.ci)} pipeline definitions stored as code`, 'critical', [T('ci'), ['pipeline'], ['as code', 'jenkinsfile', 'yaml', 'workflow file']], { dec: D('ci') });
  add('cicd', 'build-test', 'Automated build with unit and integration tests on every pull request', 'critical', [['build'], ['unit test'], ['integration test']], {});
  add('cicd', 'static-analysis', 'Static analysis (SAST) on every pull request', 'high', [['static analysis', 'sast']], {});
  add('cicd', 'dep-scan', 'Dependency and container vulnerability scanning with severity gates', 'high', [['vulnerab'], ['dependency scan', 'sca', 'container scan', 'image scan']], {});
  add('cicd', 'artifacts', 'Immutable, signed artifacts with SBOM stored in a registry', 'high', [['sign'], ['sbom'], ['registry']], {});
  add('cicd', 'promotion', 'Environment promotion dev → staging → production by artifact digest', 'high', [['promot'], ['digest']], {});
  add('cicd', 'migrations', 'Database migrations executed by the pipeline using expand/contract', 'critical', [['migration'], ['expand']], { comp: ['CMP-primaryDb'] });
  add('cicd', 'verification', 'Post-deployment verification with smoke tests and automatic rollback', 'critical', [['smoke'], ['rollback', 'roll back']], { req: R('zero-downtime') });
  add('cicd', 'progressive', m.slo.availability >= 99.95 ? 'Canary releases gated on SLO burn rate' : 'Blue/green releases with instant switch-back', 'high', [m.slo.availability >= 99.95 ? ['canary'] : ['blue/green', 'blue-green'], ['slo', 'health']], { req: R('zero-downtime') });
  add('cicd', 'roll-forward', 'Documented roll-forward path for failed migrations', 'medium', [['roll-forward', 'roll forward']], {});
  if (m.stack.itsm) add('cicd', 'change-mgmt', `Production deployments create and reference a ${techName(m.stack.itsm)} change record`, 'critical', [T('itsm'), ['change record', 'change request']], { req: R('change-management'), dec: D('itsm') });
  add('cicd', 'release-docs', 'Release notes generated for every production release', 'low', [['release notes', 'changelog']], {});

  // ── D. Application — per component, per functional requirement ──
  for (const c of m.components.filter((x) => x.kind === 'service' || x.kind === 'worker')) {
    const nameTerms = uniq([c.name.toLowerCase().replace(/ module$/, ''), ...c.name.toLowerCase().replace(/ module$/, '').split(/[\s&,/]+/).filter((w) => w.length > 4)]);
    add('application', `${c.id}-impl`, `${c.name}: responsibilities implemented with input validation and error handling`, 'high', [nameTerms, ['validat'], ['error']], { comp: [c.id], req: c.requirementIds });
    add('application', `${c.id}-tests`, `${c.name}: unit and integration tests`, 'high', [nameTerms, ['unit test'], ['integration test']], { comp: [c.id] });
    if (m.apis.some((a) => a.componentId === c.id && a.idempotent && a.method === 'POST')) add('application', `${c.id}-idem`, `${c.name}: idempotent write endpoints (duplicate requests return the original result)`, 'critical', [nameTerms, ['idempoten']], { comp: [c.id], req: R('idempotency', 'durability') });
    if (c.kind === 'worker') add('application', `${c.id}-retry`, `${c.name}: retries with back-off and dead-lettering of poison messages`, 'high', [nameTerms, ['retr'], ['dead-letter', 'dlq', 'poison']], { comp: [c.id] });
  }
  add('application', 'authz', 'Authentication and per-resource authorization enforced on every endpoint', 'critical', [['authori'], ['token', 'oidc']], { req: R('sso', 'rbac') });
  for (const ext of m.components.filter((x) => x.kind === 'external' && x.id.startsWith('CMP-ext-'))) {
    add('application', `${ext.id}-integration`, `Integration with ${ext.name}: timeouts, retries and error handling`, 'high', [[ext.name.toLowerCase().split(/\s+/)[0]], ['timeout'], ['retr']], { comp: [ext.id], req: ext.requirementIds });
  }
  for (const r of reqs.filter((x) => x.kind === 'functional' || x.kind === 'business-rule')) {
    add('application', `${r.id}`, `${r.id} satisfied: ${r.statement}`, r.priority === 'must' ? 'high' : 'medium', [[r.id.toLowerCase()], ...salientTerms(r.statement, 2)], { req: [r.id], comp: m.components.filter((c) => c.requirementIds.includes(r.id)).map((c) => c.id) }, { type: 'Story', rationale: 'Functional requirement from the PRD; acceptance criteria must reference it explicitly.' });
  }

  // ── E. Data ──
  add('data', 'schema', 'Schema for all entities created through versioned migrations', 'critical', [['schema'], ['migration']], { comp: ['CMP-primaryDb'] });
  add('data', 'indexes', 'Indexes for every documented access pattern verified with query plans', 'high', [['index'], ['query plan', 'explain', 'access pattern']], {});
  if (m.entities.some((e) => e.partitionKey)) add('data', 'partitioning', `Partition key strategy (${uniq(m.entities.filter((e) => e.partitionKey).map((e) => e.partitionKey!)).join(', ')}) validated against hot partitions`, 'high', [['partition'], ['hot']], { dec: D('primaryDb') });
  add('data', 'retention', `Retention and purge (${m.assumptions.find((a) => a.key === 'retentionDays')?.value ?? '—'} days) with deletion audit`, 'high', [['retention'], ['purge', 'ttl', 'delet']], { req: R('history', 'audit') });
  add('data', 'backup-restore', `Backup and point-in-time restore meeting RPO ${m.slo.rpoMinutes} min`, 'critical', [['backup'], ['restore'], ['rpo']], { req: reqs.filter((r) => r.measures.some((x) => x.metric === 'rpo')).map((r) => r.id) });
  if (multiRegion) add('data', 'replication', `Cross-region replication to ${m.regions[1]} with lag monitoring`, 'critical', [['replicat'], ['lag']], { dec: D('regionMode') });
  add('data', 'consistency', m.domain === 'commerce' ? 'Data consistency guarantees: inventory never oversold, refunds bounded by captures' : 'Data consistency: ordering and de-duplication guarantees verified', 'critical', [['consisten', 'oversell', 'duplicate'], ['concurren', 'race', 'parallel']], { req: R('inventory', 'ordering', 'durability') });
  if (has('reconciliation') || m.domain === 'commerce') add('data', 'reconciliation', 'Automated data reconciliation with exception reporting', 'high', [['reconcil'], ['exception', 'mismatch']], { req: R('reconciliation') });
  add('data', 'archival', 'Archival of aged data to lower-cost storage tiers', 'low', [['archiv'], ['tier']], {});
  add('data', 'performance', 'Database performance baseline and slow-query monitoring', 'medium', [['slow quer', 'query performance'], ['baseline']], {});
  if (has('gdpr')) add('data', 'erasure', 'GDPR erasure requests executed across all stores within 30 days', 'critical', [['erasure', 'gdpr'], ['all stores', 'every store', 'across']], { req: R('gdpr') });
  if (m.capabilities.includes('message-replay')) add('data', 'replay-log', 'Replayable event log retained in line with message retention, replay from any offset verified', 'critical', [['replay'], ['offset']], { req: R('replay'), dec: D('messaging') });

  // ── F. Observability ──
  add('observability', 'logging', 'Structured JSON logs with correlation IDs and PII redaction', 'high', [['structured'], ['correlation'], ['redact', 'pii', 'mask']], {});
  add('observability', 'otel', `${techName(m.stack.tracing)} instrumentation with distributed tracing across services${m.stack.messaging ? ' and messages' : ''}`, 'high', [['opentelemetry', 'otel'], ['trac']], { dec: D('tracing') });
  if (m.stack.messaging) add('observability', 'trace-propagation', `Trace context propagated through ${techName(m.stack.messaging)} message headers`, 'medium', [['trace context', 'propagat'], ['message', 'header']], {});
  add('observability', 'business-metrics', 'Business metrics emitted and dashboarded', 'medium', [['business metric']], { req: reqs.filter((r) => r.kind === 'objective').map((r) => r.id) });
  add('observability', 'golden-signals', 'Golden-signal metrics (latency, traffic, errors, saturation) for every service', 'high', [['latency'], ['error'], ['saturation']], {});
  add('observability', 'dashboards', `Service and business dashboards in ${techName(m.stack.dashboards)}`, 'high', [m.stack.dashboards ? T('dashboards') : ['dashboard'], ['dashboards']], { dec: D('dashboards'), req: reqs.filter((r) => /dashboards?/i.test(r.statement)).map((r) => r.id) });
  add('observability', 'slo', `SLOs for availability ${m.slo.availability}% and latency ${m.slo.latencyP99Ms} ms with burn-rate alerts`, 'critical', [['slo'], ['burn'], ['defined', 'availability slo']], { req: reqs.filter((r) => r.measures.some((x) => x.metric === 'availability' || x.metric === 'latency')).map((r) => r.id) });
  add('observability', 'alert-thresholds', 'Alert thresholds defined for saturation and dependency errors', 'high', [['threshold'], ['alert']], {});
  if (m.stack.messaging) add('observability', 'queue-alerts', 'Alerts on message backlog age and dead-letter queue depth', 'critical', [['dead-letter', 'dlq'], ['backlog', 'age', 'depth'], ['alert']], { comp: ['CMP-messaging'] });
  if (multiRegion) add('observability', 'replication-alert', 'Replication lag alert below 50% of RPO', 'high', [['replication lag'], ['alert']], {});
  add('observability', 'synthetics', 'External synthetic probes for critical journeys', 'medium', [['synthetic']], {});
  add('observability', 'maintenance', 'Monthly alert and dashboard review to remove noise', 'low', [['alert review', 'review alerts', 'noise']], {});
  add('observability', 'dashboard-docs', 'Dashboard documentation describing each panel and its runbook', 'low', [['dashboard'], ['document']], {});

  // ── G. Incident & operations ──
  if (m.stack.incident) {
    add('incident', 'tool', `${techName(m.stack.incident)} services integrated with alerting`, 'critical', [T('incident'), ['service', 'integration']], { req: R('on-call'), dec: D('incident') });
    add('incident', 'on-call', 'On-call schedule with primary and secondary rotation', 'critical', [['on-call'], ['rotation', 'schedule'], ['primary', 'secondary']], { req: R('on-call') });
    add('incident', 'escalation', 'Escalation policies with time-bound escalation', 'high', [['escalation']], { req: R('on-call') });
    add('incident', 'severity', 'Incident severity definitions (SEV1–SEV4) with response targets', 'high', [['severity', 'sev1']], {});
    add('incident', 'routing', 'Alert routing by service and urgency', 'medium', [['rout'], ['urgency', 'alert']], {});
  } else add('incident', 'tool', 'On-call tooling', 'low', [], {}, { applicability: 'not-applicable', naReason: m.notApplicable.find((n) => n.slot === 'incident')?.reason });
  add('incident', 'runbooks', 'Runbooks linked from every paging alert', 'critical', [['runbook'], ['alert']], {});
  add('incident', 'pir', 'Post-incident review procedure with tracked action items', 'medium', [['post-incident', 'postmortem', 'post-mortem'], ['action item']], {});
  if (m.stack.itsm) add('incident', 'itsm', `${techName(m.stack.itsm)} incident records linked to pages`, 'medium', [T('itsm'), ['incident record', 'incident']], { dec: D('itsm') });
  add('incident', 'ops-dashboards', 'Operational dashboards for on-call triage', 'medium', [['on-call', 'triage'], ['dashboard']], {});
  add('incident', 'handover', 'Operational handover from project team to service owners', 'medium', [['handover', 'hand-over']], {});
  add('incident', 'support-docs', 'Support and troubleshooting documentation for first-line responders', 'medium', [['troubleshoot'], ['support']], {});

  // ── H. Security ──
  add('security', 'threat-model', 'Threat model (STRIDE) reviewed and mitigations tracked', 'critical', [['threat model'], ['stride', 'mitigation']], {});
  add('security', 'identity', `${techName(m.stack.identity)} integration with token validation`, 'critical', [T('identity').concat(['oidc', 'okta']), ['token']], { req: R('sso'), dec: D('identity') });
  add('security', 'authorization', 'Role-based authorization model documented and enforced', 'critical', [['role'], ['authori']], { req: R('rbac', 'moderation') });
  add('security', 'secrets', `Secrets in ${techName(m.stack.secrets)} with rotation`, 'critical', [T('secrets').concat(['secret']), ['rotat']], { dec: D('secrets') });
  add('security', 'encryption', 'Encryption in transit (TLS 1.2+) and at rest verified', 'critical', [['tls'], ['at rest']], { req: R('encryption') });
  add('security', 'sec-testing', 'Security testing: DAST and penetration test before launch', 'high', [['dast', 'penetration', 'pen test', 'pen-test']], {});
  add('security', 'vuln-mgmt', 'Vulnerability management process with remediation SLAs', 'high', [['vulnerab'], ['sla', 'remediation']], {});
  add('security', 'audit-log', 'Security audit logging of privileged actions', 'high', [['audit'], ['privileged', 'moderator', 'admin', 'agent']], { req: R('audit') });
  add('security', 'privacy', 'Personal data classified and masked in logs and non-production', 'high', [['personal data', 'pii'], ['mask', 'redact']], { req: R('gdpr', 'data-residency') });
  add('security', 'access-reviews', 'Quarterly access reviews for production and data', 'medium', [['access review']], {});
  if (has('data-residency')) add('security', 'residency', 'Data residency enforced by policy (allowed regions only)', 'critical', [['residency', 'allowed region', 'region policy'], ['policy']], { req: R('data-residency') });
  if (has('pci')) add('security', 'pci', 'PCI DSS scope minimised: hosted payment elements, no card data stored or logged', 'critical', [['pci'], ['card data', 'tokens', 'hosted']], { req: R('pci') });
  if (has('gdpr')) add('security', 'gdpr', 'GDPR obligations: lawful basis, DPA with processors, erasure workflow', 'high', [['gdpr'], ['dpa', 'processor', 'erasure']], { req: R('gdpr') });
  if (has('rate-limit')) add('security', 'abuse', 'Per-member rate limiting against spam and flooding', 'high', [['rate limit', 'rate-limit'], ['per-member', 'per member', 'per user', 'per-user']], { req: R('rate-limit') });
  if (m.components.some((c) => c.id === 'CMP-media')) add('security', 'malware', 'Malware scanning of uploads before they are served', 'high', [['malware'], ['scan']], { req: R('media') });
  if (has('webhooks') || has('payments')) add('security', 'webhook-sig', 'Webhook signatures verified and replay-protected', 'critical', [['signature', 'hmac'], ['webhook']], { req: R('webhooks', 'payments') });
  const regulated = has('pci') || has('gdpr') || has('audit');
  add('security', 'compliance-scope', 'Applicable compliance regimes confirmed and control owners assigned', 'medium', [['compliance'], ['control']], {}, regulated ? {} : { applicability: 'unknown', naReason: 'The PRD names no regulatory regime. Confirm whether SOC 2, ISO 27001 or sector rules apply before this obligation can be scored.' });

  // ── I. Reliability ──
  add('reliability', 'fmea', 'Failure-mode analysis for every component and dependency', 'high', [['failure mode', 'failure-mode']], {});
  add('reliability', 'timeouts', 'Timeouts and bounded retries on all outbound calls', 'critical', [['timeout'], ['retr']], {});
  add('reliability', 'circuit-breakers', 'Circuit breakers on external dependencies', 'high', [['circuit breaker']], {});
  if (m.stack.messaging) add('reliability', 'dlq', 'Dead-letter processing: triage, redrive and purge procedure', 'critical', [['dead-letter', 'dlq'], ['redrive', 'replay', 'reprocess']], { comp: ['CMP-messaging'] });
  add('reliability', 'redundancy', 'Zone redundancy for compute and data tiers verified', 'high', [['zone'], ['redundan']], {});
  add('reliability', 'backup-verify', 'Backup restore drill performed and timed', 'critical', [['restore'], ['drill', 'timed', 'rehears']], {});
  add('reliability', 'dr', multiRegion ? `Regional failover to ${m.regions[1]} tested in a game day` : 'Region rebuild procedure tested from IaC and backups', 'critical', [['failover', 'rebuild'], ['game day', 'drill', 'exercise']], { dec: D('regionMode'), req: R('multi-region') });
  add('reliability', 'rto-rpo', `RTO ${m.slo.rtoMinutes} min and RPO ${m.slo.rpoMinutes} min measured during DR test`, 'critical', [['rto'], ['rpo'], ['measur']], { req: reqs.filter((r) => r.measures.some((x) => x.metric === 'rpo' || x.metric === 'rto')).map((r) => r.id) });
  add('reliability', 'load-shedding', 'Load shedding of non-critical work under overload', 'high', [['load shed', 'shed']], { req: R('spike') });
  add('reliability', 'degradation', 'Graceful degradation when dependencies fail', 'high', [['degrad']], {});
  add('reliability', 'capacity-plan', 'Capacity plan with scale triggers from the capacity model', 'high', [['capacity'], ['trigger', 'threshold']], { req: R('spike') });

  // ── J. Quality ──
  add('quality', 'strategy', 'Test strategy agreed (levels, environments, data)', 'medium', [['test strategy']], {});
  add('quality', 'contract', 'Contract tests for APIs and events', 'high', [['contract test']], {});
  add('quality', 'e2e', 'End-to-end tests of critical journeys in staging', 'high', [['end-to-end', 'e2e']], {});
  add('quality', 'regression', 'Automated regression suite run before each release', 'medium', [['regression']], {});
  const scenario = m.domain === 'chat' ? 'event-night' : m.domain === 'commerce' ? 'flash-sale' : 'peak';
  add('quality', 'performance', `Performance tests at the ${scenario} scenario verifying the ${m.slo.latencyP99Ms} ms objective`, 'critical', [['performance test', 'load test'], [scenario], [`${m.slo.latencyP99Ms}`]], { req: reqs.filter((r) => r.measures.some((x) => x.metric === 'latency' || x.metric === 'throughput')).map((r) => r.id).concat(R('spike')) });
  add('quality', 'stress', 'Stress test beyond design peak to find the breaking point', 'medium', [['stress test', 'breaking point']], {});
  add('quality', 'security-tests', 'Automated security tests in the pipeline', 'high', [['security test', 'dast']], {});
  add('quality', 'resilience', 'Failure-injection tests for dependency outages', 'high', [['fault injection', 'failure injection', 'chaos']], {});
  add('quality', 'release-verify', 'Release verification checklist executed per release', 'medium', [['release verification']], {});
  add('quality', 'uat', 'User acceptance testing with product sign-off', 'medium', [['user acceptance', 'uat'], ['sign-off', 'signoff']], {});

  // ── K. Documentation ──
  add('documentation', 'design', 'Approved HLD/LLD published and maintained', 'medium', [['design document', 'hld', 'lld'], ['publish', 'maintain']], {});
  add('documentation', 'api-docs', 'API and event contracts published (OpenAPI/AsyncAPI)', 'high', [['openapi', 'asyncapi'], ['publish']], {});
  add('documentation', 'adrs', 'Architecture decision records maintained in the repository', 'medium', [['adrs', 'decision records', 'architecture decision']], {});
  add('documentation', 'db-docs', 'Database documentation: data model, ownership, retention', 'medium', [['data model'], ['document']], {});
  add('documentation', 'dataflow-docs', 'Data flow documentation including PII flows', 'medium', [['data flow'], ['pii', 'personal data']], {});
  add('documentation', 'onboarding', 'Developer onboarding guide', 'low', [['onboarding']], {});
  add('documentation', 'local-setup', 'Local setup instructions validated by a new engineer', 'low', [['local setup'], ['validat', 'new engineer']], {});
  add('documentation', 'deployment-docs', 'Deployment and rollback documentation', 'medium', [['deployment guide', 'deployment documentation', 'deploy guide'], ['rollback']], {});
  add('documentation', 'sla-docs', 'SLA, SLI and SLO documentation', 'medium', [['sli'], ['slo']], {});
  add('documentation', 'ops-readiness-doc', 'Operational readiness documentation for service owners', 'medium', [['operational readiness'], ['document']], {});
  add('documentation', 'dr-docs', 'Disaster recovery procedure documentation', 'high', [['disaster recovery'], ['procedure']], {});

  // ── L. Readiness ──
  add('readiness', 'orr', 'Operational readiness review completed', 'critical', [['operational readiness review']], {});
  add('readiness', 'security-review', 'Security readiness review signed off', 'critical', [['security readiness', 'security review'], ['sign-off', 'signoff', 'signed off']], {});
  add('readiness', 'capacity-validation', 'Capacity validated against the capacity model before launch', 'high', [['capacity'], ['validat']], {});
  add('readiness', 'perf-acceptance', 'Performance acceptance signed off', 'high', [['performance'], ['accept']], {});
  add('readiness', 'monitoring-verification', 'Monitoring and alerting verified end to end (test pages received)', 'high', [['alert'], ['test page', 'verified end to end', 'end-to-end']], {});
  add('readiness', 'on-call-readiness', 'On-call readiness: responders trained and shadowed', 'high', [['on-call'], ['train', 'shadow']], {});
  add('readiness', 'release-checklist', 'Go-live release checklist and go/no-go', 'high', [['go/no-go', 'go-live checklist', 'release checklist']], {});
  add('readiness', 'rollback-verify', 'Rollback rehearsed for the release candidate', 'high', [['rollback'], ['rehears']], {});
  add('readiness', 'prod-smoke', 'Production smoke tests executed post-deployment', 'high', [['smoke'], ['production']], {});
  add('readiness', 'post-release', 'Post-release monitoring (hypercare) period with exit criteria', 'medium', [['hypercare', 'post-release'], ['exit criteria']], {});

  return out;
}

export { CODE as DISCIPLINE_CODE };
