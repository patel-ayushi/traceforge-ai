import { z } from 'zod';

/**
 * Engineering plan (Phase 2): canonical, versioned, schema-validated representation of the engineering backlog
 * generated from an APPROVED system design. Portable (no Node or browser APIs).
 *
 *  - One authoritative document per plan version. The Visual backlog, the Raw JSON view, the AI Architect's context
 *    and the downloaded file are all derived from the same persisted document.
 *  - Work items are nested (initiative → epic → story/task/bug → subtask); dependencies are a separate, normalised
 *    list. Hierarchy and dependencies are never mixed.
 *  - Human-readable references (TASK-012) are allocated by the harness from per-type counters that only grow, so a
 *    reference is never renumbered or reused. Every item also has an immutable UUID for future Jira key mapping.
 */

export const PLAN_SCHEMA_VERSION = '1.0.0';

export const WI_TYPES = ['initiative', 'epic', 'story', 'task', 'bug', 'subtask'] as const;
export type WiType = (typeof WI_TYPES)[number];
export const REF_PREFIX: Record<WiType, string> = { initiative: 'INIT', epic: 'EPIC', story: 'STORY', task: 'TASK', bug: 'BUG', subtask: 'SUB' };
export const PREFIX_TYPE: Record<string, WiType> = Object.fromEntries(Object.entries(REF_PREFIX).map(([t, p]) => [p, t as WiType]));
/** Matches a work item reference with or without the leading @ (TASK-012, @STORY-003, EPIC-1042). */
export const WI_REF_RE = /@?\b(INIT|EPIC|STORY|TASK|BUG|SUB)-(\d{3,})\b/gi;
export const STANDARD_TYPES: WiType[] = ['story', 'task', 'bug'];
/** Allowed parent type for each child type (the canonical hierarchy). Kept as data so it can be mapped to a Jira project later. */
export const PARENT_OF: Record<WiType, WiType | null> = { initiative: null, epic: 'initiative', story: 'epic', task: 'epic', bug: 'epic', subtask: null };
export function allowedParent(child: WiType, parent: WiType | null): boolean {
  if (child === 'initiative') return parent === null;
  if (child === 'subtask') return parent === 'story' || parent === 'task' || parent === 'bug';
  return parent === PARENT_OF[child];
}

export const PRIORITIES = ['highest', 'high', 'medium', 'low'] as const;
export type Priority = (typeof PRIORITIES)[number];
export const FIBONACCI = [1, 2, 3, 5, 8, 13] as const;
export const CONFIDENCE = ['low', 'medium', 'high'] as const;
export const TRACE_BASIS = ['requirement', 'architecture', 'constraint', 'engineering-practice'] as const;

/** Engineering domains guide reasoning; they are not a fixed list of epics. */
export const DOMAINS = [
  'cloud-infrastructure',
  'infrastructure-as-code',
  'development-foundation',
  'ci-cd',
  'software-engineering',
  'data',
  'events',
  'security',
  'observability',
  'reliability',
  'quality',
  'operations',
  'documentation',
  'release',
] as const;
export type Domain = (typeof DOMAINS)[number];
export const DOMAIN_LABEL: Record<Domain, string> = {
  'cloud-infrastructure': 'Cloud infrastructure',
  'infrastructure-as-code': 'Infrastructure as code',
  'development-foundation': 'Development foundation',
  'ci-cd': 'CI/CD',
  'software-engineering': 'Software engineering',
  data: 'Database and data engineering',
  events: 'Events and asynchronous processing',
  security: 'Security and privacy',
  observability: 'Observability and telemetry',
  reliability: 'Reliability engineering',
  quality: 'Quality engineering',
  operations: 'Operations and incident management',
  documentation: 'Documentation',
  release: 'Release and maintenance',
};

export interface Estimate {
  hoursLow: number;
  hoursHigh: number;
  confidence: (typeof CONFIDENCE)[number];
  rationale: string;
}

export interface Trace {
  requirements: string[];
  decisions: string[];
  components: string[];
  constraints: string[];
  /** Why the item exists: a cited requirement, an architecture element, an organizational constraint, or established engineering practice. */
  basis: (typeof TRACE_BASIS)[number];
}

