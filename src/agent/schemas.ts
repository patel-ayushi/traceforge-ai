import { z } from 'zod';
import type { Block, PrdDocument } from '../core/types';

/**
 * Structured, versioned project state for the AI architect (phase 2).
 * Portable: no Node or browser APIs, so it can run in Forge, a local server or tests.
 *
 * Two kinds of schema live here:
 *  - LLM output schemas (…Out): what the model must return (strict JSON schema on Groq). IDs are assigned by the harness.
 *  - State types: the authoritative design state stored per immutable version.
 */

// ───────────────────────── Shared enums ─────────────────────────

export const REQ_KINDS = ['functional', 'nfr', 'business-rule', 'security', 'compliance', 'constraint', 'dependency', 'operational', 'capacity'] as const;
export type ReqKind = (typeof REQ_KINDS)[number];
export const REQ_PREFIX: Record<ReqKind, string> = {
  functional: 'FR',
  nfr: 'NFR',
  'business-rule': 'BR',
  security: 'SEC',
  compliance: 'SEC',
  constraint: 'CON',
  dependency: 'DEP',
  operational: 'OPS',
  capacity: 'CAP',
};

export const COMPONENT_KINDS = ['client', 'edge', 'gateway', 'service', 'worker', 'datastore', 'cache', 'queue', 'stream', 'storage', 'search', 'identity', 'observability', 'secrets', 'external', 'other'] as const;
export type ComponentKind = (typeof COMPONENT_KINDS)[number];

export const CONSTRAINT_CATEGORIES = ['cloud', 'region', 'language', 'framework', 'compute', 'database', 'messaging', 'iac', 'ci', 'scm', 'observability', 'incident', 'itsm', 'security', 'other'] as const;
export type ConstraintCategory = (typeof CONSTRAINT_CATEGORIES)[number];

export const DECISION_CATEGORIES = ['cloud', 'style', 'compute', 'api', 'database', 'cache', 'messaging', 'storage', 'search', 'identity', 'observability', 'cicd', 'iac', 'networking', 'resilience', 'other'] as const;

const nullableStr = z.string().nullable();

// ───────────────────────── LLM output: requirements analysis ─────────────────────────

export const AnalysisOut = z.object({
  productName: z.string(),
  productType: z.string(),
  summary: z.string(),
  businessContext: z.string(),
  objectives: z.array(z.object({ text: z.string(), paragraphIds: z.array(z.string()) })),
  personas: z.array(z.object({ name: z.string(), needs: z.string(), paragraphIds: z.array(z.string()) })),
  inScope: z.array(z.string()),
  nonGoals: z.array(z.object({ text: z.string(), paragraphIds: z.array(z.string()) })),
  requirements: z.array(
    z.object({
      kind: z.enum(REQ_KINDS),
      statement: z.string(),
      priority: z.enum(['must', 'should', 'could']),
      paragraphIds: z.array(z.string()),
      tags: z.array(z.string()),
    }),
  ),
  issues: z.array(z.object({ kind: z.enum(['contradiction', 'ambiguity', 'missing-information']), text: z.string(), paragraphIds: z.array(z.string()) })),
  statedConstraints: z.array(z.object({ category: z.enum(CONSTRAINT_CATEGORIES), value: z.string(), paragraphIds: z.array(z.string()) })),
  assumptions: z.array(
    z.object({
      key: z.string(),
      label: z.string(),
      value: z.number(),
      unit: z.string(),
      low: z.number(),
      high: z.number(),
      basis: z.enum(['prd', 'assumption']),
      paragraphIds: z.array(z.string()),
      rationale: z.string(),
      confidence: z.enum(['low', 'medium', 'high']),
    }),
  ),
  capacityModel: z.array(z.object({ key: z.string(), label: z.string(), formula: z.string(), unit: z.string(), explanation: z.string() })),
});
export type AnalysisOut = z.infer<typeof AnalysisOut>;

/** Used for long PRDs: requirements are extracted chunk by chunk, then synthesised. */
export const RequirementsChunkOut = AnalysisOut.pick({ requirements: true, issues: true, statedConstraints: true });

