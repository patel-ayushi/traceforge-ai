import { SECTION_DEFS, sectionText, type Facet } from './sections';
import type { Architecture, Constraint, DesignState, Requirement, Section } from './schemas';

/**
 * Validation helpers. These do not choose technologies; they check the model's proposals for structural integrity,
 * compliance with stated constraints, and leftovers of technologies that a change retired.
 */

/** Provider-specific product vocabulary, used only to detect services of a provider the design must no longer use. */
export const PROVIDER_TERMS: Record<'aws' | 'azure' | 'gcp', string[]> = {
  aws: ['AWS', 'Amazon', 'DynamoDB', 'Aurora', 'Amazon RDS', 'AWS Lambda', 'Lambda function', 'Amazon S3', 'S3 bucket', 'SQS', 'SNS', 'Kinesis', 'EventBridge', 'CloudWatch', 'CloudFront', 'Route 53', 'ECS', 'EKS', 'Fargate', 'ElastiCache', 'Cognito', 'AWS KMS', 'Secrets Manager', 'Step Functions', 'Amazon MSK', 'AWS WAF', 'X-Ray', 'CloudFormation', 'AWS CDK', 'CodePipeline', 'API Gateway (AWS)', 'Amazon API Gateway', 'OpenSearch Service', 'MemoryDB', 'AWS Backup', 'GuardDuty', 'IAM role', 'VPC endpoint', 'PrivateLink', 'RDS', 'ALB', 'ELB', 'NLB', 'EC2'],
  azure: ['Azure', 'Cosmos DB', 'Service Bus', 'Event Hubs', 'Event Grid', 'Blob Storage', 'AKS', 'App Service', 'Container Apps', 'Azure Functions', 'Front Door', 'Application Gateway', 'API Management', 'Entra ID', 'Azure AD', 'Key Vault', 'Azure Monitor', 'Application Insights', 'Log Analytics', 'Bicep', 'ARM template', 'Azure SQL', 'Azure Cache for Redis', 'Azure Database for PostgreSQL', 'Private Endpoint', 'Azure DevOps', 'Azure Cognitive Search', 'Azure AI Search', 'Azure Web PubSub', 'SignalR'],
  gcp: ['GCP', 'Google Cloud', 'Cloud Run', 'GKE', 'Cloud Functions', 'Pub/Sub', 'Bigtable', 'Spanner', 'Firestore', 'Cloud SQL', 'Cloud Storage', 'Memorystore', 'Cloud Monitoring', 'Cloud Logging', 'Cloud Armor', 'Apigee', 'Cloud KMS', 'Secret Manager', 'Cloud Build', 'Cloud Dataflow', 'BigQuery', 'Cloud CDN', 'Cloud Load Balancing'],
};

const esc = (s: string) => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
const termRe = (t: string) => new RegExp(`(^|[^A-Za-z0-9])${esc(t)}(?![A-Za-z0-9])`, t === t.toUpperCase() ? '' : 'i');

export function findTerms(text: string, terms: string[]): string[] {
  return terms.filter((t) => t.trim().length > 1 && termRe(t).test(text));
}

/** Text of a section that is "active design", i.e. excluding ADR alternatives, which may legitimately mention rejected options. */
export function activeSectionText(sec: Section): string {
  if (sec.id === 'adrs') return '';
  return sectionText(sec);
}

export function cloudOf(constraints: Constraint[]): 'aws' | 'azure' | 'gcp' | null {
  const c = [...constraints].reverse().find((x) => x.category === 'cloud');
  if (!c) return null;
  const v = c.value.toLowerCase();
  if (/azure|microsoft/.test(v)) return 'azure';
  if (/aws|amazon/.test(v)) return 'aws';
  if (/gcp|google/.test(v)) return 'gcp';
  return null;
}

export function foreignCloudTerms(cloud: 'aws' | 'azure' | 'gcp'): string[] {
  return (Object.keys(PROVIDER_TERMS) as (keyof typeof PROVIDER_TERMS)[]).filter((k) => k !== cloud).flatMap((k) => PROVIDER_TERMS[k]);
}

/** Structural integrity of an architecture. Returns problems the model must fix. */
export function checkArchitecture(a: Architecture, requirementIds: Set<string>): string[] {
  const p: string[] = [];
  const ids = new Set<string>();
  for (const c of a.components) {
    if (!/^[a-z0-9][a-z0-9-]{0,40}$/.test(c.id)) p.push(`Component id "${c.id}" must be lowercase kebab-case.`);
    if (ids.has(c.id)) p.push(`Duplicate component id "${c.id}".`);
    ids.add(c.id);
    if (!c.technology.trim()) p.push(`Component ${c.id} has no technology.`);
  }
  for (const c of a.components) for (const d of c.dependsOn) if (!ids.has(d)) p.push(`Component ${c.id} depends on unknown component "${d}".`);
  for (const r of a.relationships) if (!ids.has(r.from) || !ids.has(r.to)) p.push(`Relationship ${r.from} → ${r.to} references an unknown component.`);
  for (const e of a.entities) if (!ids.has(e.storeId)) p.push(`Entity ${e.name} is stored in unknown component "${e.storeId}".`);
  for (const w of a.workflows) for (const s of w.steps) if (!ids.has(s.from) || !ids.has(s.to)) p.push(`Workflow ${w.id} step ${s.from} → ${s.to} references an unknown component.`);
  const unknownReqs = new Set<string>();
  for (const c of a.components) for (const r of c.requirementIds) if (!requirementIds.has(r)) unknownReqs.add(r);
  if (unknownReqs.size) p.push(`Unknown requirement IDs referenced: ${[...unknownReqs].slice(0, 8).join(', ')}.`);
  if (!a.components.length) p.push('The architecture has no components.');
  return p;
}