export interface WorkItem {
  /** Immutable internal identity (future mapping to Jira issue ids/keys). */
  uuid: string;
  /** Stable human-readable local reference (not a Jira key). */
  ref: string;
  type: WiType;
  parentRef: string | null;
  title: string;
  description: string;
  expectedOutcome: string;
  acceptanceCriteria: string[];
  implementationNotes: string | null;
  priority: Priority;
  role: string;
  domain: Domain | null;
  /** Relative complexity (Fibonacci) on standard-level items only. */
  storyPoints: number | null;
  /** The item's own effort estimate (leaf items; for parents it is informational and not counted). */
  estimate: Estimate | null;
  /** Deterministic rollup for items with children (or the item's own estimate for leaves). */
  rollup: { storyPoints: number; hoursLow: number; hoursHigh: number; countedFrom: 'own-estimate' | 'children' };
  externalWait: { days: number; reason: string } | null;
  /** Suggested sprint window (computed). Subtasks inherit their parent's. */
  sprint: number | null;
  sprintEnd: number | null;
  labels: string[];
  trace: Trace;
  /** Only for bugs: evidence of an actual existing defect. */
  bugEvidence: string | null;
  origin: 'ai' | 'user';
  createdInVersion: number;
  updatedInVersion: number;
  children: WorkItem[];
}

export type DependencyType = 'blocks' | 'relates-to';
export interface Dependency {
  id: string;
  type: DependencyType;
  /** For 'blocks': `from` blocks `to` (equivalently, `to` depends on / is blocked by `from`). */
  from: string;
  to: string;
  fromUuid: string;
  toUuid: string;
  reason: string;
  origin: 'ai' | 'user';
}

export interface TeamRole {
  role: string;
  count: number;
}

export interface PlanningAssumptions {
  team: TeamRole[];
  sprintWeeks: number;
  /** Focused engineering hours per engineer per working day. */
  hoursPerDay: number;
  /** Share of focused time planned for backlog work (the rest: meetings, support, reviews outside tickets). */
  utilization: number;
  startDate: string | null;
  /** Optional historical velocity in story points per sprint, used as a cross-check only. */
  velocity: number | null;
  /** Experienced engineers using AI-assisted development tools. */
  experience: string;
  tooling: string[];
  notes: string[];
  source: 'default' | 'user';
}

export interface Milestone {
  id: string;
  name: string;
  description: string;
  epicRefs: string[];
  sprint: number | null;
  date: string | null;
}

export interface SprintPlan {
  number: number;
  start: string | null;
  end: string | null;
  capacityHours: number;
  plannedHours: number;
  storyPoints: number;
  items: string[];
}

export interface Schedule {
  basis: string;
  sprints: SprintPlan[];
  milestones: Milestone[];
  criticalPath: { refs: string[]; hoursLow: number; hoursHigh: number };
  delivery: { sprintsExpected: number; sprintsLow: number; sprintsHigh: number; weeksLow: number; weeksHigh: number; startDate: string | null; endDateLow: string | null; endDateHigh: string | null; velocityCheck: string | null };
  epicWindows: { ref: string; startSprint: number | null; endSprint: number | null }[];
  parallelEpics: [string, string][];
  roleLoad: { role: string; hours: number; capacityPerSprint: number; utilization: number }[];
  externalWaits: { ref: string; days: number; reason: string }[];
  roleMapping: { from: string; to: string }[];
  warnings: string[];
}

export interface PlanSummary {
  counts: Record<WiType, number>;
  storyPoints: number;
  hours: { low: number; high: number };
  byRole: { role: string; hoursLow: number; hoursHigh: number; items: number }[];
  byDomain: { domain: string; items: number; storyPoints: number }[];
  estimatedSprints: number;
  note: string;
}

export interface Traceability {
  requirements: { id: string; statement: string; priority: string; items: string[] }[];
  uncovered: { id: string; statement: string; priority: string }[];
  engineeringPracticeItems: number;
  discrepancies: string[];
  removedInvalidReferences: number;
  note: string;
  /** Present on plans generated or repaired since coverage checking was added; older plans do not have it. */
  coverage?: PlanCoverage;
}

