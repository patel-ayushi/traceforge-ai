import type { ArchitectureModel, Block, DesignInputs, DesignSection, Requirement, StackSlot } from './types';
import { SLOT_LABEL, TECH, techName } from './catalog';
import { CRITERION_LABEL, adrId, projectWeights } from './architect';
import { cicdMermaid, deploymentMermaid, erdMermaid, hldMermaid, sequenceMermaid } from './diagrams';
import { describeMeasure } from './measures';
import { cap } from './assumptions';
import { UNIT_PRICES } from './cost';
import { fmtBytes, fmtNum, fmtUsd, round, stableHash, uniq } from './util';

/**
 * Renders the 32-section system design document from the canonical model.
 * Pure function of (inputs, model) → identical inputs always produce identical sections,
 * which makes revision diffs exact and changed-section highlighting trustworthy.
 */

type G = DesignSection['group'];
export const SECTION_DEFS: { id: string; title: string; group: G }[] = [
  { id: 'sec-executive', title: 'Executive summary', group: 'Overview' },
  { id: 'sec-objectives', title: 'Business objectives', group: 'Overview' },
  { id: 'sec-scope', title: 'Scope and exclusions', group: 'Overview' },
  { id: 'sec-functional', title: 'Functional requirements', group: 'Requirements' },
  { id: 'sec-nfr', title: 'Non-functional requirements', group: 'Requirements' },
  { id: 'sec-assumptions', title: 'Engineering assumptions', group: 'Requirements' },
  { id: 'sec-capacity', title: 'Capacity and workload calculations', group: 'Requirements' },
  { id: 'sec-alternatives', title: 'Architecture alternatives', group: 'Architecture' },
  { id: 'sec-recommended', title: 'Recommended architecture', group: 'Architecture' },
  { id: 'sec-hld', title: 'High-level architecture diagram', group: 'Architecture' },
  { id: 'sec-components', title: 'Component-level design', group: 'Architecture' },
  { id: 'sec-lld', title: 'Low-level design', group: 'Architecture' },
  { id: 'sec-database', title: 'Database and storage architecture', group: 'Data & APIs' },
  { id: 'sec-erd', title: 'Entity relationship diagrams', group: 'Data & APIs' },
  { id: 'sec-api', title: 'API contracts', group: 'Data & APIs' },
  { id: 'sec-dataflow', title: 'Sequence and data flow diagrams', group: 'Data & APIs' },
  { id: 'sec-infrastructure', title: 'Cloud infrastructure and networking', group: 'Platform' },
  { id: 'sec-iac', title: 'Terraform and infrastructure-as-code strategy', group: 'Platform' },
  { id: 'sec-scm', title: 'Source control and repository strategy', group: 'Platform' },
  { id: 'sec-cicd', title: 'CI/CD and deployment strategy', group: 'Platform' },
  { id: 'sec-security', title: 'Security and threat modeling', group: 'Platform' },
  { id: 'sec-scalability', title: 'Scalability and performance', group: 'Operations' },
  { id: 'sec-reliability', title: 'Reliability and disaster recovery', group: 'Operations' },
  { id: 'sec-telemetry', title: 'Logging, metrics and distributed tracing', group: 'Operations' },
  { id: 'sec-monitoring', title: 'Monitoring, alerting and incident management', group: 'Operations' },
  { id: 'sec-testing', title: 'Testing strategy', group: 'Operations' },
  { id: 'sec-runbooks', title: 'Operational maintenance and runbooks', group: 'Operations' },
  { id: 'sec-cost', title: 'Cost considerations', group: 'Governance' },
  { id: 'sec-adr', title: 'Architecture decision records', group: 'Governance' },
  { id: 'sec-risks', title: 'Engineering risks and unresolved questions', group: 'Governance' },
  { id: 'sec-traceability', title: 'Requirements traceability', group: 'Governance' },
  { id: 'sec-readiness', title: 'Production readiness checklist', group: 'Governance' },
];

const reqLine = (r: Requirement) => `${r.id} · ${r.statement}${r.provenance !== 'prd' ? ` _(${r.provenance === 'user' ? 'added by user' : 'AI-inferred'})_` : ''}`;
const prov = (p: string) => (p === 'prd' ? 'PRD' : p === 'user' ? 'User' : p === 'inferred' ? 'Inferred' : p === 'derived' ? 'Derived' : 'Assumption');

