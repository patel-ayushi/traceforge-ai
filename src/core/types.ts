/**
 * TraceForge canonical domain model.
 *
 * One model flows through the whole product:
 *   PRD → Requirements → Assumptions → ArchitectureModel (versioned) →
 *   Obligations (independent inventory) → WorkItems → Jira keys.
 * Every entity carries a stable ID so traceability survives revisions.
 */

/** Where a piece of information came from. Never present an inference as a fact. */
export type Provenance =
  | 'prd' // stated in the PRD
  | 'user' // confirmed or supplied by the user in TraceForge
  | 'inferred' // AI / heuristic interpretation of PRD text
  | 'assumption' // engineering assumption (value chosen when PRD is silent)
  | 'recommendation' // TraceForge recommendation
  | 'derived'; // deterministically calculated from other values

export type EngineMode = 'ai' | 'deterministic';

// ───────────────────────── PRD document ─────────────────────────

export interface PrdParagraph {
  id: string; // e.g. "S3.P2"
  text: string;
  page?: number;
}

export interface PrdSection {
  id: string; // e.g. "S3"
  title: string;
  level: number;
  paragraphs: PrdParagraph[];
}

export type PrdFormat = 'md' | 'txt' | 'pdf' | 'docx' | 'confluence' | 'sample';

export interface PrdDocument {
  id: string;
  title: string;
  fileName: string;
  format: PrdFormat;
  sections: PrdSection[];
  charCount: number;
  confluencePageId?: string;
  sampleId?: string;
}

export interface SourceRef {
  sectionId: string;
  sectionTitle: string;
  paragraphId: string;
  page?: number;
  quote: string;
}

// ───────────────────────── Requirements ─────────────────────────

export type RequirementKind =
  | 'objective'
  | 'functional'
  | 'nfr'
  | 'business-rule'
  | 'constraint'
  | 'capacity'
  | 'security'
  | 'operational'
  | 'dependency'
  | 'preference';

export type MeasureMetric =
  | 'latency'
  | 'availability'
  | 'throughput'
  | 'users'
  | 'storage'
  | 'retention'
  | 'duration'
  | 'percentage'
  | 'money'
  | 'region'
  | 'rpo'
  | 'rto'
  | 'count';

export interface Measure {
  metric: MeasureMetric;
  value: number;
  unit: string;
  raw: string;
  comparator?: '<=' | '>=' | '=';
  percentile?: string;
  /** canonical value: ms for latency/duration, % for availability, bytes for storage, days for retention, USD for money */
  normalized?: number;
}

export interface Requirement {
  id: string; // FR-001, NFR-002, ...
  kind: RequirementKind;
  title: string;
  statement: string;
  priority: 'must' | 'should' | 'could';
  provenance: Provenance;
  sources: SourceRef[];
  measures: Measure[];
  tags: string[];
}

export interface RequirementIssue {
  id: string; // ISS-001
  type: 'ambiguity' | 'contradiction' | 'missing' | 'untrusted-instruction';
  severity: 'info' | 'warning' | 'critical';
  description: string;
  refs: string[];
  resolution: string;
}

// ───────────────────────── Assumptions & capacity ─────────────────────────

export interface Assumption {
  id: string; // ASM-001
  key: string; // e.g. "dau"
  label: string;
  value: number | string;
  unit?: string;
  scenarios?: { low: number; base: number; high: number };
  rationale: string;
  confidence: 'low' | 'medium' | 'high';
  impact: string;
  dependentSections: string[];
  provenance: Provenance;
}

export interface CapacityFigure {
  key: string;
  label: string;
  value: number;
  unit: string;
  formula: string;
  inputs: string[]; // assumption keys / requirement ids
}

export interface CapacityModel {
  figures: CapacityFigure[];
  scenario: 'base';
}

// ───────────────────────── Architecture model ─────────────────────────

export type Domain = 'chat' | 'commerce' | 'generic';
export type Cloud = 'azure' | 'aws' | 'gcp';
export type Style = 'modular-monolith' | 'microservices' | 'serverless';
export type RegionMode = 'single' | 'active-passive' | 'active-active';

