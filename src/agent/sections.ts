import type { Block } from '../core/types';
import { formatQuantity } from './capacity';
import type { ComponentKind, DesignState, Diagram, Section, SectionSource } from './schemas';

/**
 * The 36-section design document. Each section declares:
 *  - source: llm (written by the model from the structured state), deterministic (rendered from state),
 *            or hybrid (deterministic tables/diagrams + model-written narrative);
 *  - deps: the state facets it depends on, used for dependency-aware regeneration after a change.
 */

export type Facet =
  | 'analysis'
  | 'requirements'
  | 'assumptions'
  | 'capacity'
  | 'constraints'
  | 'platform'
  | 'style'
  | 'topology'
  | 'entities'
  | 'workflows'
  | 'deployment'
  | `components:${ComponentKind | '*'}`
  | `decisions:${string}`
  | `constraint:${string}`;

export interface SectionDef {
  id: string;
  title: string;
  group: Section['group'];
  source: SectionSource;
  deps: Facet[];
  /** Guidance for the writer (what a principal architect would cover). */
  brief?: string;
}

export const SECTION_DEFS: SectionDef[] = [
  { id: 'executive-summary', title: 'Executive Summary', group: 'Overview', source: 'llm', deps: ['analysis', 'platform', 'style', 'components:*', 'decisions:*', 'capacity'], brief: 'What is being built, for whom, the recommended architecture in one paragraph, key decisions, headline capacity figures (cite them as assumption-derived), top risks. 150-220 words.' },
  { id: 'business-objectives', title: 'Business Objectives', group: 'Overview', source: 'deterministic', deps: ['analysis'] },
  { id: 'scope', title: 'Scope and Non-Goals', group: 'Overview', source: 'deterministic', deps: ['analysis'] },
  { id: 'functional-requirements', title: 'Functional Requirements', group: 'Requirements', source: 'deterministic', deps: ['requirements'] },
  { id: 'non-functional-requirements', title: 'Non-Functional Requirements', group: 'Requirements', source: 'deterministic', deps: ['requirements'] },
  { id: 'assumptions-constraints', title: 'Assumptions and Constraints', group: 'Requirements', source: 'deterministic', deps: ['assumptions', 'constraints', 'requirements', 'analysis'] },
  { id: 'capacity', title: 'Capacity and Traffic Estimation', group: 'Requirements', source: 'deterministic', deps: ['assumptions', 'capacity'] },
  { id: 'high-level-architecture', title: 'High-Level Architecture', group: 'Architecture', source: 'hybrid', deps: ['platform', 'style', 'topology', 'components:*'], brief: 'Explain the overall shape: tiers, request path, async path, why this style is the simplest sufficient option for the requirements. Reference components by name.' },
  { id: 'low-level-design', title: 'Low-Level Component Design', group: 'Architecture', source: 'deterministic', deps: ['components:*', 'topology'] },
  { id: 'service-responsibilities', title: 'Service Responsibilities', group: 'Architecture', source: 'deterministic', deps: ['components:*'] },
  { id: 'api-design', title: 'API Design and Contracts', group: 'Data & APIs', source: 'llm', deps: ['components:gateway', 'components:service', 'workflows', 'requirements', 'decisions:api'], brief: 'API style and why; a table of the main endpoints/messages (method, path or channel, purpose, auth); versioning, pagination, error model, idempotency keys, rate limits.' },
  { id: 'data-model', title: 'Database and Data Model Design', group: 'Data & APIs', source: 'hybrid', deps: ['entities', 'components:datastore', 'decisions:database'], brief: 'Why the chosen stores fit the access patterns; ownership per service; schema evolution; retention.' },
  { id: 'partitioning-indexing', title: 'Data Partitioning and Indexing', group: 'Data & APIs', source: 'llm', deps: ['entities', 'components:datastore', 'components:search', 'capacity', 'decisions:database'], brief: 'Partition/shard keys per entity with the access pattern they serve, hot-partition risks, secondary indexes, growth from the capacity figures.' },
  { id: 'data-flows', title: 'End-to-End Data Flows', group: 'Data & APIs', source: 'deterministic', deps: ['workflows', 'components:*'] },
  { id: 'messaging', title: 'Messaging and Event Processing', group: 'Data & APIs', source: 'llm', deps: ['components:queue', 'components:stream', 'components:worker', 'decisions:messaging', 'capacity'], brief: 'Queues/topics, producers/consumers, delivery semantics, ordering, retries, dead-lettering, back-pressure. If there is no asynchronous messaging, mark not applicable with the reason.' },
  { id: 'caching', title: 'Caching Strategy', group: 'Data & APIs', source: 'llm', deps: ['components:cache', 'decisions:cache', 'capacity'], brief: 'What is cached where, TTLs, invalidation, consistency impact, cache failure behaviour.' },
  { id: 'authn-authz', title: 'Authentication and Authorization', group: 'Platform', source: 'llm', deps: ['components:identity', 'components:gateway', 'decisions:identity', 'requirements'], brief: 'Identity provider, token flow, service-to-service auth, authorization model (roles/scopes/tenancy), session handling.' },
  { id: 'security-privacy', title: 'Security and Privacy', group: 'Platform', source: 'llm', deps: ['requirements', 'components:secrets', 'components:*', 'constraint:security', 'platform'], brief: 'Threats, encryption in transit/at rest, key and secret management, data classification and privacy obligations stated in the PRD, auditing.' },
  { id: 'cloud-infrastructure', title: 'Cloud Infrastructure', group: 'Platform', source: 'hybrid', deps: ['platform', 'components:*', 'deployment', 'constraint:cloud', 'constraint:compute'], brief: 'Provider and regions, compute/hosting per component and why, managed services used, environments.' },
  { id: 'networking', title: 'Networking and Connectivity', group: 'Platform', source: 'llm', deps: ['platform', 'components:edge', 'components:gateway', 'deployment'], brief: 'Ingress, DNS, CDN/WAF, private networking, service connectivity, egress to external systems, cross-region links.' },
  { id: 'scalability', title: 'Scalability Strategy', group: 'Platform', source: 'llm', deps: ['capacity', 'components:*', 'platform'], brief: 'How each tier scales against the computed capacity figures; bottlenecks and their limits; autoscaling signals.' },
  { id: 'reliability', title: 'Reliability and Fault Tolerance', group: 'Operations', source: 'hybrid', deps: ['platform', 'components:*', 'requirements'], brief: 'Redundancy, failure modes per critical component, timeouts/retries/circuit breakers, degradation behaviour.' },
  { id: 'consistency-idempotency', title: 'Data Consistency and Idempotency', group: 'Data & APIs', source: 'llm', deps: ['entities', 'components:datastore', 'components:queue', 'components:stream', 'workflows'], brief: 'Consistency model per data set, transactions/outbox/sagas where needed, idempotency keys, deduplication, ordering guarantees.' },
  { id: 'backup-dr', title: 'Backup and Disaster Recovery', group: 'Operations', source: 'llm', deps: ['platform', 'components:datastore', 'components:storage', 'requirements'], brief: 'RPO/RTO (from the PRD or labelled assumptions), backup mechanisms per store, restore testing, regional failover.' },
  { id: 'cicd', title: 'CI/CD and Deployment Strategy', group: 'Operations', source: 'llm', deps: ['constraint:ci', 'constraint:scm', 'platform', 'components:service', 'components:worker', 'deployment'], brief: 'Source control and pipeline tooling (respect constraints), build/test stages, artefacts, deployment strategy (blue-green/canary), rollback, environments.' },
  { id: 'iac', title: 'Infrastructure as Code Strategy', group: 'Operations', source: 'llm', deps: ['constraint:iac', 'platform', 'components:*'], brief: 'IaC tool (respect constraints), module structure, state management, environments, policy checks, drift detection.' },
  { id: 'observability', title: 'Logging, Metrics and Distributed Tracing', group: 'Operations', source: 'llm', deps: ['constraint:observability', 'components:observability', 'components:*', 'platform'], brief: 'Tooling (respect constraints), structured logs, key metrics per component, trace propagation, retention, PII handling in telemetry.' },
  { id: 'monitoring-alerting', title: 'Monitoring and Alerting', group: 'Operations', source: 'llm', deps: ['constraint:observability', 'constraint:incident', 'components:*', 'requirements'], brief: 'Dashboards and alert conditions tied to SLOs and critical components, paging vs ticket routing.' },
  { id: 'slo', title: 'SLI, SLO and SLA Considerations', group: 'Operations', source: 'llm', deps: ['requirements', 'capacity'], brief: 'SLIs with measurement method, SLO targets (from PRD or labelled proposals), error budgets, any external SLA implications.' },
  { id: 'incident-management', title: 'Incident Management and Operational Readiness', group: 'Operations', source: 'llm', deps: ['constraint:incident', 'constraint:itsm', 'components:*'], brief: 'On-call, escalation, runbooks, change management, readiness checklist before launch.' },
  { id: 'testing', title: 'Testing and Validation Strategy', group: 'Governance', source: 'llm', deps: ['requirements', 'components:*', 'capacity'], brief: 'Unit/contract/integration/e2e, load tests against the capacity figures, resilience/chaos tests, security testing, data migration tests.' },
  { id: 'cost', title: 'Cost Considerations', group: 'Governance', source: 'llm', deps: ['platform', 'components:*', 'capacity'], brief: 'Main cost drivers per component and how they scale with the capacity assumptions; cost levers. Do NOT state prices or totals unless given in the PRD; say figures must be validated with the provider pricing calculator.' },
  { id: 'adrs', title: 'Architecture Decision Records', group: 'Governance', source: 'deterministic', deps: ['decisions:*'] },
  { id: 'tradeoffs', title: 'Engineering Trade-offs', group: 'Governance', source: 'llm', deps: ['decisions:*', 'style', 'platform'], brief: 'The main trade-offs accepted (with what was given up and why), as a table: trade-off | chosen | given up | why acceptable.' },
  { id: 'risks', title: 'Technical Risks and Limitations', group: 'Governance', source: 'llm', deps: ['decisions:*', 'assumptions', 'components:*', 'analysis'], brief: 'Risk table: ID (RSK-001…) | risk | likelihood | impact | mitigation. Include risks from low-confidence assumptions and PRD issues.' },
  { id: 'traceability', title: 'Requirements Traceability', group: 'Governance', source: 'deterministic', deps: ['requirements', 'components:*', 'decisions:*'] },
];