/** Compliance with durable constraints, checked on components (the active architecture). */
export function checkConstraints(a: Architecture, constraints: Constraint[]): string[] {
  const p: string[] = [];
  const cloud = cloudOf(constraints);
  if (cloud) {
    if (a.platform.cloudKey !== cloud) p.push(`Platform must be ${cloud.toUpperCase()} (organizational constraint) but is ${a.platform.cloudKey}.`);
    const foreign = foreignCloudTerms(cloud);
    for (const c of a.components) {
      const hits = findTerms(`${c.technology} ${c.hosting}`, foreign);
      if (hits.length) p.push(`Component ${c.id} still uses ${hits.join(', ')} although the organization uses ${cloud.toUpperCase()}.`);
    }
  }
  const lang = [...constraints].reverse().find((x) => x.category === 'language');
  if (lang) {
    // The standard can allow several languages ("TypeScript, .NET"): any of them is fine.
    const allowed = lang.value.toLowerCase().split(/[,/&;]|\bor\b|\band\b/).map((x) => x.trim().split(/\s+/)[0]).filter(Boolean);
    for (const c of a.components)
      if ((c.kind === 'service' || c.kind === 'worker') && c.language && allowed.length && !allowed.some((w) => c.language!.toLowerCase().includes(w))) p.push(`Component ${c.id} is written in ${c.language}, but the organization standard is ${lang.value}.`);
  }
  return p;
}

/** Facets that differ between two states (used to find dependent sections). */
export function changedFacets(prev: DesignState, next: DesignState): Set<Facet> {
  const f = new Set<Facet>();
  const j = (x: unknown) => JSON.stringify(x);
  if (j(prev.analysis) !== j(next.analysis)) f.add('analysis');
  if (j(prev.requirements) !== j(next.requirements)) f.add('requirements');
  if (j(prev.assumptions) !== j(next.assumptions)) f.add('assumptions');
  if (j(prev.capacity.map((c) => c.value)) !== j(next.capacity.map((c) => c.value))) f.add('capacity');
  if (j(prev.constraints) !== j(next.constraints)) {
    f.add('constraints');
    const cats = new Set([...prev.constraints, ...next.constraints].map((c) => c.category));
    for (const cat of cats) if (j(prev.constraints.filter((c) => c.category === cat).map((c) => c.value)) !== j(next.constraints.filter((c) => c.category === cat).map((c) => c.value))) f.add(`constraint:${cat}`);
  }
  const pa = prev.architecture;
  const na = next.architecture;
  if (j(pa.platform) !== j(na.platform)) f.add('platform');
  if (pa.style !== na.style) f.add('style');
  if (j(pa.relationships) !== j(na.relationships)) f.add('topology');
  if (j(pa.entities) !== j(na.entities)) f.add('entities');
  if (j(pa.workflows) !== j(na.workflows)) f.add('workflows');
  if (j(pa.deployment) !== j(na.deployment)) f.add('deployment');
  const pc = new Map(pa.components.map((c) => [c.id, j(c)]));
  const nc = new Map(na.components.map((c) => [c.id, j(c)]));
  for (const c of na.components) if (pc.get(c.id) !== nc.get(c.id)) { f.add(`components:${c.kind}`); f.add('components:*'); }
  for (const c of pa.components) if (!nc.has(c.id)) { f.add(`components:${c.kind}`); f.add('components:*'); }
  const pd = new Map(prev.decisions.map((d) => [d.id, j(d)]));
  for (const d of next.decisions) if (pd.get(d.id) !== j(d)) { f.add(`decisions:${d.category}`); f.add('decisions:*'); }
  if (prev.decisions.length !== next.decisions.length) f.add('decisions:*');
  return f;
}

/** Sections whose declared dependencies intersect the changed facets. */
export function dependentSections(facets: Set<Facet>): string[] {
  return SECTION_DEFS.filter((d) =>
    d.deps.some((dep) => {
      if (facets.has(dep)) return true;
      if (dep === 'components:*') return facets.has('components:*');
      if (dep === 'decisions:*') return facets.has('decisions:*');
      return false;
    }),
  ).map((d) => d.id);
}

/** Sections (LLM-written) whose active text still mentions any of the given terms. */
export function sectionsMentioning(state: DesignState, terms: string[]): { id: string; terms: string[] }[] {
  if (!terms.length) return [];
  return state.sections
    .filter((s) => s.source !== 'deterministic' && s.id !== 'adrs')
    .map((s) => ({ id: s.id, terms: findTerms(activeSectionText(s), terms) }))
    .filter((x) => x.terms.length);
}

/**
 * Marks PRD requirements that a user-stated cloud constraint overrides (e.g. "Deploy on AWS" when the organization
 * mandates Azure), and clears the mark when they no longer conflict. Deterministic; recomputed on every change.
 */
export function applySupersession(reqs: Requirement[], constraints: Constraint[], version: number): { requirements: Requirement[]; changed: string[] } {
  const cloud = constraints.find((c) => c.category === 'cloud' && c.source === 'user');
  const key = cloud ? cloudOf(constraints) : null;
  const foreign = key ? foreignCloudTerms(key) : [];
  const changed: string[] = [];
  const requirements = reqs.map((r) => {
    const conflicts = !!cloud && r.provenance === 'prd' && findTerms(r.statement, foreign).length > 0;
    if (conflicts && r.supersededBy?.constraintId !== cloud!.id) {
      changed.push(r.id);
      return { ...r, supersededBy: { constraintId: cloud!.id, text: `cloud: ${cloud!.value}`, sinceVersion: version } };
    }
    if (!conflicts && r.supersededBy) {
      changed.push(r.id);
      const { supersededBy: _drop, ...rest } = r;
      return rest;
    }
    return r;
  });
  return { requirements, changed };
}
