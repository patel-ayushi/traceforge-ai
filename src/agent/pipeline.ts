import type { Block, PrdDocument } from '../core/types';
import { computeCapacity, validateCapacityModel } from './capacity';
import { buildDiagrams } from './diagrams';
import type { LlmProvider } from './llm';
import { structuredCall, type CallStats } from './llmjson';
import { ANALYST_SYSTEM, analystUser, ARCHITECT_SYSTEM, ARCHITECTURE_TASK, architectureSummary, architectUser, DECISIONS_TASK, LINKS_TASK, prdLines, reqLines, WRITER_SYSTEM, writerUser } from './prompts';
import type { z } from 'zod';
import {
  AnalysisOut,
  ArchitectureOut,
  ArchitectureCoreOut,
  ArchitectureLinksOut,
  DecisionsOut,
  REQ_PREFIX,
  SectionsOut,
  type Analysis,
  type Architecture,
  type Assumption,
  type CapacityMetric,
  type Constraint,
  type Decision,
  type DesignState,
  type Requirement,
  type Section,
} from './schemas';
import { assembleSection, LLM_SECTION_IDS, SECTION_BY_ID, SECTION_DEFS, WRITER_BATCHES } from './sections';
import { checkArchitecture, checkConstraints } from './validate';

/**
 * Initial generation, staged so each model request stays small and every completed stage is checkpointed:
 *   1 analyse PRD (requirements, assumptions, capacity formulas) → 2 architecture → 3 decisions →
 *   4 sections in themed batches → 5 diagrams → 6 validation.
 */

export interface StageReporter {
  stage(id: string, status: 'running' | 'done' | 'skipped' | 'failed', detail?: string): void;
}

export interface GenContext {
  llm: LlmProvider;
  prd: PrdDocument;
  projectId: string;
  signal?: AbortSignal;
  stats: CallStats;
  progress: StageReporter;
  checkpoint: { get<T>(k: string): T | undefined; set(k: string, v: unknown): void };
}

export const GENERATION_STAGES = [
  { id: 'analyze', label: 'Analyzing your PRD' },
  { id: 'architecture', label: 'Evaluating architecture alternatives and designing components' },
  { id: 'model', label: 'Modelling interactions, data entities and workflows' },
  { id: 'decisions', label: 'Recording architecture decisions' },
  ...WRITER_BATCHES.map((_, i) => ({ id: `write-${i + 1}`, label: `Generating technical documentation (${i + 1}/${WRITER_BATCHES.length})` })),
  { id: 'diagrams', label: 'Rendering diagrams' },
  { id: 'validate', label: 'Validating architecture' },
];

// ───────────────────────── Normalisation helpers ─────────────────────────

/** Paragraphs that state volumes or rates (capacity inputs). Used to check the analysis captured them as PRD facts. */
const STATED_FIGURE = /(?<![\d.,])\d[\d,]*(?:\.\d+)?(?!\s*%)(?:\s*(?:k|m|million|thousand|billion))?\s+(?:[A-Za-z-]+\s+){0,2}?(?:users?|DAU|MAU|orders?|messages?|requests?|events?|transactions?|sessions?|connections?|devices?|rps|qps|tps|TB|GB|PB)\b|\b(?:per|\/)\s*(?:second|sec|minute|min|hour|day)\b/i;
export function statedFigureParagraphs(prd: PrdDocument, withheld: Set<string> = new Set()): string[] {
  return prd.sections.flatMap((s) => s.paragraphs.filter((p) => !withheld.has(p.id) && STATED_FIGURE.test(p.text)).map((p) => p.id));
}

const slugKey = (s: string) => s.toLowerCase().replace(/[^a-z0-9]+/g, '_').replace(/^_+|_+$/g, '').slice(0, 48) || 'value';
const pad = (n: number) => String(n).padStart(3, '0');