export const SECTION_BY_ID = new Map(SECTION_DEFS.map((d, i) => [d.id, { ...d, number: i + 1 }]));
export const LLM_SECTION_IDS = SECTION_DEFS.filter((d) => d.source !== 'deterministic' && d.brief).map((d) => d.id);

/** Initial-generation batches: related sections share context so each request stays small. */
export const WRITER_BATCHES: string[][] = [
  ['executive-summary', 'high-level-architecture', 'cloud-infrastructure', 'networking', 'scalability'],
  ['api-design', 'data-model', 'partitioning-indexing', 'consistency-idempotency', 'caching'],
  ['messaging', 'reliability', 'backup-dr', 'security-privacy', 'authn-authz'],
  ['cicd', 'iac', 'observability', 'monitoring-alerting', 'slo'],
  ['incident-management', 'testing', 'cost', 'tradeoffs', 'risks'],
];

// ───────────────────────── Deterministic rendering ─────────────────────────

const cite = (ids: string[]) => (ids.length ? ids.map((p) => `¶${p}`).join(', ') : '—');
const PROV: Record<string, string> = { prd: 'PRD', user: 'User', assumption: 'Assumption', recommendation: 'AI recommendation' };

function diagramBlock(state: DesignState, id: string): Block[] {
  const d = state.diagrams.find((x) => x.id === id);
  return d ? [{ type: 'mermaid', code: d.mermaid, caption: d.title }] : [];
}