export type StackSlot =
  | 'compute'
  | 'primaryDb'
  | 'cache'
  | 'messaging'
  | 'realtime'
  | 'search'
  | 'objectStore'
  | 'cdn'
  | 'identity'
  | 'secrets'
  | 'scm'
  | 'ci'
  | 'iac'
  | 'observability'
  | 'dashboards'
  | 'tracing'
  | 'incident'
  | 'itsm';

export interface Pin {
  slot: StackSlot | 'style' | 'regionMode' | 'cloud';
  value: string;
  reason: string;
  by: 'user' | 'prd';
  at: string;
}

export interface AlternativeScore {
  option: string; // tech id or style id
  label: string;
  total: number;
  criteria: Record<string, number>;
  eliminatedBy?: string; // mandatory requirement it fails
  notes: string;
}

export interface Decision {
  id: string; // ADR-001
  slot: StackSlot | 'style' | 'regionMode' | 'cloud';
  title: string;
  context: string;
  decision: string;
  chosen: string;
  alternatives: AlternativeScore[];
  consequences: string[];
  requirementIds: string[];
  assumptionIds: string[];
  status: 'accepted' | 'pinned' | 'conflict';
  conflict?: string;
}

export type ComponentKind =
  | 'client'
  | 'edge'
  | 'gateway'
  | 'service'
  | 'worker'
  | 'datastore'
  | 'cache'
  | 'queue'
  | 'stream'
  | 'external'
  | 'platform';

export interface Component {
  id: string; // CMP-chat-gateway
  name: string;
  kind: ComponentKind;
  responsibility: string;
  tech: string; // tech id
  requirementIds: string[];
  decisionIds: string[];
  dependsOn: string[];
  scaling?: string;
  owns?: string[]; // entity ids
}

export interface EntityField {
  name: string;
  type: string;
  key?: 'pk' | 'fk' | 'pk,fk';
  ref?: string;
  note?: string;
}

export interface DataEntity {
  id: string;
  name: string;
  componentId: string;
  fields: EntityField[];
  partitionKey?: string;
  retention?: string;
  indexes?: string[];
}

export interface ApiEndpoint {
  id: string;
  method: 'GET' | 'POST' | 'PUT' | 'PATCH' | 'DELETE' | 'WS';
  path: string;
  componentId: string;
  summary: string;
  request?: string;
  response?: string;
  requirementIds: string[];
  idempotent: boolean;
  auth: string;
}

export interface FlowStep {
  from: string;
  to: string;
  label: string;
}

export interface Flow {
  id: string;
  name: string;
  steps: FlowStep[];
  requirementIds: string[];
}

export interface Risk {
  id: string; // RSK-001
  title: string;
  severity: 'low' | 'medium' | 'high' | 'critical';
  description: string;
  mitigation: string;
  refs: string[];
  status: 'open' | 'mitigated' | 'accepted';
}

export interface CostLine {
  item: string;
  tech: string;
  monthlyUsd: { low: number; high: number };
  basis: string;
}

export interface ArchitectureModel {
  domain: Domain;
  systemName: string;
  cloud: Cloud;
  style: Style;
  regionMode: RegionMode;
  regions: string[];
  stack: Record<StackSlot, string | null>;
  capabilities: string[];
  decisions: Decision[];
  components: Component[];
  entities: DataEntity[];
  apis: ApiEndpoint[];
  flows: Flow[];
  risks: Risk[];
  cost: CostLine[];
  slo: { availability: number; latencyP99Ms: number; rpoMinutes: number; rtoMinutes: number };
  capacity: CapacityModel;
  assumptions: Assumption[];
  notApplicable: { slot: StackSlot; reason: string }[];
}

// ───────────────────────── Design document & revisions ─────────────────────────

export type Block =
  | { type: 'p'; text: string }
  | { type: 'list'; items: string[]; ordered?: boolean }
  | { type: 'table'; columns: string[]; rows: string[][]; caption?: string }
  | { type: 'code'; lang: string; code: string; caption?: string }
  | { type: 'mermaid'; code: string; caption?: string }
  | { type: 'callout'; tone: 'info' | 'assumption' | 'warning' | 'critical' | 'success'; title: string; text: string }
  | { type: 'architecture'; caption?: string }
  | { type: 'kv'; items: { k: string; v: string; prov?: Provenance }[] }
  | { type: 'details'; summary: string; blocks: Block[] };