export type CoverageStatus = 'covered' | 'partial' | 'missing' | 'excluded' | 'superseded';
export interface CoverageRow {
  id: string;
  statement: string;
  priority: string;
  status: CoverageStatus;
  /** Stories, tasks and bugs that implement it / that verify it. Epics and the initiative never count. */
  implementedBy: string[];
  verifiedBy: string[];
  gap: string | null;
  /** rules = deterministic checks only; review = also confirmed (or refuted) by a model review of this exact work. */
  checkedBy: 'rules' | 'review';
}
export interface CoverageReview {
  verdict: 'covered' | 'partial' | 'missing';
  gap: string;
  /** Fingerprint of the work that was reviewed; the review lapses when that work changes. */
  signature: string;
}
export interface PlanCoverage {
  /** complete = no mandatory gap was found by the checks that ran. It is not a guarantee of semantic completeness. */
  status: 'complete' | 'needs-review';
  rows: CoverageRow[];
  /** Mandatory requirement IDs that are partial or missing. */
  openRequirements: string[];
  /** Epics that have no work item matching their objective. */
  openEpics: string[];
  /** Other findings to review: epics without matching work, components without work, likely duplicates, excluded scope. */
  findings: string[];
  repairRounds: number;
  reviewCompleted: boolean;
  reviews: Record<string, CoverageReview>;
  /** Work the model produced that could not be used; its requirements stay open until other work covers them. */
  rejectedItems: { title: string; reason: string; requirementIds: string[] }[];
  note: string;
}

/** Diagnostics of one generation or repair run. Identifiers and counts only: no prompts, PRD text or credentials. */
export interface PlanDiagnostics {
  calls: { stage: string; purpose: string; attempt: number; estimatedInputTokens: number; maxOutputTokens: number; promptTokens: number; completionTokens: number; usage: 'actual' | 'estimated' | 'unavailable'; finishReason: string; truncated: boolean; requirementIds: string[]; outcome: 'ok' | 'truncated' | 'invalid' | 'error' }[];
  requests: number;
  /** Tokens reported by the provider. */
  actualTokens: number;
  /** Estimate for generated replies the provider rejected without reporting usage. */
  estimatedTokens: number;
  truncations: number;
  retries: number;
  repairRounds: number;
  normalizedFields: string[];
  rejectedItems: { epicKey: string; title: string; reason: string; requirementIds: string[] }[];
  ownershipAssignedByApplication: string[];
  unresolved: string[];
  finalStatus: 'running' | 'complete' | 'needs-review' | 'stopped';
}

export interface RetiredRef {
  ref: string;
  uuid: string;
  type: WiType;
  title: string;
  action: 'removed' | 'merged' | 'split';
  version: number;
  into: string[];
  reason: string;
}

export interface PlanDoc {
  schemaVersion: string;
  kind: 'traceforge.engineering-plan';
  projectId: string;
  planId: string;
  planVersion: number;
  status: 'draft' | 'approved' | 'ready-for-jira-publishing';
  createdAt: string;
  generatedBy: { provider: string; model: string; mode: 'ai' | 'mock' };
  source: {
    product: string;
    designVersion: number;
    designApprovedAt: string;
    designFingerprint: string;
    prd: { title: string; fileName: string };
    approvedDesignPdf: string;
    engineeringPlanFile: string;
  };
  hierarchy: { levels: string[]; jiraIssueTypes: Record<WiType, string>; referenceNote: string };
  assumptions: PlanningAssumptions;
  initiative: WorkItem;
  dependencies: Dependency[];
  schedule: Schedule;
  summary: PlanSummary;
  traceability: Traceability;
  validation: { errors: string[]; warnings: string[] };
  history: { idCounters: Record<string, number>; retired: RetiredRef[]; planningNotes: string[] };
}

export interface PlanChange {
  request: string;
  summary: string;
  added: string[];
  modified: string[];
  removed: string[];
  notes: string[];
  operations: string[];
  sourceMessageId?: string;
}

export interface PlanRecord {
  projectId: string;
  version: number;
  planId: string;
  createdAt: string;
  kind: 'initial' | 'modification';
  request: string;
  summary: string;
  sourceDesignVersion: number;
  changes: PlanChange | null;
  doc: PlanDoc;
}
export type PlanInfo = Omit<PlanRecord, 'doc'>;

export interface PlanApproval {
  projectId: string;
  version: number;
  approvedAt: string;
  fingerprint: string;
}

export interface PlanRecommendation {
  id: string;
  summary: string;
  instruction: string;
  planVersion: number;
  at: string;
  status: 'pending' | 'executing' | 'applied' | 'superseded' | 'declined';
  messageId?: string;
  consumedBy?: string;
}