function reqTable(state: DesignState, kinds: string[]): Block {
  const rows = state.requirements.filter((r) => kinds.includes(r.kind)).map((r) => [r.id, r.statement, r.priority.toUpperCase(), PROV[r.provenance], cite(r.paragraphIds)]);
  return { type: 'table', columns: ['ID', 'Requirement', 'Priority', 'Source', 'PRD reference'], rows };
}

export function renderDeterministic(id: string, s: DesignState): Block[] {
  const a = s.architecture;
  switch (id) {
    case 'business-objectives':
      return [
        { type: 'p', text: s.analysis.businessContext },
        { type: 'table', columns: ['ID', 'Objective', 'PRD reference'], rows: s.analysis.objectives.map((o) => [o.id, o.text, cite(o.paragraphIds)]) },
        ...(s.analysis.personas.length ? [{ type: 'table', columns: ['Persona', 'Needs', 'PRD reference'], rows: s.analysis.personas.map((p) => [p.name, p.needs, cite(p.paragraphIds)]) } as Block] : []),
      ];
    case 'scope':
      return [
        { type: 'p', text: '**In scope**' },
        { type: 'list', items: s.analysis.inScope.length ? s.analysis.inScope : ['As described by the functional requirements.'] },
        { type: 'p', text: '**Non-goals**' },
        { type: 'list', items: s.analysis.nonGoals.length ? s.analysis.nonGoals.map((n) => `${n.text} (${cite(n.paragraphIds)})`) : ['None stated in the PRD.'] },
      ];
    case 'functional-requirements':
      return [reqTable(s, ['functional', 'business-rule'])];
    case 'non-functional-requirements':
      return [reqTable(s, ['nfr', 'security', 'compliance', 'operational', 'capacity'])];
    case 'assumptions-constraints': {
      const blocks: Block[] = [
        { type: 'callout', tone: 'assumption', title: 'Engineering assumptions', text: 'Values marked **Assumption** were chosen by the AI architect because the PRD does not state them. They drive the capacity model and can be changed in the Studio chat, e.g. “set daily active users to 5 million”.' },
        {
          type: 'table',
          columns: ['ID', 'Assumption', 'Value', 'Range (low–high)', 'Basis', 'Confidence', 'Rationale'],
          rows: s.assumptions.map((x) => [x.id, `${x.label} (\`${x.key}\`)`, formatQuantity(x.value, x.unit), `${formatQuantity(x.low, x.unit)} – ${formatQuantity(x.high, x.unit)}`, x.basis === 'prd' ? `PRD ${cite(x.paragraphIds)}` : x.basis === 'user' ? 'User' : 'Assumption', x.confidence, x.rationale]),
        },
      ];
      blocks.push({ type: 'p', text: '**Organizational and technology constraints** (durable until changed)' });
      blocks.push(s.constraints.length ? { type: 'table', columns: ['ID', 'Category', 'Constraint', 'Source', 'Since'], rows: s.constraints.map((c) => [c.id, c.category, c.value, c.source === 'prd' ? `PRD ${cite(c.paragraphIds)}` : 'User', `v${c.sinceVersion}`]) } : { type: 'p', text: 'No organizational constraints have been stated. Tell the AI Architect about mandated clouds, languages or tools and they will be applied throughout the design.' });
      const cons = s.requirements.filter((r) => r.kind === 'constraint' || r.kind === 'dependency');
      if (cons.length) blocks.push({ type: 'table', columns: ['ID', 'PRD constraint or dependency', 'Priority', 'PRD reference'], rows: cons.map((r) => [r.id, r.supersededBy ? `${r.statement} — **superseded** by organizational constraint ${r.supersededBy.constraintId} (${r.supersededBy.text}, since v${r.supersededBy.sinceVersion})` : r.statement, r.supersededBy ? `${r.priority.toUpperCase()} (superseded)` : r.priority.toUpperCase(), cite(r.paragraphIds)]) });
      if (s.analysis.issues.length) blocks.push({ type: 'table', columns: ['ID', 'PRD issue', 'Type', 'PRD reference'], rows: s.analysis.issues.map((i) => [i.id, i.text, i.kind, cite(i.paragraphIds)]) });
      return blocks;
    }
    case 'capacity':
      return [
        { type: 'p', text: 'Figures are calculated deterministically from the assumptions above using the formulas shown. They are planning estimates, not measurements.' },
        { type: 'table', columns: ['Metric', 'Formula', 'Value', 'Notes'], rows: s.capacity.map((c) => [c.label, `\`${c.formula}\``, c.value === null ? `Error: ${c.error}` : formatQuantity(c.value, c.unit), c.explanation]) },
      ];
    case 'high-level-architecture':
      return [{ type: 'kv', items: [{ k: 'Style', v: a.style }, { k: 'Why', v: a.styleRationale }, { k: 'Platform', v: `${a.platform.provider} — ${a.platform.regions.join(', ') || 'region to be decided'}` }, { k: 'Region strategy', v: a.platform.regionStrategy }] }, ...diagramBlock(s, 'dg-hld')];
    case 'low-level-design':
      return [
        ...diagramBlock(s, 'dg-interactions'),
        ...a.components
          .filter((c) => c.kind !== 'client' && c.kind !== 'external')
          .map(
            (c): Block => ({
              type: 'details',
              summary: `**${c.name}** — ${c.technology} (${c.kind})`,
              blocks: [
                {
                  type: 'kv',
                  items: [
                    { k: 'Responsibilities', v: c.responsibilities.join('; ') },
                    { k: 'Interfaces', v: c.interfaces.join('; ') || '—' },
                    { k: 'Inputs', v: c.inputs.join('; ') || '—' },
                    { k: 'Outputs', v: c.outputs.join('; ') || '—' },
                    { k: 'Data owned', v: c.dataOwned.join('; ') || '—' },
                    { k: 'Depends on', v: c.dependsOn.map((d) => a.components.find((x) => x.id === d)?.name ?? d).join(', ') || '—' },
                    { k: 'Hosting', v: `${c.hosting}${c.language ? ` · ${c.language}` : ''}` },
                    { k: 'Scaling', v: c.scaling },
                    { k: 'Failure behaviour', v: c.failureBehavior },
                    { k: 'Operations', v: c.operations },
                    { k: 'Requirements', v: c.requirementIds.join(', ') || '—' },
                  ],
                },
              ],
            }),
          ),
      ];
    case 'service-responsibilities':
      return [{ type: 'table', columns: ['Component', 'Type', 'Technology', 'Hosting', 'Responsibilities', 'Owns data'], rows: a.components.map((c) => [c.name, c.kind, c.technology, c.hosting, c.responsibilities.slice(0, 3).join('; '), c.dataOwned.join(', ') || '—']) }];
    case 'data-model':
      return [
        ...diagramBlock(s, 'dg-erd'),
        ...a.entities.map((e): Block => ({ type: 'table', caption: `${e.name} — stored in ${a.components.find((c) => c.id === e.storeId)?.name ?? e.storeId}${e.partitionKey ? `, partition key \`${e.partitionKey}\`` : ''}`, columns: ['Field', 'Type', 'Key'], rows: e.fields.map((f) => [f.name, f.type, f.key === 'none' ? '' : f.key.toUpperCase()]) })),
      ];
    case 'data-flows':
      return [
        ...diagramBlock(s, 'dg-dataflow'),
        ...a.workflows.flatMap((w): Block[] => [
          { type: 'p', text: `**${w.name}** — ${w.description}${w.requirementIds.length ? ` (${w.requirementIds.join(', ')})` : ''}` },
          { type: 'list', ordered: true, items: w.steps.map((st) => `${a.components.find((c) => c.id === st.from)?.name ?? st.from} → ${a.components.find((c) => c.id === st.to)?.name ?? st.to}: ${st.action}`) },
          ...diagramBlock(s, `dg-seq-${w.id.replace(/[^a-z0-9-]/gi, '')}`),
        ]),
      ];
    case 'cloud-infrastructure':
      return diagramBlock(s, 'dg-deployment');
    case 'reliability':
      return diagramBlock(s, 'dg-failure');
    case 'adrs':
      return s.decisions.map(
        (d): Block => ({
          type: 'details',
          summary: `**${d.id} — ${d.title}** → ${d.chosen}`,
          blocks: [
            { type: 'kv', items: [{ k: 'Problem', v: d.problem }, { k: 'Decision', v: d.chosen }, { k: 'Requirements', v: d.requirementIds.join(', ') || '—' }, { k: 'Rationale', v: d.rationale }, { k: 'Last changed', v: `v${d.updatedInVersion}` }] },
            { type: 'table', columns: ['Alternative considered', 'Assessment'], rows: d.alternatives.map((x) => [x.option, x.assessment]) },
            { type: 'list', items: [...d.tradeoffs.map((t) => `Trade-off: ${t}`), ...d.risks.map((r) => `Risk: ${r}`), ...d.revisitWhen.map((r) => `Revisit when: ${r}`)] },
          ],
        }),
      );
    case 'traceability': {
      const rows = s.requirements
        .filter((r) => r.priority === 'must' || r.kind !== 'functional')
        .slice(0, 80)
        .map((r) => {
          const comps = a.components.filter((c) => c.requirementIds.includes(r.id)).map((c) => c.name);
          const decs = s.decisions.filter((d) => d.requirementIds.includes(r.id)).map((d) => d.id);
          const flows = a.workflows.filter((w) => w.requirementIds.includes(r.id)).map((w) => w.name);
          const stmt = r.statement.length > 90 ? `${r.statement.slice(0, 89)}…` : r.statement;
          return [r.id, r.supersededBy ? `${stmt} — **superseded** by ${r.supersededBy.constraintId} (${r.supersededBy.text})` : stmt, comps.join(', ') || '—', decs.join(', ') || '—', flows.join(', ') || '—'];
        });
      const untraced = rows.filter((r) => r[2] === '—' && r[3] === '—' && r[4] === '—').length;
      return [
        { type: 'p', text: `Mapping of mandatory and non-functional requirements to components, decisions and workflows in this version.${untraced ? ` **${untraced}** listed requirement(s) are not yet linked to any component, decision or workflow.` : ''}` },
        { type: 'table', columns: ['Requirement', 'Statement', 'Components', 'Decisions', 'Workflows'], rows },
      ];
    }
    default:
      return [];
  }
}

export function hashText(s: string): string {
  let h = 2166136261;
  for (let i = 0; i < s.length; i++) {
    h ^= s.charCodeAt(i);
    h = Math.imul(h, 16777619);
  }
  return (h >>> 0).toString(16).padStart(8, '0');
}

/** Assemble a section from deterministic blocks plus (for hybrid/llm) model-written narrative blocks. */
export function assembleSection(id: string, state: DesignState, llm: { blocks: Block[]; applicable: boolean; reason?: string } | null, version: number, prev?: Section): Section {
  const def = SECTION_BY_ID.get(id)!;
  const det = def.source === 'llm' ? [] : renderDeterministic(id, state);
  const applicable = llm ? llm.applicable : true;
  const narrative = def.source === 'deterministic' ? [] : llm?.blocks ?? [];
  const blocks = [...det, ...narrative];
  const hash = hashText(JSON.stringify([blocks, applicable, llm?.reason ?? '']));
  return {
    id,
    number: def.number,
    title: def.title,
    group: def.group,
    source: def.source,
    applicable,
    notApplicableReason: applicable ? undefined : llm?.reason || 'Not applicable to this design.',
    blocks,
    narrative,
    hash,
    updatedInVersion: prev && prev.hash === hash ? prev.updatedInVersion : version,
  };
}

/** Re-render all deterministic content (and the deterministic part of hybrid sections) from the state, keeping narratives. */
export function refreshDeterministic(state: DesignState, version: number, prevSections: Section[]): Section[] {
  const prevById = new Map(prevSections.map((x) => [x.id, x]));
  return SECTION_DEFS.map((d) => {
    const prev = prevById.get(d.id);
    const llm = d.source === 'deterministic' ? null : { blocks: prev?.narrative ?? [], applicable: prev?.applicable ?? true, reason: prev?.notApplicableReason };
    return assembleSection(d.id, state, llm, version, prev);
  });
}

export function sectionText(sec: Section): string {
  const walk = (b: Block): string => {
    switch (b.type) {
      case 'p':
        return b.text;
      case 'list':
        return b.items.join('\n');
      case 'table':
        return [b.columns.join(' | '), ...b.rows.map((r) => r.join(' | '))].join('\n');
      case 'callout':
        return `${b.title}: ${b.text}`;
      case 'kv':
        return b.items.map((i) => `${i.k}: ${i.v}`).join('\n');
      case 'details':
        return [b.summary, ...b.blocks.map(walk)].join('\n');
      case 'code':
        return b.code;
      case 'mermaid':
        return '';
      default:
        return '';
    }
  };
  return sec.blocks.map(walk).join('\n');
}

export function diagramsUsed(state: DesignState): Diagram[] {
  return state.diagrams;
}