export interface DesignSection {
  id: string; // stable: "sec-recommended-architecture"
  number: number;
  title: string;
  group: 'Overview' | 'Requirements' | 'Architecture' | 'Data & APIs' | 'Platform' | 'Operations' | 'Governance';
  blocks: Block[];
  hash: string;
  manual?: { text: string; editedAt: string; baseHash: string; stale?: boolean };
}

export interface DesignInputs {
  prd: PrdDocument;
  requirements: Requirement[];
  issues: RequirementIssue[];
  assumptionOverrides: Record<string, { value: number | string; note?: string; at: string }>;
  pins: Pin[];
  manualEdits: Record<string, { text: string; editedAt: string; baseHash: string }>;
  narratives: Record<string, string>; // AI-authored prose keyed by section id
}

export interface Revision {
  version: number;
  createdAt: string;
  author: 'ai' | 'user' | 'system';
  summary: string;
  changes: ChangeSummary | null;
  inputs: Omit<DesignInputs, 'prd'>;
  model: ArchitectureModel;
  sectionHashes: Record<string, string>;
  mode: EngineMode;
}

export interface ChangeSummary {
  request: string;
  operations: PatchOp[];
  changedSections: { id: string; title: string }[];
  decisionChanges: { id: string; title: string; from: string; to: string }[];
  capacityChanges: { key: string; label: string; from: number; to: number; unit: string }[];
  conflicts: string[];
  notes: string[];
}

// ───────────────────────── Conversational patch operations ─────────────────────────

export type PatchOp =
  | { op: 'setAssumption'; key: string; value: number | string; note?: string }
  | { op: 'pinTech'; slot: StackSlot; tech: string; note?: string }
  | { op: 'unpinTech'; slot: StackSlot }
  | { op: 'setStyle'; style: Style }
  | { op: 'setRegionMode'; mode: RegionMode }
  | { op: 'setCloud'; cloud: Cloud }
  | { op: 'addRequirement'; kind: RequirementKind; statement: string; priority: 'must' | 'should' | 'could'; tags: string[] }
  | { op: 'removeRequirement'; id: string };

export interface ChatMessage {
  id: string;
  role: 'user' | 'assistant';
  text: string;
  at: string;
  kind?: 'answer' | 'change' | 'clarify' | 'error';
  refs?: string[];
  version?: number;
  mode?: EngineMode;
  context?: { sectionId?: string; selection?: string };
  comparison?: { columns: string[]; rows: string[][] };
}

// ───────────────────────── Engineering plan ─────────────────────────

export type Discipline =
  | 'infrastructure'
  | 'source-control'
  | 'cicd'
  | 'application'
  | 'data'
  | 'observability'
  | 'incident'
  | 'security'
  | 'reliability'
  | 'quality'
  | 'documentation'
  | 'readiness';

export type WorkType = 'Initiative' | 'Epic' | 'Story' | 'Task' | 'Bug' | 'Sub-task';

export interface WorkItem {
  id: string; // stable: WI-xxxxxx
  type: WorkType;
  title: string;
  parentId: string | null;
  discipline: Discipline;
  businessContext: string;
  objective: string;
  scope: string[];
  acceptanceCriteria: string[];
  definitionOfDone: string[];
  dependsOn: string[]; // ids this item is blocked by
  requirementIds: string[];
  decisionIds: string[];
  componentIds: string[];
  obligationHints: string[]; // generator's own intent tags (NOT used as coverage evidence)
  priority: 'Highest' | 'High' | 'Medium' | 'Low';
  role: string;
  points?: 1 | 2 | 3 | 5 | 8 | 13;
  hours?: { low: number; high: number };
  estimateRationale?: string;
  testing: string[];
  operations: string[];
  sourceVersion: number;
  origin: 'generated' | 'corrective' | 'user';
  evidence?: { expected: string; actual: string }; // bugs only
}