export interface PlanMeta {
  recommendations: PlanRecommendation[];
}

export interface PlanTurn {
  id: string;
  projectId: string;
  role: 'user' | 'assistant';
  at: string;
  text: string;
  kind?: 'answer' | 'change' | 'clarify' | 'conflict' | 'error' | 'info';
  planVersion: number;
  createdVersion?: number;
  clientId?: string;
  jobId?: string;
  replyTo?: string;
  refs?: string[];
  meta?: {
    model?: string;
    requests?: number;
    tokens?: number;
    intent?: string;
    access?: 'read' | 'write';
    added?: string[];
    modified?: string[];
    removed?: string[];
    recommendationIds?: string[];
    errorCode?: string;
    retryable?: boolean;
  };
}

// ───────────────────────── LLM output schemas (strict JSON) ─────────────────────────

const nstr = z.string().nullable();

export const EpicsOut = z.object({
  initiative: z.object({ title: z.string(), description: z.string(), businessObjective: z.string(), scope: z.array(z.string()), outcomes: z.array(z.string()) }),
  epics: z.array(
    z.object({
      key: z.string(),
      title: z.string(),
      domain: z.enum(DOMAINS),
      description: z.string(),
      expectedOutcome: z.string(),
      acceptanceCriteria: z.array(z.string()),
      priority: z.enum(PRIORITIES),
      requirementIds: z.array(z.string()),
      decisionIds: z.array(z.string()),
      componentIds: z.array(z.string()),
      basis: z.enum(TRACE_BASIS),
    }),
  ),
  milestones: z.array(z.object({ name: z.string(), description: z.string(), epicKeys: z.array(z.string()) })),
  toolingAssumptions: z.array(z.string()),
  planningNotes: z.array(z.string()),
});
export type EpicsOut = z.infer<typeof EpicsOut>;

export const SubtaskOut = z.object({ title: z.string(), description: z.string(), role: nstr, hoursLow: z.number(), hoursHigh: z.number() });

export const ItemOut = z.object({
  key: z.string(),
  type: z.enum(['story', 'task']),
  title: z.string(),
  description: z.string(),
  expectedOutcome: z.string(),
  acceptanceCriteria: z.array(z.string()),
  implementationNotes: nstr,
  priority: z.enum(PRIORITIES),
  role: z.string(),
  storyPoints: z.number(),
  hoursLow: z.number(),
  hoursHigh: z.number(),
  confidence: z.enum(CONFIDENCE),
  estimateRationale: z.string(),
  labels: z.array(z.string()),
  requirementIds: z.array(z.string()),
  decisionIds: z.array(z.string()),
  componentIds: z.array(z.string()),
  basis: z.enum(TRACE_BASIS),
  externalWaitDays: z.number().nullable(),
  externalWaitReason: nstr,
  blockedBy: z.array(z.string()),
  subtasks: z.array(SubtaskOut),
});
export type ItemOut = z.infer<typeof ItemOut>;
export const ItemsOut = z.object({ items: z.array(ItemOut) });

export const DepsOut = z.object({ dependencies: z.array(z.object({ from: z.string(), to: z.string(), type: z.enum(['blocks', 'relates-to']), reason: z.string() })) });

// ── Outline-first planning: the whole scope is identified (and checked) before any ticket is written ──

/** Compact epic: enough to assign ownership, no ticket prose. */
export const EpicOutlineSchema = z.object({
  key: z.string(),
  title: z.string(),
  objective: z.string(),
  domain: z.enum(DOMAINS),
  requirementIds: z.array(z.string()),
  componentIds: z.array(z.string()),
  decisionIds: z.array(z.string()),
  dependsOn: z.array(z.string()),
});
export type EpicOutline = z.infer<typeof EpicOutlineSchema>;
export const OutlineOut = z.object({ epics: z.array(EpicOutlineSchema) });
/** Gives unowned requirements an epic: an existing one, or a new one. */
export const OutlineExtendOut = z.object({ assignments: z.array(z.object({ requirementId: z.string(), epicKeys: z.array(z.string()) })), newEpics: z.array(EpicOutlineSchema) });
export const CharterOut = EpicsOut.pick({ initiative: true, milestones: true, toolingAssumptions: true, planningNotes: true });
export type CharterOut = z.infer<typeof CharterOut>;