// ───────────────────────── LLM output: architecture ─────────────────────────

export const ComponentOut = z.object({
  id: z.string(),
  name: z.string(),
  kind: z.enum(COMPONENT_KINDS),
  technology: z.string(),
  hosting: z.string(),
  language: nullableStr,
  responsibilities: z.array(z.string()),
  interfaces: z.array(z.string()),
  inputs: z.array(z.string()),
  outputs: z.array(z.string()),
  dataOwned: z.array(z.string()),
  dependsOn: z.array(z.string()),
  scaling: z.string(),
  failureBehavior: z.string(),
  operations: z.string(),
  requirementIds: z.array(z.string()),
});
export type Component = z.infer<typeof ComponentOut>;

export const RelationshipOut = z.object({ from: z.string(), to: z.string(), label: z.string(), mode: z.enum(['sync', 'async']) });
export type Relationship = z.infer<typeof RelationshipOut>;

export const EntityOut = z.object({
  name: z.string(),
  storeId: z.string(),
  fields: z.array(z.object({ name: z.string(), type: z.string(), key: z.enum(['pk', 'fk', 'none']) })),
  relations: z.array(z.object({ to: z.string(), cardinality: z.enum(['one-to-one', 'one-to-many', 'many-to-many']) })),
  partitionKey: nullableStr,
  indexes: z.array(z.string()),
});
export type Entity = z.infer<typeof EntityOut>;

export const WorkflowOut = z.object({
  id: z.string(),
  name: z.string(),
  description: z.string(),
  requirementIds: z.array(z.string()),
  steps: z.array(z.object({ from: z.string(), to: z.string(), action: z.string() })),
});
export type Workflow = z.infer<typeof WorkflowOut>;

export const PlatformOut = z.object({
  provider: z.string(),
  cloudKey: z.enum(['aws', 'azure', 'gcp', 'on-prem', 'multi', 'other']),
  regions: z.array(z.string()),
  regionStrategy: z.string(),
});
export type Platform = z.infer<typeof PlatformOut>;

export const DeploymentOut = z.object({ environments: z.array(z.string()), notes: z.array(z.string()) });

export const ArchitectureOut = z.object({
  systemName: z.string(),
  style: z.string(),
  styleRationale: z.string(),
  platform: PlatformOut,
  components: z.array(ComponentOut),
  relationships: z.array(RelationshipOut),
  entities: z.array(EntityOut),
  workflows: z.array(WorkflowOut),
  deployment: DeploymentOut,
});
export type ArchitectureOut = z.infer<typeof ArchitectureOut>;
/** Initial architecture is produced in two calls so each output fits the per-request token budget. */
export const ArchitectureCoreOut = ArchitectureOut.pick({ systemName: true, style: true, styleRationale: true, platform: true, components: true, deployment: true });
export const ArchitectureLinksOut = ArchitectureOut.pick({ relationships: true, entities: true, workflows: true });

export const DecisionOut = z.object({
  id: nullableStr,
  category: z.enum(DECISION_CATEGORIES),
  title: z.string(),
  problem: z.string(),
  requirementIds: z.array(z.string()),
  componentIds: z.array(z.string()),
  chosen: z.string(),
  alternatives: z.array(z.object({ option: z.string(), assessment: z.string() })),
  rationale: z.string(),
  tradeoffs: z.array(z.string()),
  risks: z.array(z.string()),
  revisitWhen: z.array(z.string()),
});
export const DecisionsOut = z.object({ decisions: z.array(DecisionOut) });

// ───────────────────────── LLM output: document sections ─────────────────────────

export const SectionBlockOut = z.object({
  type: z.enum(['p', 'list', 'table', 'callout']),
  text: nullableStr,
  items: z.array(z.string()).nullable(),
  columns: z.array(z.string()).nullable(),
  rows: z.array(z.array(z.string())).nullable(),
  tone: z.enum(['info', 'assumption', 'warning']).nullable(),
});
export const SectionsOut = z.object({
  sections: z.array(z.object({ id: z.string(), applicable: z.boolean(), notApplicableReason: nullableStr, blocks: z.array(SectionBlockOut) })),
});
export type SectionsOut = z.infer<typeof SectionsOut>;