export function renderDocument(inputs: Omit<DesignInputs, 'prd'> & { prdTitle: string }, m: ArchitectureModel): DesignSection[] {
  const reqs = inputs.requirements.filter((r) => !r.tags.includes('exclusion'));
  const excl = inputs.requirements.filter((r) => r.tags.includes('exclusion'));
  const T = (slot: StackSlot) => techName(m.stack[slot]);
  const D = (slot: string) => m.decisions.find((d) => d.slot === slot);
  const S: Record<string, Block[]> = {};
  const capFig = (k: string) => cap(m.capacity, k);
  const budget = Number(m.assumptions.find((a) => a.key === 'monthlyBudgetUsd')?.value || 0);
  const costTotal = m.cost.reduce((a, c) => ({ low: a.low + c.monthlyUsd.low, high: a.high + c.monthlyUsd.high }), { low: 0, high: 0 });
  const conflicts = m.decisions.filter((d) => d.status === 'conflict');
  const openCritical = m.risks.filter((r) => r.severity === 'critical' || r.severity === 'high');
  const issues = inputs.issues;
  const hasCap = (c: string) => m.capabilities.includes(c);

  // 1. Executive summary
  const headline = m.domain === 'chat'
    ? `${m.systemName} delivers real-time messaging for a design peak of ${fmtNum(capFig('designPeakWrites'))} messages/s and ${fmtNum(capFig('peakConnections'))} concurrent connections`
    : m.domain === 'commerce'
      ? `${m.systemName} becomes the order system of record at a peak of ${fmtNum(capFig('peakOrdersPerSec') * 60)} orders/min with strongly consistent inventory and payments`
      : `${m.systemName} serves a peak of ${fmtNum(capFig('peakRps'))} requests/s`;
  S['sec-executive'] = [
    { type: 'p', text: inputs.narratives['sec-executive'] || `${headline}. The recommended design is a ${m.style === 'modular-monolith' ? 'modular monolith with independently scaled worker and real-time processes' : m.style} on ${T('compute')} in ${({ azure: 'Azure', aws: 'AWS', gcp: 'Google Cloud' } as Record<string, string>)[m.cloud]} (${m.regions.join(' + ')}, ${m.regionMode.replace('-', '–')}), backed by ${T('primaryDb')}${m.stack.messaging ? ` and ${T('messaging')} for asynchronous work` : ''}${m.stack.realtime ? `, with ${T('realtime')} for live delivery` : ''}.` },
    { type: 'kv', items: [
      { k: 'Availability target', v: `${m.slo.availability}%`, prov: m.assumptions.find((a) => a.key === 'availabilityTarget')?.provenance },
      { k: 'Latency objective', v: `${m.slo.latencyP99Ms} ms`, prov: 'prd' },
      { k: 'RPO / RTO', v: `${m.slo.rpoMinutes} min / ${m.slo.rtoMinutes} min`, prov: m.assumptions.find((a) => a.key === 'rpoMinutes')?.provenance },
      { k: 'Indicative monthly cost', v: `${fmtUsd(costTotal.low)} – ${fmtUsd(costTotal.high)}`, prov: 'derived' },
      { k: 'Requirements analysed', v: `${reqs.length} in scope (${reqs.filter((r) => r.priority === 'must').length} mandatory) + ${inputs.requirements.length - reqs.length} exclusions`, prov: 'prd' },
      { k: 'Architecture decisions', v: `${m.decisions.length} ADRs`, prov: 'derived' },
    ] },
    ...(conflicts.length ? [{ type: 'callout' as const, tone: 'critical' as const, title: 'Requirement conflicts in this draft', text: conflicts.map((d) => `${d.id}: ${d.conflict}`).join(' ') }] : []),
    ...(budget && costTotal.low > budget ? [{ type: 'callout' as const, tone: 'warning' as const, title: 'Budget exceeded at base scenario', text: `Even the low end of the indicative range (${fmtUsd(costTotal.low)}) exceeds the stated budget of ${fmtUsd(budget)}/month. See Cost considerations.` }] : budget && costTotal.high > budget ? [{ type: 'callout' as const, tone: 'warning' as const, title: 'Budget at risk', text: `The indicative range ${fmtUsd(costTotal.low)}–${fmtUsd(costTotal.high)} straddles the ${fmtUsd(budget)}/month budget.` }] : []),
  ];

  // 2. Objectives
  const objectives = reqs.filter((r) => r.kind === 'objective');
  S['sec-objectives'] = objectives.length
    ? [{ type: 'table', columns: ['ID', 'Objective', 'Measure', 'Architectural implication'], rows: objectives.map((r) => [r.id, r.statement, r.measures.filter((x) => x.metric !== 'region').map(describeMeasure).join(', ') || '—', objectiveImplication(r, m)]) }]
    : [{ type: 'callout', tone: 'warning', title: 'No explicit business objectives', text: 'The PRD does not state measurable business objectives; success metrics should be agreed before build.' }];

  // 3. Scope
  S['sec-scope'] = [
    { type: 'p', text: `In scope: the backend platform, data stores, integrations and operational tooling required to satisfy ${reqs.filter((r) => r.kind === 'functional').length} functional requirements.` },
    { type: 'list', items: excl.length ? excl.map((r) => `Out of scope — ${r.statement} (${r.id})`) : ['No explicit exclusions were stated in the PRD.'] },
    ...m.notApplicable.map((n) => ({ type: 'callout' as const, tone: 'info' as const, title: `Not applicable: ${SLOT_LABEL[n.slot]}`, text: n.reason })),
  ];

  // 4–5. Requirements
  const fr = reqs.filter((r) => ['functional', 'business-rule'].includes(r.kind));
  S['sec-functional'] = [{ type: 'table', columns: ['ID', 'Requirement', 'Priority', 'Source', 'Realised by'], rows: fr.map((r) => [r.id, r.statement, r.priority.toUpperCase(), r.sources.map((s) => `${s.sectionTitle} ¶${s.paragraphId}`).join('; ') || prov(r.provenance), m.components.filter((c) => c.requirementIds.includes(r.id)).map((c) => c.name).join(', ') || '—']) }];
  const nfr = reqs.filter((r) => ['nfr', 'security', 'operational', 'capacity', 'constraint'].includes(r.kind));
  S['sec-nfr'] = [
    { type: 'table', columns: ['ID', 'Category', 'Requirement', 'Measurable target'], rows: nfr.map((r) => [r.id, r.kind, r.statement, r.measures.filter((x) => x.metric !== 'region').map(describeMeasure).join(', ') || '—']) },
    ...(issues.length ? [{ type: 'details' as const, summary: `Ambiguities, contradictions and missing information (${issues.length})`, blocks: issues.map((i) => ({ type: 'callout' as const, tone: (i.severity === 'critical' ? 'critical' : i.severity === 'warning' ? 'warning' : 'info') as 'critical' | 'warning' | 'info', title: `${i.id} · ${i.type}`, text: `${i.description} → ${i.resolution}` })) }] : []),
  ];

  // 6. Assumptions
  S['sec-assumptions'] = [
    { type: 'p', text: 'Values the PRD does not state are explicit planning assumptions. Change any of them in the conversation (e.g. “set daily active users to 5 million”) and every dependent calculation and decision is recomputed.' },
    { type: 'table', columns: ['ID', 'Assumption', 'Value', 'Scenarios (low / base / high)', 'Confidence', 'Basis', 'Rationale', 'Affects'], rows: m.assumptions.map((a) => [a.id, a.label, `${fmtNum(Number(a.value))}${a.unit ? ' ' + a.unit : ''}`, a.scenarios ? `${fmtNum(a.scenarios.low)} / ${fmtNum(a.scenarios.base)} / ${fmtNum(a.scenarios.high)}` : '—', a.confidence, prov(a.provenance), a.rationale, a.dependentSections.map((s) => SECTION_DEFS.find((d) => d.id === s)?.title ?? s).join(', ')]) },
  ];

  // 7. Capacity
  S['sec-capacity'] = [
    { type: 'p', text: 'All figures are derived deterministically from the assumptions above (base scenario). Formulas are shown so reviewers can audit them.' },
    { type: 'table', columns: ['Metric', 'Value', 'Formula', 'Inputs'], rows: m.capacity.figures.map((f) => [f.label, f.unit === 'bytes' ? fmtBytes(f.value) : `${fmtNum(f.value)} ${f.unit}`, f.formula, f.inputs.map((k) => m.assumptions.find((a) => a.key === k)?.id ?? k).join(', ')]) },
  ];

  // 8. Alternatives
  const weights = projectWeights(reqs, m.assumptions);
  const altSlots = m.decisions.filter((d) => d.alternatives.length > 1 && ['style', 'compute', 'primaryDb', 'messaging', 'realtime', 'regionMode', 'search'].includes(d.slot));
  S['sec-alternatives'] = [
    { type: 'p', text: `Mandatory requirements are evaluated first: any option that fails one is eliminated before weighting. Remaining options are scored 0–100 with project-specific weights: ${Object.entries(weights).map(([k, v]) => `${CRITERION_LABEL[k as keyof typeof CRITERION_LABEL]} ${Math.round(v * 100)}%`).join(', ')}.` },
    ...altSlots.map((d) => ({ type: 'table' as const, caption: `${d.id} · ${d.title}`, columns: ['Option', 'Score', 'Outcome', 'Notes'], rows: d.alternatives.map((a) => [a.label, a.eliminatedBy ? '—' : String(a.total), a.option === d.chosen ? (d.status === 'conflict' ? 'Selected (conflict)' : 'Selected') : a.eliminatedBy ? `Eliminated: ${a.eliminatedBy}` : 'Not selected', a.notes || '']) })),
  ];

  // 9. Recommended architecture
  S['sec-recommended'] = [
    { type: 'p', text: inputs.narratives['sec-recommended'] || `A ${m.style.replace('-', ' ')} on ${T('compute')}: one API deployable with enforced module boundaries, separately scaled background workers${m.stack.realtime ? ' and a real-time connection tier' : ''}. ${T('primaryDb')} is the system of record${m.stack.cache ? `; ${T('cache')} holds ephemeral state` : ''}${m.stack.messaging ? `; ${T('messaging')} decouples side effects from the request path` : ''}.` },
    { type: 'table', columns: ['Concern', 'Choice', 'Decision'], rows: (Object.keys(SLOT_LABEL) as StackSlot[]).filter((s) => m.stack[s]).map((s) => [SLOT_LABEL[s], T(s), D(s)?.id ?? '—']) },
    ...(m.capabilities.length ? [{ type: 'list' as const, items: m.capabilities.map((c) => capabilityText(c, m)) }] : []),
  ];

  // 10. HLD
  S['sec-hld'] = [{ type: 'architecture', caption: 'Interactive component map — click a component to see its requirements and decisions.' }, { type: 'mermaid', code: hldMermaid(m), caption: 'High-level component diagram' }];

  // 11. Components
  S['sec-components'] = [{ type: 'table', columns: ['Component', 'Kind', 'Responsibility', 'Technology', 'Requirements', 'Decisions'], rows: m.components.filter((c) => c.kind !== 'client').map((c) => [c.name, c.kind, c.responsibility, c.tech === 'external' || c.tech === 'client' ? '—' : techName(c.tech), c.requirementIds.join(', ') || '—', c.decisionIds.join(', ') || '—']) }];

  // 12. LLD
  const lld: Block[] = [];
  if (m.components.some((c) => c.id === 'CMP-messages')) lld.push(
    { type: 'p', text: `Sequencing: each conversation has a monotonically increasing seq allocated inside the write transaction (${m.stack.primaryDb === 'cosmos-db' ? 'conditional increment on the conversation document within the conversation partition' : 'UPDATE … RETURNING on the conversation row'}). Clients detect gaps by seq and request a resync; this satisfies ordering without global coordination.` },
    { type: 'code', lang: 'typescript', caption: 'Idempotent send (simplified)', code: `async function sendMessage(cmd: SendMessage): Promise<Ack> {\n  const existing = await messages.findByMessageId(cmd.conversationId, cmd.messageId);\n  if (existing) return { seq: existing.seq, duplicate: true };          // client retry\n  return db.transaction(cmd.conversationId, async (tx) => {\n    await membership.assertActive(tx, cmd.conversationId, cmd.senderId); // removed members cannot post\n    const seq = await tx.nextSeq(cmd.conversationId);\n    await tx.insertMessage({ ...cmd, seq });\n    await tx.enqueueOutbox('message.created', { conversationId: cmd.conversationId, seq });${hasCap('message-replay') ? `\n    await tx.appendEvent(cmd.conversationId, 'created', cmd.messageId);   // replay log` : ''}\n    return { seq };                                                         // ack only after commit\n  });\n}` },
  );
  if (m.components.some((c) => c.id === 'CMP-inventory')) lld.push(
    { type: 'p', text: 'Inventory reservation uses SELECT … FOR UPDATE on the (sku, location) rows sorted by key to avoid deadlocks, a CHECK (reserved ≤ on_hand) constraint as the last line of defence against overselling, and a reaper job that releases expired holds every minute.' },
    { type: 'code', lang: 'sql', caption: 'Reservation transaction', code: `BEGIN;\nSELECT sku, on_hand, reserved FROM inventory_item\n WHERE (sku, location_id) IN (...) ORDER BY sku FOR UPDATE;\n-- application verifies on_hand - reserved >= qty for every line\nUPDATE inventory_item SET reserved = reserved + $qty, version = version + 1\n WHERE sku = $sku AND location_id = $loc;\nINSERT INTO reservation (reservation_id, order_id, sku, qty, status, expires_at)\nVALUES ($id, $order, $sku, $qty, 'held', now() + interval '15 minutes');\nINSERT INTO outbox_event (...) VALUES (... 'InventoryReserved' ...);\nCOMMIT;` },
  );
  if (m.components.some((c) => c.id === 'CMP-orders')) lld.push({ type: 'code', lang: 'text', caption: 'Order state machine (guarded transitions)', code: 'placed ──pay──▶ paid ──allocate──▶ allocated ──ship──▶ shipped ──deliver──▶ delivered\n  │               │                     │                                        │\n  └──cancel──▶ cancelled ◀──cancel──────┘                                        └──return──▶ returned\n(shipped requires payment.status = captured — BR rule enforced in transition guard)' });
  lld.push({ type: 'list', items: [
    'Every mutating endpoint accepts a client-generated idempotency key; responses are replayed for duplicates.',
    `Timeouts: ${m.slo.latencyP99Ms <= 400 ? '250 ms' : '1 s'} for synchronous downstream calls, with retries (jittered exponential back-off, max 3) only for idempotent operations.`,
    'Circuit breakers on every external integration; requests fail fast to a degraded response when open.',
    'Errors follow RFC 9457 problem details with a correlation ID.',
  ] });
  S['sec-lld'] = lld;

  // 13. Database
  const dbT = TECH.get(m.stack.primaryDb || '');
  S['sec-database'] = [
    { type: 'p', text: `${T('primaryDb')} — ${dbT?.summary ?? ''} ${D('primaryDb')?.decision ?? ''}` },
    { type: 'table', columns: ['Entity', 'Owner', 'Partition / key', 'Retention', 'Indexes'], rows: m.entities.map((e) => [e.name, m.components.find((c) => c.id === e.componentId)?.name ?? '—', e.partitionKey ?? e.fields.filter((f) => f.key?.includes('pk')).map((f) => f.name).join(', '), e.retention ?? 'Lifetime of parent', (e.indexes ?? []).join('; ') || '—']) },
    { type: 'list', items: [
      `Backups: ${dbT?.caps.includes('pitr') ? 'continuous backup with point-in-time restore' : 'scheduled snapshots'}; restore tested monthly against RPO ${m.slo.rpoMinutes} min.`,
      m.regionMode !== 'single' ? `Replication: asynchronous to ${m.regions[1]}; replication lag alert at ${Math.max(1, Math.round(m.slo.rpoMinutes * 60 * 0.5))} s (50% of RPO).` : 'Replication: zone-redundant within region; geo-redundant backups.',
      m.stack.objectStore ? `Objects in ${T('objectStore')} with lifecycle tiering${hasCap('tamper-evident-audit') ? ' and immutability (WORM) for audit archives' : ''}.` : 'No object storage required.',
      `Retention enforcement: ${m.assumptions.find((a) => a.key === 'retentionDays')?.value ?? '—'} days via ${m.stack.primaryDb === 'cosmos-db' || m.stack.primaryDb === 'aws-dynamodb' ? 'TTL' : 'scheduled purge jobs'} with deletion audit records.`,
    ] },
  ];

  // 14. ERD
  S['sec-erd'] = [{ type: 'mermaid', code: erdMermaid(m.entities), caption: 'Logical data model' }];

  // 15. API
  S['sec-api'] = [
    { type: 'table', columns: ['Method', 'Path', 'Purpose', 'Idempotent', 'Auth', 'Requirements'], rows: m.apis.map((a) => [a.method, a.path, a.summary, a.idempotent ? 'Yes' : 'No', a.auth, a.requirementIds.join(', ')]) },
    ...m.apis.filter((a) => a.request || a.response).slice(0, 4).map((a) => ({ type: 'code' as const, lang: 'http', caption: `${a.method} ${a.path}`, code: `${a.method} ${a.path}\n${a.request ? `Request:  ${a.request}\n` : ''}${a.response ? `Response: ${a.response}` : ''}` })),
  ];

  // 16. Data flows
  S['sec-dataflow'] = m.flows.flatMap((f) => [{ type: 'mermaid' as const, code: sequenceMermaid(f), caption: `${f.name}${f.requirementIds.length ? ` — ${f.requirementIds.join(', ')}` : ''}` }]);

  // 17. Infrastructure
  S['sec-infrastructure'] = [
    { type: 'mermaid', code: deploymentMermaid(m), caption: 'Deployment topology' },
    { type: 'list', items: [
      `Regions: ${m.regions.join(' (primary), ')}${m.regions.length > 1 ? ' (standby)' : ''} — ${D('regionMode')?.decision}`,
      'Network: one private network per environment and region; data services reachable only through private endpoints; no public database endpoints.',
      `Ingress: ${T('cdn')} with WAF managed rules, bot protection and per-client rate limits; TLS 1.2+ end to end.`,
      'Egress: through NAT/firewall with allow-listed destinations (identity provider, push providers, payment and 3PL APIs).',
      `Environments: dev, staging and production in separate ${m.cloud === 'aws' ? 'AWS accounts' : m.cloud === 'azure' ? 'subscriptions' : 'projects'}, identical topology, staging at reduced scale.`,
      `DNS & certificates: managed DNS zones with automated certificate issuance/renewal; health-probe based failover at the edge.`,
    ] },
  ];

  // 18. IaC
  S['sec-iac'] = [
    { type: 'p', text: `${T('iac')} — ${D('iac')?.decision}` },
    { type: 'code', lang: 'text', caption: 'Repository layout', code: `infra/\n  modules/          # network, ${m.stack.primaryDb ? 'database, ' : ''}${m.stack.messaging ? 'messaging, ' : ''}${m.stack.cache ? 'cache, ' : ''}compute, observability, identity\n  envs/\n    dev/  staging/  prod-${m.regions[0].toLowerCase().replace(/\s+/g, '')}/${m.regions[1] ? `  prod-${m.regions[1].toLowerCase().replace(/\s+/g, '')}/` : ''}\n  policies/         # policy-as-code (tagging, encryption, public access)` },
    { type: 'list', items: ['Remote state per environment with locking and encryption; state access restricted to the CI identity.', 'Plan on pull request, apply only from the main branch through the pipeline with approval for production.', 'Module versioning with semantic tags; provider versions pinned.', 'Drift detection scheduled nightly; drift raises a ticket.'] },
  ];

  // 19. SCM
  S['sec-scm'] = [
    { type: 'p', text: `${T('scm')} — ${D('scm')?.decision}` },
    { type: 'list', items: ['Repositories: application (mono-repo for the modular API + workers), infrastructure, and shared pipeline library.', 'Trunk-based development with short-lived branches; main is always releasable.', 'Pull requests require 2 approvals, passing checks and CODEOWNERS approval for owned paths; force-push to main disabled.', 'Conventional commits drive changelog generation; Jira keys in branch names and commits for traceability.'] },
  ];

  // 20. CI/CD
  S['sec-cicd'] = [
    { type: 'mermaid', code: cicdMermaid(m), caption: `${T('ci')} delivery pipeline` },
    { type: 'list', items: [
      `${D('ci')?.decision}`,
      `Zero-downtime: ${m.slo.availability >= 99.95 ? 'canary releases with automatic rollback on SLO burn' : 'blue/green deployments'}; database migrations are expand/contract and run before traffic shift.`,
      m.stack.itsm ? `Production deployments create and reference a ${T('itsm')} change record; standard changes pre-approved for low-risk releases.` : 'Production deployments require a manual approval in the pipeline.',
      'Artifacts: immutable, signed container images with SBOM; promotion by digest between environments.',
    ] },
  ];

  // 21. Security
  S['sec-security'] = [
    { type: 'table', columns: ['Threat (STRIDE)', 'Asset / entry point', 'Mitigation', 'Requirements'], rows: threats(m, reqs) },
    { type: 'list', items: [`Identity: ${T('identity')}; ${D('identity')?.decision}`, `Secrets & keys: ${T('secrets')}; workload identities, no static credentials in code or pipelines.`, 'Encryption: TLS 1.2+ in transit; provider-managed keys at rest (customer-managed keys where compliance requires).', 'Audit: security-relevant actions logged with actor, target and correlation ID; logs immutable for their retention period.'] },
  ];

  // 22. Scalability
  S['sec-scalability'] = [
    { type: 'table', columns: ['Tier', 'Scaling mechanism', 'Design load', 'Headroom notes'], rows: m.decisions.filter((d) => ['compute', 'primaryDb', 'messaging', 'realtime', 'cache', 'search'].includes(d.slot)).map((d) => [SLOT_LABEL[d.slot as StackSlot], techName(d.chosen), d.context.match(/Load: ([^.]+)\./)?.[1] ?? '—', d.alternatives.find((a) => a.option === d.chosen)?.notes || '—']) },
    { type: 'list', items: [`Latency budget (${m.slo.latencyP99Ms} ms): edge ≤ 20 ms, API ≤ ${Math.round(m.slo.latencyP99Ms * 0.4)} ms, data ≤ ${Math.round(m.slo.latencyP99Ms * 0.3)} ms, remainder for network/fan-out.`, 'Load tests at base, high and event/flash scenarios before launch; autoscaling limits set to high scenario + 30%.', 'Back-pressure: bounded queues and load shedding of non-critical work (typing, presence, analytics) before critical writes.'] },
  ];

  // 23. Reliability
  S['sec-reliability'] = [
    { type: 'table', columns: ['Failure mode', 'Detection', 'Response', 'Recovery objective'], rows: failureModes(m) },
    { type: 'p', text: `${D('regionMode')?.decision} ${D('regionMode')?.consequences.join(' ')}` },
  ];

  // 24. Telemetry
  S['sec-telemetry'] = [
    { type: 'list', items: [
      `Instrumentation: ${T('tracing')} SDKs in every module and worker; W3C trace context propagated through HTTP and ${m.stack.messaging ? T('messaging') + ' message headers' : 'async calls'}.`,
      `Backend: ${T('observability')}; dashboards in ${T('dashboards')}.`,
      'Structured JSON logs with trace_id, span_id, correlation_id, tenant/member pseudonymous IDs; no message bodies, card data or raw PII.',
      `Business metrics: ${m.domain === 'chat' ? 'messages sent/delivered, delivery latency histogram, push success rate, active connections' : m.domain === 'commerce' ? 'orders placed/paid/shipped, checkout latency, reservation expiries, oversell guard trips, payment failures' : 'requests, errors, latency'}.`,
      'Retention: 15 days hot logs, 13 months metrics, 7 days traces (sampled, 100% of errors).',
    ] },
  ];

  // 25. Monitoring & incident
  S['sec-monitoring'] = [
    { type: 'table', columns: ['SLO / alert', 'Indicator', 'Threshold', 'Route'], rows: [
      [`Availability ${m.slo.availability}%`, 'Successful requests / valid requests (30-day)', 'Burn rate 14.4× over 1 h and 6× over 6 h', m.stack.incident ? `${T('incident')} — page` : 'Email'],
      [`Latency ${m.slo.latencyP99Ms} ms`, 'p99 / p95 latency of critical endpoint', 'Above objective for 10 min', m.stack.incident ? `${T('incident')} — page` : 'Email'],
      ...(m.stack.messaging ? [['Async backlog', 'Oldest message age / DLQ depth', 'Age > 60 s or DLQ > 0 for 5 min', m.stack.incident ? `${T('incident')} — high urgency` : 'Ticket']] : []),
      ...(m.regionMode !== 'single' ? [['Replication lag', 'Primary → standby lag', `> ${Math.max(1, Math.round(m.slo.rpoMinutes * 30))} s`, m.stack.incident ? `${T('incident')} — page` : 'Ticket']] : []),
      ['Saturation', 'CPU, memory, connection pool, DB throughput', '> 80% for 15 min', 'Ticket'],
    ] },
    { type: 'list', items: [m.stack.incident ? `${T('incident')}: primary/secondary on-call rotation, escalation to engineering manager after 15 min, severity SEV1–SEV4 definitions.` : 'Business-hours support only.', m.stack.itsm ? `${T('itsm')}: incident records linked from pages; post-incident reviews tracked as problems.` : 'Incidents tracked in Jira; post-incident reviews within 5 business days.'] },
  ];

  // 26. Testing
  S['sec-testing'] = [{ type: 'table', columns: ['Level', 'Scope', 'Gate'], rows: [
    ['Unit', 'Domain modules, state machines, validators', 'PR — ≥ 80% line coverage on domain modules'],
    ['Integration', `Module ↔ ${T('primaryDb')}${m.stack.messaging ? `, ${T('messaging')}` : ''} using ephemeral containers`, 'PR'],
    ['Contract', 'API schemas and event schemas (consumer-driven)', 'PR'],
    ['End-to-end', 'Critical journeys in staging', 'Pre-production'],
    ['Performance / load', `Base, high and ${m.domain === 'chat' ? 'event-night' : m.domain === 'commerce' ? 'flash-sale' : 'peak'} scenarios`, 'Release candidate'],
    ['Security', 'SAST, SCA, DAST, IaC scanning, pen-test before launch', 'PR + quarterly'],
    ['Resilience', 'Dependency failure injection, failover game day', 'Quarterly'],
    ['UAT', 'Product and operations sign-off', 'Launch'],
  ] }];

  // 27. Runbooks
  S['sec-runbooks'] = [{ type: 'list', items: [
    'Deploy, rollback and roll-forward procedures, including migration reversal policy.',
    m.regionMode !== 'single' ? `Regional failover to ${m.regions[1]} and fail-back.` : 'Region rebuild from IaC and geo-redundant backups.',
    'Database point-in-time restore and data reconciliation after restore.',
    ...(m.stack.messaging ? ['DLQ triage, replay and purge.'] : []),
    ...(m.stack.realtime ? ['Reconnect-storm mitigation and connection draining.'] : []),
    ...(m.components.some((c) => c.id === 'CMP-payments') ? ['Payment provider outage: queue captures, communicate, reconcile.'] : []),
    'Secret and certificate rotation.',
    'Capacity review (monthly) and cost review (monthly).',
  ] }];

  // 28. Cost
  S['sec-cost'] = [
    { type: 'table', columns: ['Line item', 'Technology', 'Monthly (low – high)', 'Basis'], rows: [...m.cost.map((c) => [c.item, c.tech, `${fmtUsd(c.monthlyUsd.low)} – ${fmtUsd(c.monthlyUsd.high)}`, c.basis]), ['Total', '', `${fmtUsd(costTotal.low)} – ${fmtUsd(costTotal.high)}`, budget ? `Budget ${fmtUsd(budget)}/month` : '']] },
    { type: 'callout', tone: 'assumption', title: 'Indicative estimate', text: `Planning ranges use explicit unit-price assumptions (e.g. ${UNIT_PRICES.vcpuMonth.label}: $${UNIT_PRICES.vcpuMonth.low}–$${UNIT_PRICES.vcpuMonth.high}). Validate with the provider’s pricing calculator; excludes support plans, licences and data transfer beyond stated basis.` },
  ];

  // 29. ADRs
  S['sec-adr'] = m.decisions.map((d) => ({ type: 'details' as const, summary: `${d.id} · ${d.title}: ${techName(d.chosen) === d.chosen ? d.alternatives.find((a) => a.option === d.chosen)?.label ?? d.chosen : techName(d.chosen)}${d.status === 'pinned' ? ' (pinned)' : d.status === 'conflict' ? ' (CONFLICT)' : ''}`, blocks: [
    { type: 'kv', items: [{ k: 'Status', v: d.status }, { k: 'Requirements', v: d.requirementIds.join(', ') || '—' }, { k: 'Assumptions', v: d.assumptionIds.join(', ') || '—' }] },
    { type: 'p', text: `Context: ${d.context}` },
    { type: 'p', text: `Decision: ${d.decision}` },
    ...(d.conflict ? [{ type: 'callout' as const, tone: 'critical' as const, title: 'Conflict', text: d.conflict }] : []),
    { type: 'list', items: d.consequences.length ? d.consequences : ['—'] },
  ] }));

  // 30. Risks
  S['sec-risks'] = [
    { type: 'table', columns: ['ID', 'Risk', 'Severity', 'Mitigation', 'Refs'], rows: m.risks.map((r) => [r.id, `${r.title}: ${r.description}`, r.severity, r.mitigation, r.refs.join(', ')]) },
    { type: 'list', items: issues.filter((i) => i.type !== 'missing').map((i) => `${i.id}: ${i.description} Provisional approach: ${i.resolution}`).concat(m.assumptions.filter((a) => a.confidence === 'low').map((a) => `Confirm ${a.label.toLowerCase()} (${a.id}).`)) },
  ];

  // 31. Traceability
  S['sec-traceability'] = [{ type: 'table', columns: ['Requirement', 'Components', 'Decisions', 'Status'], rows: reqs.filter((r) => r.kind !== 'objective' && r.kind !== 'preference').map((r) => {
    const cs = m.components.filter((c) => c.requirementIds.includes(r.id));
    const ds = m.decisions.filter((d) => d.requirementIds.includes(r.id));
    return [r.id, cs.map((c) => c.name).join(', ') || '—', ds.map((d) => d.id).join(', ') || '—', cs.length || ds.length ? 'Addressed in design' : 'No design element — review'];
  }) }];

  // 32. Readiness
  S['sec-readiness'] = [{ type: 'list', items: [
    `SLOs defined and alerting verified (availability ${m.slo.availability}%, latency ${m.slo.latencyP99Ms} ms).`,
    'Dashboards for golden signals and business metrics reviewed by on-call.',
    `On-call rotation staffed${m.stack.incident ? ` in ${T('incident')}` : ''}; escalation tested.`,
    'Runbooks reviewed and exercised (deploy, rollback, restore, failover).',
    `Load test passed at ${m.domain === 'chat' ? 'event-night' : m.domain === 'commerce' ? 'flash-sale' : 'peak'} scenario + 30%.`,
    'Security review, pen-test findings resolved or risk-accepted.',
    `Backup restore verified within RPO ${m.slo.rpoMinutes} min / RTO ${m.slo.rtoMinutes} min.`,
    ...(m.regionMode !== 'single' ? ['Regional failover game day completed.'] : []),
    'Cost alerts at 80% and 100% of budget configured.',
    'Rollback verified in staging for the release candidate.',
  ] }];

  return SECTION_DEFS.map((def, i) => {
    const blocks = S[def.id] ?? [];
    const hash = stableHash(blocks);
    const manual = inputs.manualEdits[def.id];
    return { id: def.id, number: i + 1, title: def.title, group: def.group, blocks, hash, manual: manual ? { ...manual, stale: manual.baseHash !== hash } : undefined };
  });
}

function objectiveImplication(r: Requirement, m: ArchitectureModel): string {
  const t = r.statement.toLowerCase();
  if (/oversell/.test(t)) return 'ACID reservations with row locks and a CHECK constraint (see ADR-005, LLD).';
  if (/reconcil/.test(t)) return 'Daily reconciliation job against provider reports; exceptions queue.';
  if (/flash|outage/.test(t)) return 'Autoscaling to flash-sale scenario; load-shedding of non-critical reads.';
  if (/engagement/.test(t)) return 'Low-latency delivery and push notifications; engagement metrics instrumented.';
  if (/cost|reduc/.test(t)) return 'Replace legacy pathway; cost tracked in monthly review.';
  if (/launch|nationwide|single release/.test(t)) return `Capacity sized for full launch on day one (${m.regions.join(', ')}).`;
  return 'Tracked as a business metric in dashboards.';
}

function capabilityText(c: string, m: ArchitectureModel): string {
  const map: Record<string, string> = {
    'message-replay': `Message replay: conversation events are retained in ${techName(m.stack.messaging)} and an event table keyed by (conversation_id, offset); consumers and clients can replay from any retained offset.`,
    'idempotent-writes': 'Idempotent writes: Idempotency-Key header persisted with the response for 7 days.',
    'transactional-outbox': `Transactional outbox: domain events written in the same transaction and relayed to ${techName(m.stack.messaging)}.`,
    'per-partition-ordering': 'Per-conversation ordering via sequence numbers allocated in the write transaction.',
    'rate-limiting': 'Rate limiting at edge (per IP) and application (per member, token bucket in cache).',
    'data-subject-erasure': 'GDPR erasure workflow across database, object storage, search and analytics exports.',
    'tamper-evident-audit': 'Tamper-evident audit: hash-chained records archived to immutable storage.',
    'regional-failover': `Regional failover from ${m.regions[0]} to ${m.regions[1]} (${m.regionMode}).`,
  };
  return map[c] ?? c;
}

function threats(m: ArchitectureModel, reqs: Requirement[]): string[][] {
  const rows: string[][] = [
    ['Spoofing', 'API and real-time endpoints', `OIDC tokens validated (issuer, audience, expiry); ${m.stack.realtime ? 'WebSocket tokens short-lived and re-validated on reconnect' : 'mTLS for service-to-service where applicable'}`, reqs.filter((r) => r.tags.includes('sso')).map((r) => r.id).join(', ')],
    ['Tampering', 'Data at rest and in transit', 'TLS 1.2+, encryption at rest, integrity checks on webhooks (signatures/HMAC)', reqs.filter((r) => r.tags.includes('encryption') || r.tags.includes('webhooks')).map((r) => r.id).join(', ')],
    ['Repudiation', 'Privileged actions', 'Append-only audit logs with actor and correlation ID', reqs.filter((r) => r.tags.includes('audit')).map((r) => r.id).join(', ')],
    ['Information disclosure', 'PII and content', 'Authorization checked per resource (membership/ownership); PII masked in logs; least-privilege data access', reqs.filter((r) => ['gdpr', 'data-residency', 'pci'].some((t) => r.tags.includes(t))).map((r) => r.id).join(', ')],
    ['Denial of service', 'Public endpoints', 'WAF, edge rate limits, per-user token buckets, autoscaling caps, load shedding', reqs.filter((r) => r.tags.includes('rate-limit') || r.tags.includes('spike')).map((r) => r.id).join(', ')],
    ['Elevation of privilege', 'Admin/moderator/agent roles', 'RBAC claims from IdP, separate admin surfaces, access reviews quarterly', reqs.filter((r) => r.tags.includes('rbac') || r.tags.includes('moderation')).map((r) => r.id).join(', ')],
  ];
  if (m.components.some((c) => c.id === 'CMP-media')) rows.push(['Malicious upload', 'Attachments', 'Type/size validation, malware scanning before availability, signed URLs with short expiry', reqs.filter((r) => r.tags.includes('media')).map((r) => r.id).join(', ')]);
  if (m.components.some((c) => c.id === 'CMP-payments')) rows.push(['PCI scope', 'Payment flows', 'Hosted payment elements; tokens only; no PAN in logs, traces or storage', reqs.filter((r) => r.tags.includes('pci')).map((r) => r.id).join(', ')]);
  return rows.map((r) => r.map((c) => c || '—'));
}

function failureModes(m: ArchitectureModel): string[][] {
  const rows: string[][] = [
    ['Application instance crash', 'Health probes', 'Restart; traffic drained to healthy instances', 'Seconds'],
    ['Availability zone loss', 'Zone health', 'Zone-redundant compute and data', 'Minutes, no data loss'],
    [`${techName(m.stack.primaryDb)} primary failure`, 'Failover events, error-rate SLO', 'Automatic HA failover; clients retry idempotent operations', `RPO ${m.slo.rpoMinutes} min`],
    ['Region loss', 'Synthetic probes from outside region', m.regionMode === 'single' ? 'Rebuild from IaC; restore geo-backups' : `Promote ${m.regions[1]}; edge traffic shift (runbook)`, `RTO ${m.slo.rtoMinutes} min`],
  ];
  if (m.stack.messaging) rows.push(['Consumer poison message', 'DLQ depth alert', 'Dead-letter after N retries; triage runbook; replay after fix', 'No loss']);
  if (m.stack.realtime) rows.push(['Reconnect storm', 'Connection rate spike', 'Jittered client back-off, admission control, gap resync by seq', 'Minutes']);
  if (m.components.some((c) => c.id === 'CMP-notifications')) rows.push(['Push provider outage', 'Provider error rate', 'Circuit breaker; messages remain available in-app; retries with TTL', 'Degraded']);
  if (m.components.some((c) => c.id === 'CMP-payments')) rows.push(['Payment provider outage', 'Provider error rate', 'Circuit breaker; checkout returns retryable error; reservations held until expiry', 'Degraded']);
  return rows;
}

export function sectionTitle(id: string): string {
  return SECTION_DEFS.find((s) => s.id === id)?.title ?? id;
}

export function sectionsToMarkdown(sections: DesignSection[]): string {
  const out: string[] = [];
  const blockMd = (b: Block): string => {
    switch (b.type) {
      case 'p': return b.text;
      case 'list': return b.items.map((x, i) => `${b.ordered ? `${i + 1}.` : '-'} ${x}`).join('\n');
      case 'table': return `${b.caption ? `**${b.caption}**\n\n` : ''}| ${b.columns.join(' | ')} |\n| ${b.columns.map(() => '---').join(' | ')} |\n${b.rows.map((r) => `| ${r.map((c) => String(c).replace(/\|/g, '\\|').replace(/\n/g, ' ')).join(' | ')} |`).join('\n')}`;
      case 'code': return `${b.caption ? `*${b.caption}*\n` : ''}\`\`\`${b.lang}\n${b.code}\n\`\`\``;
      case 'mermaid': return `${b.caption ? `*${b.caption}*\n` : ''}\`\`\`mermaid\n${b.code}\n\`\`\``;
      case 'callout': return `> **${b.title}** — ${b.text}`;
      case 'architecture': return '';
      case 'kv': return b.items.map((i) => `- **${i.k}:** ${i.v}${i.prov ? ` _(${i.prov})_` : ''}`).join('\n');
      case 'details': return `**${b.summary}**\n\n${b.blocks.map(blockMd).join('\n\n')}`;
    }
  };
  for (const s of sections) {
    out.push(`## ${s.number}. ${s.title}`);
    if (s.manual) out.push(`> _Manually edited section_\n\n${s.manual.text}`);
    else out.push(s.blocks.map(blockMd).filter(Boolean).join('\n\n'));
  }
  return out.join('\n\n');
}

export { round, uniq, adrId };