const EpicDetail = z.object({ description: z.string(), expectedOutcome: z.string(), acceptanceCriteria: z.array(z.string()), priority: z.enum(PRIORITIES) });
export type EpicDetail = z.infer<typeof EpicDetail>;
export const EpicItemsOut = z.object({ epic: EpicDetail, items: z.array(ItemOut) });

/** Independent review of whether cited work really delivers each requirement. */
export const CoverageReviewOut = z.object({
  reviews: z.array(z.object({
    requirementId: z.string(),
    verdict: z.enum(['covered', 'partial', 'missing']),
    /** What is still missing, or "" when covered. */
    gap: z.string(),
    /** An existing item that already delivers it but does not cite it, with an exact quote as evidence. */
    unlinkedRef: nstr,
    evidence: nstr,
  })),
});

/** Targeted repair: only missing scope. Existing items can be extended, never rewritten. */
export const RepairOut = z.object({
  extensions: z.array(z.object({ ref: z.string(), requirementIds: z.array(z.string()), acceptanceCriteria: z.array(z.string()), subtasks: z.array(SubtaskOut) })),
  additions: z.array(z.object({ epicRef: z.string(), item: ItemOut })),
});

/** Item content for operations that create items (add, split parts, merge result). */
export const ItemSpecOut = z.object({
  type: z.enum(['epic', 'story', 'task', 'bug', 'subtask']),
  title: z.string(),
  description: z.string(),
  expectedOutcome: z.string(),
  acceptanceCriteria: z.array(z.string()),
  implementationNotes: nstr,
  priority: z.enum(PRIORITIES),
  role: z.string(),
  domain: z.enum(DOMAINS).nullable(),
  storyPoints: z.number().nullable(),
  hoursLow: z.number().nullable(),
  hoursHigh: z.number().nullable(),
  confidence: z.enum(CONFIDENCE).nullable(),
  estimateRationale: nstr,
  labels: z.array(z.string()),
  requirementIds: z.array(z.string()),
  decisionIds: z.array(z.string()),
  componentIds: z.array(z.string()),
  basis: z.enum(TRACE_BASIS),
  subtasks: z.array(SubtaskOut),
});
export type ItemSpec = z.infer<typeof ItemSpecOut>;

export const FieldPatchOut = z.object({
  title: nstr,
  description: nstr,
  expectedOutcome: nstr,
  acceptanceCriteria: z.array(z.string()).nullable(),
  implementationNotes: nstr,
  priority: z.enum(PRIORITIES).nullable(),
  role: nstr,
  storyPoints: z.number().nullable(),
  hoursLow: z.number().nullable(),
  hoursHigh: z.number().nullable(),
  confidence: z.enum(CONFIDENCE).nullable(),
  estimateRationale: nstr,
  labels: z.array(z.string()).nullable(),
  requirementIds: z.array(z.string()).nullable(),
  decisionIds: z.array(z.string()).nullable(),
  componentIds: z.array(z.string()).nullable(),
});
export type FieldPatch = z.infer<typeof FieldPatchOut>;

export const AssumptionPatchOut = z.object({
  teamSize: z.number().nullable(),
  team: z.array(z.object({ role: z.string(), count: z.number() })).nullable(),
  sprintWeeks: z.number().nullable(),
  hoursPerDay: z.number().nullable(),
  utilization: z.number().nullable(),
  startDate: nstr,
  velocity: z.number().nullable(),
});
export type AssumptionPatch = z.infer<typeof AssumptionPatchOut>;

export const OP_KINDS = ['add_item', 'update_item', 'remove_item', 'split_item', 'merge_items', 'move_item', 'add_dependency', 'remove_dependency', 'set_assumptions'] as const;
export type OpKind = (typeof OP_KINDS)[number];

export const PlanOpOut = z.object({
  op: z.enum(OP_KINDS),
  /** Target item (update/remove/split/move) or merge survivor. */
  ref: nstr,
  /** Items to merge into `ref`. */
  refs: z.array(z.string()).nullable(),
  /** New parent (add/move). */
  parentRef: nstr,
  /** Reorder: place before this sibling (move). */
  beforeRef: nstr,
  item: ItemSpecOut.nullable(),
  fields: FieldPatchOut.nullable(),
  parts: z.array(ItemSpecOut).nullable(),
  from: nstr,
  to: nstr,
  dependencyType: z.enum(['blocks', 'is-blocked-by', 'depends-on', 'relates-to']).nullable(),
  assumptions: AssumptionPatchOut.nullable(),
  reason: z.string(),
});
export type PlanOp = z.infer<typeof PlanOpOut>;