// ───────────────────────── LLM output: change plan ─────────────────────────

/** Field-level patch: id plus only the fields that change (others null). A new component must give every field. */
export const ComponentPatchOut = z.object({
  id: z.string(),
  name: nullableStr,
  kind: z.enum(COMPONENT_KINDS).nullable(),
  technology: nullableStr,
  hosting: nullableStr,
  language: nullableStr,
  responsibilities: z.array(z.string()).nullable(),
  interfaces: z.array(z.string()).nullable(),
  inputs: z.array(z.string()).nullable(),
  outputs: z.array(z.string()).nullable(),
  dataOwned: z.array(z.string()).nullable(),
  dependsOn: z.array(z.string()).nullable(),
  scaling: nullableStr,
  failureBehavior: nullableStr,
  operations: nullableStr,
  requirementIds: z.array(z.string()).nullable(),
});
export type ComponentPatch = z.infer<typeof ComponentPatchOut>;

export const ChangePlanOut = z.object({
  understood: z.string(),
  feasible: z.boolean(),
  conflict: z.object({ requirementIds: z.array(z.string()), explanation: z.string(), alternatives: z.array(z.string()) }).nullable(),
  platform: PlatformOut.nullable(),
  style: z.object({ style: z.string(), styleRationale: z.string() }).nullable(),
  removeComponentIds: z.array(z.string()),
  upsertComponents: z.array(ComponentPatchOut),
  relationships: z.array(RelationshipOut).nullable(),
  entities: z.array(EntityOut).nullable(),
  workflows: z.array(WorkflowOut).nullable(),
  deployment: DeploymentOut.nullable(),
  decisionChanges: z.array(z.object({ id: nullableStr, title: z.string(), newChoice: z.string(), reason: z.string() })),
  retireDecisionIds: z.array(z.string()),
  changeReasons: z.array(z.object({ subject: z.string(), from: z.string(), to: z.string(), reason: z.string() })),
  retiredTerms: z.array(z.string()),
  affectedSectionIds: z.array(z.string()),
});
export type ChangePlanOut = z.infer<typeof ChangePlanOut>;

/** Stage A of a change: a compact outline that always fits one request, however large the design. */
export const ChangeOutlineOut = z.object({
  understood: z.string(),
  feasible: z.boolean(),
  conflict: z.object({ requirementIds: z.array(z.string()), explanation: z.string(), alternatives: z.array(z.string()) }).nullable(),
  platform: PlatformOut.nullable(),
  style: z.object({ style: z.string(), styleRationale: z.string() }).nullable(),
  removeComponentIds: z.array(z.string()),
  componentChanges: z.array(z.object({ id: z.string(), technology: z.string(), hosting: z.string(), language: nullableStr, details: nullableStr, reason: z.string() })),
  newComponents: z.array(ComponentOut),
  deployment: DeploymentOut.nullable(),
  modelChange: nullableStr,
  decisionChanges: z.array(z.object({ id: nullableStr, title: z.string(), newChoice: z.string(), reason: z.string() })),
  retireDecisionIds: z.array(z.string()),
  retiredTerms: z.array(z.string()),
  affectedSectionIds: z.array(z.string()),
});
export type ChangeOutlineOut = z.infer<typeof ChangeOutlineOut>;

/** Stage B: descriptive-field patches for a batch of components. */
export const ComponentPatchesOut = z.object({ components: z.array(ComponentPatchOut) });

// ───────────────────────── State ─────────────────────────

export interface Requirement {
  id: string;
  kind: ReqKind;
  statement: string;
  priority: 'must' | 'should' | 'could';
  paragraphIds: string[];
  provenance: 'prd' | 'user' | 'assumption' | 'recommendation';
  tags: string[];
  addedInVersion: number;
  /** Set when a user-stated organizational constraint overrides this PRD requirement (e.g. PRD says AWS, the organization mandates Azure). */
  supersededBy?: { constraintId: string; text: string; sinceVersion: number };
}