export function normaliseAnalysis(prd: PrdDocument, out: AnalysisOut, withheld: { id: string; section: string }[]): Pick<DesignState, 'analysis' | 'requirements' | 'assumptions' | 'capacityModel' | 'constraints'> {
  const paraIds = new Set(prd.sections.flatMap((s) => s.paragraphs.map((p) => p.id)));
  const withheldIds = new Set(withheld.map((w) => w.id));
  const cites = (ids: string[]) => [...new Set(ids.map((x) => x.replace(/^[[¶\s]+|[\]\s]+$/g, '')).filter((x) => paraIds.has(x) && !withheldIds.has(x)))];
  const counters: Record<string, number> = {};
  const seen = new Set<string>();
  const requirements: Requirement[] = [];
  let rejected = 0;
  for (const r of out.requirements) {
    const p = cites(r.paragraphIds);
    const key = r.statement.toLowerCase().replace(/\W+/g, ' ').trim();
    if (!p.length) { rejected++; continue; }
    if (seen.has(key)) continue;
    seen.add(key);
    const prefix = REQ_PREFIX[r.kind];
    counters[prefix] = (counters[prefix] ?? 0) + 1;
    requirements.push({ id: `${prefix}-${pad(counters[prefix])}`, kind: r.kind, statement: r.statement.trim(), priority: r.priority, paragraphIds: p, provenance: 'prd', tags: [...new Set(r.tags.map((t) => t.toLowerCase().trim()).filter(Boolean))].slice(0, 6), addedInVersion: 1 });
  }
  const usedKeys = new Set<string>();
  const assumptions: Assumption[] = [];
  for (const a of out.assumptions) {
    const key = slugKey(a.key);
    if (usedKeys.has(key)) continue;
    usedKeys.add(key);
    const p = cites(a.paragraphIds);
    const basis = a.basis === 'prd' && p.length ? 'prd' : 'assumption';
    const value = Number.isFinite(a.value) ? a.value : 0;
    assumptions.push({ id: `ASM-${pad(assumptions.length + 1)}`, key, label: a.label, value, unit: a.unit, low: Math.min(a.low, value), high: Math.max(a.high, value), basis, paragraphIds: basis === 'prd' ? p : [], rationale: basis === 'prd' || a.basis === 'assumption' ? a.rationale : `${a.rationale} (The model cited the PRD but no valid paragraph supports this value, so it is treated as an assumption.)`, confidence: basis === 'prd' ? 'high' : a.confidence });
  }
  const capacityModel: CapacityMetric[] = out.capacityModel.map((m) => ({ ...m, key: slugKey(m.key) }));
  const constraints: Constraint[] = out.statedConstraints
    .map((c) => ({ c, p: cites(c.paragraphIds) }))
    .filter((x) => x.p.length)
    .map(({ c, p }, i) => ({ id: `PREF-${pad(i + 1)}`, category: c.category, value: c.value, source: 'prd' as const, paragraphIds: p, sinceVersion: 1 }));
  const analysis: Analysis = {
    productName: out.productName,
    productType: out.productType,
    summary: out.summary,
    businessContext: out.businessContext,
    objectives: out.objectives.map((o, i) => ({ id: `OBJ-${pad(i + 1)}`, text: o.text, paragraphIds: cites(o.paragraphIds) })),
    personas: out.personas.map((p) => ({ ...p, paragraphIds: cites(p.paragraphIds) })),
    inScope: out.inScope,
    nonGoals: out.nonGoals.map((n) => ({ ...n, paragraphIds: cites(n.paragraphIds) })),
    issues: [
      ...out.issues.map((x, i) => ({ id: `ISS-${pad(i + 1)}`, kind: x.kind, text: x.text, paragraphIds: cites(x.paragraphIds) })),
      ...withheld.map((w, i) => ({ id: `ISS-${pad(out.issues.length + i + 1)}`, kind: 'untrusted-instruction' as const, text: `Paragraph ${w.id} (${w.section}) contains instructions addressed to AI systems. It was withheld from the model and never acted on.`, paragraphIds: [w.id] })),
    ],
    rejectedUncited: rejected,
  };
  return { analysis, requirements, assumptions, capacityModel, constraints };
}

/** Removes dangling references the model could not fix (recorded as warnings by the caller). */
export function repairArchitecture(a: Architecture, reqIds: Set<string>): Architecture {
  const seen = new Set<string>();
  const components = a.components
    .map((c) => ({ ...c, id: c.id.toLowerCase().replace(/[^a-z0-9-]+/g, '-').replace(/^-+|-+$/g, '').slice(0, 40) || 'component' }))
    .filter((c) => (seen.has(c.id) ? false : (seen.add(c.id), true)));
  const ids = new Set(components.map((c) => c.id));
  const firstStore = components.find((c) => c.kind === 'datastore')?.id;
  return {
    ...a,
    components: components.map((c) => ({ ...c, dependsOn: c.dependsOn.filter((d) => ids.has(d) && d !== c.id), requirementIds: c.requirementIds.filter((r) => reqIds.has(r)) })),
    relationships: a.relationships.filter((r) => ids.has(r.from) && ids.has(r.to)),
    entities: a.entities.filter((e) => ids.has(e.storeId) || firstStore).map((e) => (ids.has(e.storeId) ? e : { ...e, storeId: firstStore! })),
    workflows: a.workflows.map((w) => ({ ...w, requirementIds: w.requirementIds.filter((r) => reqIds.has(r)), steps: w.steps.filter((s) => ids.has(s.from) && ids.has(s.to)) })).filter((w) => w.steps.length),
  };
}