export const PlanOpsOut = z.object({
  understood: z.string(),
  action: z.enum(['apply', 'clarify', 'conflict', 'none']),
  message: z.string(),
  operations: z.array(PlanOpOut),
});
export type PlanOpsOut = z.infer<typeof PlanOpsOut>;

// ───────────────────────── Canonical document schema (validated before persistence) ─────────────────────────

const RefStr = z.string().regex(/^(INIT|EPIC|STORY|TASK|BUG|SUB)-\d{3,}$/);
const WorkItemSchema: z.ZodType<WorkItem> = z.lazy(() =>
  z.object({
    uuid: z.string().min(8),
    ref: RefStr,
    type: z.enum(WI_TYPES),
    parentRef: RefStr.nullable(),
    title: z.string().min(3),
    description: z.string(),
    expectedOutcome: z.string(),
    acceptanceCriteria: z.array(z.string()),
    implementationNotes: z.string().nullable(),
    priority: z.enum(PRIORITIES),
    role: z.string(),
    domain: z.enum(DOMAINS).nullable(),
    storyPoints: z.number().nullable(),
    estimate: z.object({ hoursLow: z.number(), hoursHigh: z.number(), confidence: z.enum(CONFIDENCE), rationale: z.string() }).nullable(),
    rollup: z.object({ storyPoints: z.number(), hoursLow: z.number(), hoursHigh: z.number(), countedFrom: z.enum(['own-estimate', 'children']) }),
    externalWait: z.object({ days: z.number(), reason: z.string() }).nullable(),
    sprint: z.number().nullable(),
    sprintEnd: z.number().nullable(),
    labels: z.array(z.string()),
    trace: z.object({ requirements: z.array(z.string()), decisions: z.array(z.string()), components: z.array(z.string()), constraints: z.array(z.string()), basis: z.enum(TRACE_BASIS) }),
    bugEvidence: z.string().nullable(),
    origin: z.enum(['ai', 'user']),
    createdInVersion: z.number().int(),
    updatedInVersion: z.number().int(),
    children: z.array(WorkItemSchema),
  }),
);

export const PlanDocSchema = z.object({
  schemaVersion: z.literal(PLAN_SCHEMA_VERSION),
  kind: z.literal('traceforge.engineering-plan'),
  projectId: z.string(),
  planId: z.string(),
  planVersion: z.number().int().positive(),
  status: z.enum(['draft', 'approved', 'ready-for-jira-publishing']),
  createdAt: z.string(),
  generatedBy: z.object({ provider: z.string(), model: z.string(), mode: z.enum(['ai', 'mock']) }),
  source: z.object({ product: z.string(), designVersion: z.number().int().positive(), designApprovedAt: z.string(), designFingerprint: z.string(), prd: z.object({ title: z.string(), fileName: z.string() }), approvedDesignPdf: z.string(), engineeringPlanFile: z.string() }),
  hierarchy: z.object({ levels: z.array(z.string()), jiraIssueTypes: z.record(z.string(), z.string()), referenceNote: z.string() }),
  assumptions: z.object({ team: z.array(z.object({ role: z.string(), count: z.number() })), sprintWeeks: z.number().positive(), hoursPerDay: z.number().positive(), utilization: z.number().positive().max(1), startDate: z.string().nullable(), velocity: z.number().nullable(), experience: z.string(), tooling: z.array(z.string()), notes: z.array(z.string()), source: z.enum(['default', 'user']) }),
  initiative: WorkItemSchema,
  dependencies: z.array(z.object({ id: z.string(), type: z.enum(['blocks', 'relates-to']), from: RefStr, to: RefStr, fromUuid: z.string(), toUuid: z.string(), reason: z.string(), origin: z.enum(['ai', 'user']) })),
  schedule: z.object({}).passthrough(),
  summary: z.object({}).passthrough(),
  traceability: z.object({}).passthrough(),
  validation: z.object({ errors: z.array(z.string()), warnings: z.array(z.string()) }),
  history: z.object({ idCounters: z.record(z.string(), z.number()), retired: z.array(z.object({}).passthrough()), planningNotes: z.array(z.string()) }),
});