export interface Assumption {
  id: string; // ASM-001
  key: string; // snake_case, used in capacity formulas
  label: string;
  value: number;
  unit: string;
  low: number;
  high: number;
  basis: 'prd' | 'assumption' | 'user';
  paragraphIds: string[];
  rationale: string;
  confidence: 'low' | 'medium' | 'high';
}

export interface CapacityMetric {
  key: string;
  label: string;
  formula: string;
  unit: string;
  explanation: string;
}

export interface CapacityRow extends CapacityMetric {
  value: number | null;
  error?: string;
}

export interface Constraint {
  id: string; // PREF-001
  category: ConstraintCategory;
  value: string;
  source: 'prd' | 'user';
  paragraphIds: string[];
  sinceVersion: number;
}

export interface Decision {
  id: string; // ADR-001
  category: (typeof DECISION_CATEGORIES)[number];
  title: string;
  problem: string;
  requirementIds: string[];
  componentIds: string[];
  chosen: string;
  alternatives: { option: string; assessment: string }[];
  rationale: string;
  tradeoffs: string[];
  risks: string[];
  revisitWhen: string[];
  updatedInVersion: number;
}

export interface Architecture {
  systemName: string;
  style: string;
  styleRationale: string;
  platform: Platform;
  components: Component[];
  relationships: Relationship[];
  entities: Entity[];
  workflows: Workflow[];
  deployment: { environments: string[]; notes: string[] };
}

export interface Diagram {
  id: string;
  title: string;
  kind: 'flowchart' | 'sequence' | 'er';
  mermaid: string;
  problems: string[]; // empty when structurally valid
}

export type SectionSource = 'llm' | 'deterministic' | 'hybrid';

export interface Section {
  id: string;
  number: number;
  title: string;
  group: 'Overview' | 'Requirements' | 'Architecture' | 'Data & APIs' | 'Platform' | 'Operations' | 'Governance';
  source: SectionSource;
  applicable: boolean;
  notApplicableReason?: string;
  blocks: Block[];
  /** Model-written blocks (llm and hybrid sections); deterministic blocks are re-rendered from state. */
  narrative: Block[];
  updatedInVersion: number;
  hash: string;
}

export interface Analysis {
  productName: string;
  productType: string;
  summary: string;
  businessContext: string;
  objectives: { id: string; text: string; paragraphIds: string[] }[];
  personas: { name: string; needs: string; paragraphIds: string[] }[];
  inScope: string[];
  nonGoals: { text: string; paragraphIds: string[] }[];
  issues: { id: string; kind: 'contradiction' | 'ambiguity' | 'missing-information' | 'untrusted-instruction'; text: string; paragraphIds: string[] }[];
  rejectedUncited: number;
}

export interface DesignState {
  analysis: Analysis;
  requirements: Requirement[];
  assumptions: Assumption[];
  capacityModel: CapacityMetric[];
  capacity: CapacityRow[];
  constraints: Constraint[];
  architecture: Architecture;
  decisions: Decision[];
  sections: Section[];
  diagrams: Diagram[];
  validation: { ok: boolean; warnings: string[] };
}

export interface VersionChange {
  request: string;
  summary: string;
  componentsChanged: { id: string; name: string; from?: string; to?: string; action: 'added' | 'removed' | 'changed' }[];
  decisionsChanged: { id: string; title: string; from?: string; to?: string }[];
  sectionsChanged: { id: string; title: string }[];
  assumptionsChanged: { key: string; from?: number; to: number }[];
  constraintsChanged: { category: string; from?: string; to?: string }[];
  reasons: { subject: string; from: string; to: string; reason: string }[];
  validationWarnings: string[];
  /** The user message whose authorization produced this version (duplicate-execution guard). */
  sourceMessageId?: string;
}

export interface VersionRecord {
  projectId: string;
  version: number;
  parentVersion: number | null;
  createdAt: string;
  kind: 'initial' | 'modification' | 'restore' | 'undo';
  request: string;
  summary: string;
  changes: VersionChange | null;
  state: DesignState;
  mode: 'ai' | 'restore';
}