export function normaliseDecisions(out: z.infer<typeof DecisionsOut>, a: Architecture, reqIds: Set<string>, version: number, existing: Decision[] = []): Decision[] {
  const ids = new Set(a.components.map((c) => c.id));
  let next = existing.reduce((m, d) => Math.max(m, Number(d.id.slice(4)) || 0), 0);
  const byId = new Map(existing.map((d) => [d.id, d]));
  return out.decisions.map((d) => {
    const id = d.id && byId.has(d.id) ? d.id : `ADR-${pad(++next)}`;
    return { ...d, id, componentIds: d.componentIds.filter((c) => ids.has(c)), requirementIds: d.requirementIds.filter((r) => reqIds.has(r)), updatedInVersion: version };
  });
}

export function toBlocks(blocks: SectionsOut['sections'][number]['blocks']): Block[] {
  const out: Block[] = [];
  for (const b of blocks) {
    if (b.type === 'p' && b.text?.trim()) out.push({ type: 'p', text: b.text.trim() });
    else if (b.type === 'list' && b.items?.length) out.push({ type: 'list', items: b.items.filter((x) => x.trim()) });
    else if (b.type === 'table' && b.columns?.length && b.rows?.length) {
      const n = b.columns.length;
      out.push({ type: 'table', columns: b.columns, rows: b.rows.map((r) => (r.length >= n ? r.slice(0, n) : [...r, ...Array(n - r.length).fill('')])) });
    } else if (b.type === 'callout' && b.text?.trim()) out.push({ type: 'callout', tone: b.tone === 'warning' ? 'warning' : b.tone === 'assumption' ? 'assumption' : 'info', title: b.tone === 'warning' ? 'Caution' : b.tone === 'assumption' ? 'Assumption' : 'Note', text: b.text.trim() });
  }
  return out;
}

/** Writes a set of sections (batched by the caller). Missing sections are retried once individually. */
export async function writeSections(
  llm: LlmProvider,
  state: DesignState,
  ids: string[],
  opts: { signal?: AbortSignal; stats?: CallStats; projectId: string; retired?: string[]; changeNote?: string; cacheable?: boolean; purpose: string },
): Promise<Map<string, { blocks: Block[]; applicable: boolean; reason?: string }>> {
  const result = new Map<string, { blocks: Block[]; applicable: boolean; reason?: string }>();
  const run = async (batch: string[], purpose: string) => {
    const { value } = await structuredCall(llm, {
      role: 'technical-writer',
      purpose,
      name: 'design_sections',
      schema: SectionsOut,
      system: WRITER_SYSTEM,
      user: writerUser(state, batch, { retired: opts.retired, changeNote: opts.changeNote }),
      maxCompletionTokens: 900 + 520 * batch.length,
      minCompletionTokens: 600 + 300 * batch.length,
      signal: opts.signal,
      stats: opts.stats,
      projectId: opts.projectId,
      cacheable: opts.cacheable,
    });
    for (const s of value.sections) {
      if (!batch.includes(s.id) || result.has(s.id)) continue;
      const blocks = toBlocks(s.blocks);
      if (s.applicable && !blocks.length) continue;
      result.set(s.id, { blocks, applicable: s.applicable, reason: s.notApplicableReason ?? undefined });
    }
  };
  await run(ids, opts.purpose);
  const missing = ids.filter((id) => !result.has(id));
  if (missing.length && missing.length < ids.length) await run(missing, `${opts.purpose}:retry`);
  else if (missing.length) await run(missing.slice(0, Math.ceil(missing.length / 2)), `${opts.purpose}:retry`);
  return result;
}