export interface Obligation {
  id: string; // OBL-OBS-003
  discipline: Discipline;
  statement: string;
  criticality: 'critical' | 'high' | 'medium' | 'low';
  rationale: string;
  requirementIds: string[];
  componentIds: string[];
  decisionIds: string[];
  /** Each inner array is a group of synonyms; every group must be evidenced by acceptance criteria or scope. */
  evidence: string[][];
  applicability: 'applicable' | 'not-applicable' | 'unknown';
  naReason?: string;
  corrective: { title: string; type: 'Story' | 'Task'; discipline: Discipline; acceptance: string[]; scope: string[] };
}

export type CoverageStatus = 'full' | 'partial' | 'missing' | 'unverifiable' | 'not-applicable';

export interface CoverageResult {
  obligationId: string;
  status: CoverageStatus;
  itemIds: string[];
  matchedGroups: number;
  totalGroups: number;
  evidence: string[];
  reason: string;
  aiReview?: { verdict: 'agree' | 'disagree'; note: string };
}

export interface CoverageReport {
  computedAt: string;
  overall: { full: number; applicable: number; percent: number; riskWeightedPercent: number };
  byDiscipline: Record<Discipline, { full: number; partial: number; missing: number; unverifiable: number; na: number; applicable: number; percent: number }>;
  functional: { full: number; applicable: number; percent: number };
  nonFunctional: { full: number; applicable: number; percent: number };
  results: CoverageResult[];
  criticalGaps: string[];
  review: ReviewFinding[];
  iterations: { iteration: number; percent: number; added: number }[];
}

export interface ReviewFinding {
  id: string;
  type:
    | 'missing-work'
    | 'incomplete-acceptance'
    | 'duplicate'
    | 'unjustified'
    | 'missing-dependency'
    | 'uncovered-requirement'
    | 'orphan-component';
  severity: 'info' | 'warning' | 'critical';
  message: string;
  refs: string[];
}

export interface EngineeringPlan {
  runId: string;
  designVersion: number;
  createdAt: string;
  items: WorkItem[];
  obligations: Obligation[];
  coverage: CoverageReport;
  totals: { byType: Record<string, number>; points: number; hours: { low: number; high: number } };
  mode: EngineMode;
}

// ───────────────────────── Runs & publishing ─────────────────────────

export type RunStage = 'analyzing' | 'designing' | 'approved' | 'planning' | 'publishing' | 'published' | 'rejected' | 'failed';

export interface RunSummary {
  id: string;
  title: string;
  createdAt: string;
  updatedAt: string;
  stage: RunStage;
  currentVersion: number;
  approvedVersion?: number;
  projectKey?: string;
  initiativeKey?: string;
  coveragePercent?: number;
  owner: string;
  mode: EngineMode;
}

export interface PublishState {
  runId: string;
  projectKey: string;
  status: 'pending' | 'running' | 'partial' | 'complete' | 'failed';
  hierarchy: HierarchyPlan | null;
  mapping: Record<string, string>; // stableId → Jira key
  failures: { id: string; error: string }[];
  attachments: { name: string; status: 'attached' | 'skipped' | 'failed'; note?: string }[];
  links: { from: string; to: string; type: string; status: 'linked' | 'failed' }[];
  startedAt: string;
  updatedAt: string;
  log: { at: string; message: string }[];
  phase: 'create' | 'links' | 'attachments' | 'done';
  designVersion: number;
  projectId?: string;
  runLabel: string;
  inflight: string[]; // stable IDs sent to Jira whose keys are not yet recorded (crash recovery)
  linkCursor: number;
  fields: Record<string, { storyPoints?: string; epicName?: string; priority: boolean; labels: boolean }>;
  linkTypes: { blocks?: string; relates?: string };
  permissions: Record<string, boolean>;
}

export interface HierarchyPlan {
  initiativeType: { id: string; name: string; native: boolean } | null;
  containerStrategy: 'native-parent' | 'linked-container';
  epicType: { id: string; name: string } | null;
  storyType: { id: string; name: string } | null;
  taskType: { id: string; name: string } | null;
  bugType: { id: string; name: string } | null;
  subtaskType: { id: string; name: string } | null;
  notes: string[];
  unsupportedRequiredFields: { issueType: string; field: string }[];
}