/**
 * A non-binding proposal made in conversation. Stored in project metadata, separate from committed design state.
 * It never changes the design by itself: only an explicit user approval in a later message can execute it.
 */
export interface Recommendation {
  id: string;
  summary: string;
  instruction: string;
  /** Design version the proposal was made against; it is never executed against another version. */
  version: number;
  at: string;
  status: 'pending' | 'executing' | 'applied' | 'superseded' | 'declined' | 'stale';
  /** Assistant message that made the proposal (conversation reference). */
  messageId?: string;
  /** User message that prompted it, and its objective in brief. */
  sourceMessageId?: string;
  objective?: string;
  /** Alternatives offered together share a group; option is 1-based within the group. */
  group?: string;
  option?: number;
  /** 'ai': recommended by the AI Architect; 'user': the user's own statement awaiting confirmation. */
  origin?: 'ai' | 'user';
  /** Organizational constraints in force when proposed. */
  constraints?: string[];
  /** User message that authorized (or is executing) it; an authorization is consumed at most once. */
  consumedBy?: string;
}

export interface ProjectMeta {
  sampleId?: string;
  fileName: string;
  format: string;
  recommendations: Recommendation[];
  usage: { requests: number; promptTokens: number; completionTokens: number; cachedRequests: number };
}

export interface Project {
  id: string;
  title: string;
  createdAt: string;
  updatedAt: string;
  status: 'generating' | 'ready' | 'failed' | 'interrupted';
  currentVersion: number;
  approvedVersion: number | null;
  prd: PrdDocument;
  meta: ProjectMeta;
}

export interface ChatTurn {
  id: string;
  projectId: string;
  role: 'user' | 'assistant';
  at: string;
  text: string;
  kind?: 'answer' | 'change' | 'clarify' | 'error' | 'conflict' | 'restore';
  version: number; // design version the turn was made against / produced
  createdVersion?: number;
  context?: { sectionId?: string; selection?: string };
  /** Client-generated id for idempotent submission (user turns). */
  clientId?: string;
  /** For user turns: the job that processes it. */
  jobId?: string;
  /** For assistant turns: the user message this replies to. */
  replyTo?: string;
  meta?: {
    model?: string;
    requests?: number;
    tokens?: number;
    latencyMs?: number;
    tools?: string[];
    recommendationId?: string;
    /** Proposals made or referenced by this turn (pending recommendation ids). */
    recommendationIds?: string[];
    /** Classified intent and whether the turn could write to the design. */
    intent?: string;
    access?: 'read' | 'write';
    errorCode?: string;
    retryable?: boolean;
    /** Set on a user turn when the client applied a specific recommendation. */
    apply?: string;
  };
}

// ───────────────────────── JSON schema for Groq strict structured outputs ─────────────────────────

const STRIP = new Set(['$schema', 'minLength', 'maxLength', 'minimum', 'maximum', 'exclusiveMinimum', 'exclusiveMaximum', 'pattern', 'format', 'minItems', 'maxItems', 'default']);

function strictify(node: unknown): unknown {
  if (Array.isArray(node)) return node.map(strictify);
  if (!node || typeof node !== 'object') return node;
  const out: Record<string, unknown> = {};
  for (const [k, v] of Object.entries(node as Record<string, unknown>)) {
    if (STRIP.has(k)) continue;
    out[k] = k === 'properties' ? Object.fromEntries(Object.entries(v as Record<string, unknown>).map(([pk, pv]) => [pk, strictify(pv)])) : strictify(v);
  }
  if (out.type === 'object' && out.properties) {
    out.required = Object.keys(out.properties as object);
    out.additionalProperties = false;
  }
  return out;
}

/** Converts a zod schema into a JSON schema that satisfies strict-mode rules (all fields required, no extra properties). */
export function strictJsonSchema(schema: z.ZodType): Record<string, unknown> {
  return strictify(z.toJSONSchema(schema, { target: 'draft-7' })) as Record<string, unknown>;
}