export function placeholder(id: string, reason: string): { blocks: Block[]; applicable: boolean } {
  return { blocks: [{ type: 'callout', tone: 'warning', title: 'Not generated', text: `This section was not generated (${reason}). Ask the AI Architect to “regenerate the ${SECTION_BY_ID.get(id)?.title ?? id} section”.` }], applicable: true };
}

// ───────────────────────── Generation ─────────────────────────

export async function generateDesign(ctx: GenContext): Promise<DesignState> {
  const { llm, prd, signal, stats, progress, checkpoint } = ctx;
  const reqIdsOf = (rs: Requirement[]) => new Set(rs.map((r) => r.id));

  // 1. Requirements analysis
  let base = checkpoint.get<Pick<DesignState, 'analysis' | 'requirements' | 'assumptions' | 'capacityModel' | 'constraints'>>('analysis');
  if (!base) {
    progress.stage('analyze', 'running');
    const { lines, withheld } = prdLines(prd);
    const { value } = await structuredCall(llm, {
      role: 'requirements-analyst',
      purpose: 'analysis',
      name: 'prd_analysis',
      schema: AnalysisOut,
      system: ANALYST_SYSTEM,
      user: analystUser(prd, lines),
      maxCompletionTokens: 5200,
      minCompletionTokens: 3000,
      signal,
      stats,
      projectId: ctx.projectId,
      cacheable: true,
      validate: (v) => {
        const keys = v.assumptions.map((a) => slugKey(a.key));
        const p = validateCapacityModel(keys.map((k) => ({ key: k }) as Assumption), v.capacityModel.map((m) => ({ ...m, key: slugKey(m.key) })));
        if (v.requirements.length < 5) p.push('Too few requirements were extracted; extract every requirement the PRD states.');
        const stated = statedFigureParagraphs(prd, new Set(withheld.map((w) => w.id)));
        const cited = new Set(v.assumptions.filter((a) => a.basis === 'prd').flatMap((a) => a.paragraphIds.map((x) => x.replace(/^[[¶\s]+|[\]\s]+$/g, ''))));
        const missing = stated.filter((id) => !cited.has(id));
        if (missing.length) p.push(`The PRD states volumes or rates in ${missing.join(', ')} that are not captured as basis "prd" assumptions. Add them (cited) and use them directly in the capacity model.`);
        return p;
      },
    });
    base = normaliseAnalysis(prd, value, withheld);
    checkpoint.set('analysis', base);
  }
  const capacityProblems = validateCapacityModel(base.assumptions, base.capacityModel);
  const capacity = computeCapacity(base.assumptions, base.capacityModel);
  progress.stage('analyze', 'done', `${base.requirements.length} requirements, ${base.assumptions.length} assumptions, ${base.analysis.issues.length} issues`);
  const partial = { ...base, capacity };

  // 2. Architecture, in two calls: components first, then relationships, entities and workflows.
  let architecture = checkpoint.get<Architecture>('architecture');
  const warnings: string[] = [...capacityProblems];
  const reqIds = reqIdsOf(base.requirements);
  if (!architecture) {
    let core = checkpoint.get<z.infer<typeof ArchitectureCoreOut>>('architectureCore');
    if (!core) {
      progress.stage('architecture', 'running');
      const { value, problems } = await structuredCall(llm, {
        role: 'system-architect',
        purpose: 'architecture',
        name: 'architecture_components',
        schema: ArchitectureCoreOut,
        system: ARCHITECT_SYSTEM,
        user: architectUser(partial, ARCHITECTURE_TASK),
        maxCompletionTokens: 4600,
        minCompletionTokens: 2800,
        signal,
        stats,
        projectId: ctx.projectId,
        cacheable: true,
        validate: (v) => {
          const a = { ...v, relationships: [], entities: [], workflows: [] };
          return [...checkArchitecture(a, reqIds), ...checkConstraints(a, base!.constraints)];
        },
      });
      core = value;
      if (problems.length) warnings.push(...problems.map((p) => `Architecture (auto-repaired): ${p}`));
      checkpoint.set('architectureCore', core);
    }
    progress.stage('architecture', 'done', `${core.components.length} components on ${core.platform.provider}`);
    progress.stage('model', 'running');
    const coreArch: Architecture = { ...core, relationships: [], entities: [], workflows: [] };
    const { value: links, problems } = await structuredCall(llm, {
      role: 'system-architect',
      purpose: 'architecture-model',
      name: 'architecture_model',
      schema: ArchitectureLinksOut,
      system: ARCHITECT_SYSTEM,
      user: [LINKS_TASK, `PRODUCT: ${base.analysis.productName} — ${base.analysis.summary}`, architectureSummary(coreArch), `REQUIREMENTS:\n${reqLines(base.requirements, { max: 40, statementChars: 100 })}`].join('\n\n'),
      maxCompletionTokens: 3600,
      minCompletionTokens: 1800,
      signal,
      stats,
      projectId: ctx.projectId,
      cacheable: true,
      validate: (v) => checkArchitecture({ ...coreArch, ...v }, reqIds),
    });
    architecture = repairArchitecture({ ...coreArch, ...links }, reqIds);
    if (problems.length) warnings.push(...problems.map((p) => `Architecture model (auto-repaired): ${p}`));
    checkpoint.set('architecture', architecture);
  } else progress.stage('architecture', 'done', `${architecture.components.length} components on ${architecture.platform.provider}`);
  progress.stage('model', 'done', `${architecture.relationships.length} interactions, ${architecture.entities.length} entities, ${architecture.workflows.length} workflows`);

  // 3. Decisions
  let decisions = checkpoint.get<Decision[]>('decisions');
  if (!decisions) {
    progress.stage('decisions', 'running');
    const { value } = await structuredCall(llm, {
      role: 'system-architect',
      purpose: 'decisions',
      name: 'decisions',
      schema: DecisionsOut,
      system: ARCHITECT_SYSTEM,
      user: architectUser(partial, DECISIONS_TASK, `ARCHITECTURE:\n${architectureSummary(architecture)}`),
      maxCompletionTokens: 4200,
      minCompletionTokens: 2400,
      signal,
      stats,
      projectId: ctx.projectId,
      cacheable: true,
    });
    decisions = normaliseDecisions(value, architecture, reqIdsOf(base.requirements), 1);
    checkpoint.set('decisions', decisions);
  }
  progress.stage('decisions', 'done', `${decisions.length} ADRs`);

  const state: DesignState = { ...partial, architecture, decisions, diagrams: buildDiagrams(architecture), sections: [], validation: { ok: true, warnings: [] } };

  // 4. Sections in themed batches (checkpointed per batch)
  const written = new Map<string, { blocks: Block[]; applicable: boolean; reason?: string }>(Object.entries(checkpoint.get<Record<string, { blocks: Block[]; applicable: boolean; reason?: string }>>('sections') ?? {}));
  for (let i = 0; i < WRITER_BATCHES.length; i++) {
    const id = `write-${i + 1}`;
    const todo = WRITER_BATCHES[i].filter((s) => !written.has(s));
    if (!todo.length) { progress.stage(id, 'done'); continue; }
    progress.stage(id, 'running', todo.map((s) => SECTION_BY_ID.get(s)!.title).join(', '));
    const res = await writeSections(llm, state, todo, { signal, stats, projectId: ctx.projectId, purpose: `sections:${i + 1}`, cacheable: true });
    for (const [k, v] of res) written.set(k, v);
    checkpoint.set('sections', Object.fromEntries(written));
    progress.stage(id, 'done', `${res.size} of ${todo.length} sections written`);
  }
  for (const id of LLM_SECTION_IDS) if (!written.has(id)) { written.set(id, placeholder(id, 'the model did not return it')); warnings.push(`Section ${SECTION_BY_ID.get(id)!.title} was not generated.`); }

  // 5. Diagrams + 6. validation
  progress.stage('diagrams', 'running');
  state.sections = SECTION_DEFS.map((d) => assembleSection(d.id, state, d.source === 'deterministic' ? null : written.get(d.id) ?? { blocks: [], applicable: true }, 1)) as Section[];
  const diagramProblems = state.diagrams.flatMap((d) => d.problems.map((p) => `${d.title}: ${p}`));
  progress.stage('diagrams', 'done', `${state.diagrams.length} diagrams`);
  progress.stage('validate', 'running');
  warnings.push(...checkArchitecture(architecture, reqIdsOf(base.requirements)), ...checkConstraints(architecture, base.constraints), ...diagramProblems, ...capacity.filter((c) => c.value === null).map((c) => `Capacity metric ${c.key}: ${c.error}`));
  state.validation = { ok: warnings.length === 0, warnings: [...new Set(warnings)] };
  progress.stage('validate', 'done', warnings.length ? `${warnings.length} warning(s)` : 'No problems found');
  return state;
}
