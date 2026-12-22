import type { Block } from '../core/types';
import { computeCapacity } from './capacity';
import { buildDiagrams } from './diagrams';
import type { LlmProvider } from './llm';
import { structuredCall, type CallStats } from './llmjson';
import { normaliseDecisions, placeholder, repairArchitecture, writeSections } from './pipeline';
import { ADR_UPDATE_TASK, ARCHITECT_SYSTEM, architectureSummary, constraintLines, detailUser, LINKS_TASK, plannerUser, reqLines, trunc } from './prompts';
import { ArchitectureLinksOut, ChangeOutlineOut, ComponentPatchesOut, DecisionsOut, DeploymentOut, type ChangePlanOut, type Architecture, type Component, type ComponentPatch, type ConstraintCategory, type Decision, type DesignState, type VersionChange } from './schemas';
import { assembleSection, LLM_SECTION_IDS, refreshDeterministic, SECTION_BY_ID, SECTION_DEFS } from './sections';
import { applySupersession, changedFacets, checkArchitecture, checkConstraints, cloudOf, findTerms, foreignCloudTerms, sectionsMentioning } from './validate';

/**
 * Generic, dependency-aware architecture modification engine. No migration is special-cased: the architect model
 * re-plans the affected parts of the design against the requirements and constraints, the harness validates and
 * applies the plan to a staged copy, rewrites only the dependent sections, re-validates, and returns a new state.
 * Nothing is persisted here; the caller commits the staged state atomically as a new version.
 */

export interface ChangeInput {
  instruction: string;
  userMessage: string;
  assumptionUpdates: { key: string; value: number; reason?: string }[];
  constraintUpdates: { category: ConstraintCategory; value: string; action: 'set' | 'remove' }[];
  explain: boolean;
}

export type ChangeOutcome =
  | { kind: 'applied'; state: DesignState; changes: VersionChange }
  | { kind: 'conflict'; understood: string; explanation: string; requirementIds: string[]; alternatives: string[] }
  | { kind: 'noop'; message: string };

export interface ChangeContext {
  llm: LlmProvider;
  projectId: string;
  signal?: AbortSignal;
  stats: CallStats;
  progress: (stage: string, status: 'running' | 'done' | 'skipped', detail?: string) => void;
}

export const CHANGE_STAGES = [
  { id: 'understand', label: 'Understanding your request' },
  { id: 'plan', label: 'Re-evaluating affected architecture' },
  { id: 'decisions', label: 'Updating architecture decisions' },
  { id: 'sections', label: 'Updating affected architecture sections' },
  { id: 'diagrams', label: 'Rendering diagrams' },
  { id: 'validate', label: 'Validating architecture' },
  { id: 'save', label: 'Saving new version' },
];

const pad = (n: number) => String(n).padStart(3, '0');

/** Merges a field-level patch into a component; a new component needs at least name, kind, technology and hosting. */
export function mergePatch(cur: Component | undefined, p: ComponentPatch): Component | null {
  const pick = <K extends keyof Component>(k: K, dflt: Component[K]): Component[K] => ((p as Record<string, unknown>)[k] ?? cur?.[k] ?? dflt) as Component[K];
  if (!cur && !(p.name && p.kind && p.technology && p.hosting)) return null;
  return {
    id: p.id,
    name: pick('name', p.id),
    kind: pick('kind', 'other'),
    technology: pick('technology', ''),
    hosting: pick('hosting', ''),
    language: p.language !== null ? p.language : cur?.language ?? null,
    responsibilities: pick('responsibilities', []),
    interfaces: pick('interfaces', []),
    inputs: pick('inputs', []),
    outputs: pick('outputs', []),
    dataOwned: pick('dataOwned', []),
    dependsOn: pick('dependsOn', []),
    scaling: pick('scaling', ''),
    failureBehavior: pick('failureBehavior', ''),
    operations: pick('operations', ''),
    requirementIds: pick('requirementIds', []),
  };
}

const CLOUD_NAMES = { aws: 'Amazon Web Services', azure: 'Microsoft Azure', gcp: 'Google Cloud' } as const;

const NULL_PATCH = { name: null, kind: null, language: null, responsibilities: null, interfaces: null, inputs: null, outputs: null, dataOwned: null, dependsOn: null, scaling: null, failureBehavior: null, operations: null, requirementIds: null, technology: null, hosting: null };

type PlanLike = Pick<ChangePlanOut, 'platform' | 'style' | 'removeComponentIds' | 'upsertComponents' | 'relationships' | 'entities' | 'workflows' | 'deployment'>;

function applyPlan(a: Architecture, plan: PlanLike, warnings: string[] = []): Architecture {
  const removed = new Set(plan.removeComponentIds);
  const comps = a.components.filter((c) => !removed.has(c.id));
  for (const u of plan.upsertComponents) {
    const i = comps.findIndex((c) => c.id === u.id);
    const merged = mergePatch(i >= 0 ? comps[i] : undefined, u);
    if (!merged) { warnings.push(`New component "${u.id}" was proposed without name, kind, technology and hosting; it was not added.`); continue; }
    if (i >= 0) comps[i] = merged;
    else comps.push(merged);
  }
  return {
    ...a,
    platform: plan.platform ?? a.platform,
    style: plan.style?.style ?? a.style,
    styleRationale: plan.style?.styleRationale ?? a.styleRationale,
    components: comps,
    relationships: plan.relationships ?? a.relationships,
    entities: plan.entities ?? a.entities,
    workflows: plan.workflows ?? a.workflows,
    deployment: plan.deployment ?? a.deployment,
  };
}

function diffChanges(base: DesignState, next: DesignState, plan: { understood: string; changeReasons: VersionChange['reasons'] } | null, request: string): VersionChange {
  const bc = new Map(base.architecture.components.map((c) => [c.id, c]));
  const nc = new Map(next.architecture.components.map((c) => [c.id, c]));
  const componentsChanged: VersionChange['componentsChanged'] = [];
  for (const c of next.architecture.components) {
    const o = bc.get(c.id);
    if (!o) componentsChanged.push({ id: c.id, name: c.name, to: c.technology, action: 'added' });
    else if (JSON.stringify(o) !== JSON.stringify(c)) componentsChanged.push({ id: c.id, name: c.name, from: o.technology, to: c.technology, action: 'changed' });
  }
  for (const c of base.architecture.components) if (!nc.has(c.id)) componentsChanged.push({ id: c.id, name: c.name, from: c.technology, action: 'removed' });
  const bd = new Map(base.decisions.map((d) => [d.id, d]));
  const decisionsChanged = next.decisions.filter((d) => JSON.stringify(bd.get(d.id)) !== JSON.stringify(d)).map((d) => ({ id: d.id, title: d.title, from: bd.get(d.id)?.chosen, to: d.chosen }));
  for (const d of base.decisions) if (!next.decisions.some((x) => x.id === d.id)) decisionsChanged.push({ id: d.id, title: d.title, from: d.chosen, to: 'retired' });
  const bs = new Map(base.sections.map((s) => [s.id, s.hash]));
  const sectionsChanged = next.sections.filter((s) => bs.get(s.id) !== s.hash).map((s) => ({ id: s.id, title: `${s.number}. ${s.title}` }));
  const ba = new Map(base.assumptions.map((a) => [a.key, a.value]));
  const assumptionsChanged = next.assumptions.filter((a) => ba.get(a.key) !== a.value).map((a) => ({ key: a.key, from: ba.get(a.key), to: a.value }));
  const constraintsChanged: VersionChange['constraintsChanged'] = [];
  const cats = new Set([...base.constraints, ...next.constraints].map((c) => c.category));
  for (const cat of cats) {
    const f = base.constraints.filter((c) => c.category === cat).map((c) => c.value).join(', ');
    const t = next.constraints.filter((c) => c.category === cat).map((c) => c.value).join(', ');
    if (f !== t) constraintsChanged.push({ category: cat, from: f || undefined, to: t || undefined });
  }
  return {
    request,
    summary: (plan?.understood ?? request).slice(0, 220),
    componentsChanged,
    decisionsChanged,
    sectionsChanged,
    assumptionsChanged,
    constraintsChanged,
    reasons: plan?.changeReasons ?? [],
    validationWarnings: next.validation.warnings,
  };
}

export async function applyChange(ctx: ChangeContext, base: DesignState, newVersion: number, input: ChangeInput): Promise<ChangeOutcome> {
  const { llm, signal, stats, progress } = ctx;
  const staged: DesignState = structuredClone(base);
  const notes: string[] = [];
  progress('understand', 'running');

  // Deterministic parts first: constraints and assumptions, then capacity.
  for (const u of input.constraintUpdates) {
    const value = u.value.trim().slice(0, 120);
    const existing = staged.constraints.filter((c) => c.category === u.category);
    if (u.action === 'remove') {
      if (existing.length) notes.push(`Removed constraint ${u.category}: ${existing.map((c) => c.value).join(', ')}`);
      staged.constraints = staged.constraints.filter((c) => c.category !== u.category);
      continue;
    }
    if (existing.length === 1 && existing[0].value.toLowerCase() === value.toLowerCase()) continue;
    const next = staged.constraints.reduce((m, c) => Math.max(m, Number(c.id.slice(5)) || 0), 0) + 1;
    staged.constraints = [...staged.constraints.filter((c) => c.category !== u.category), { id: `PREF-${pad(next)}`, category: u.category, value, source: 'user', paragraphIds: [], sinceVersion: newVersion }];
    notes.push(`Organizational constraint set — ${u.category}: ${value}`);
  }
  // PRD requirements overridden by a user-stated cloud constraint are marked superseded (and un-marked when no longer in conflict).
  {
    const sup = applySupersession(staged.requirements, staged.constraints, newVersion);
    staged.requirements = sup.requirements;
    const now = sup.changed.filter((id) => staged.requirements.find((r) => r.id === id)?.supersededBy);
    const cleared = sup.changed.filter((id) => !now.includes(id));
    if (now.length) notes.push(`PRD requirement(s) superseded by the organizational constraint: ${now.join(', ')}`);
    if (cleared.length) notes.push(`PRD requirement(s) no longer superseded: ${cleared.join(', ')}`);
  }
  for (const u of input.assumptionUpdates) {
    if (!Number.isFinite(u.value)) continue;
    const key = u.key.toLowerCase().replace(/[^a-z0-9]+/g, '_');
    const a = staged.assumptions.find((x) => x.key === key) ?? staged.assumptions.find((x) => x.label.toLowerCase().includes(u.key.toLowerCase().replace(/_/g, ' ')));
    if (a) {
      if (a.value === u.value) continue;
      notes.push(`Assumption ${a.id} ${a.key}: ${a.value} → ${u.value} (set by user)`);
      Object.assign(a, { value: u.value, low: Math.min(a.low, u.value), high: Math.max(a.high, u.value), basis: 'user', confidence: 'high', rationale: u.reason ? `Set by the user: ${u.reason}` : 'Set by the user in the Studio.' });
    } else {
      staged.assumptions.push({ id: `ASM-${pad(staged.assumptions.length + 1)}`, key, label: u.key.replace(/_/g, ' '), value: u.value, unit: '', low: u.value, high: u.value, basis: 'user', paragraphIds: [], rationale: u.reason ?? 'Set by the user in the Studio.', confidence: 'high' });
      notes.push(`New assumption ${key} = ${u.value} (set by user)`);
    }
  }
  staged.capacity = computeCapacity(staged.assumptions, staged.capacityModel);
  progress('understand', 'done', notes.length ? notes.join('; ') : undefined);

  // Stage A: the architect re-plans the affected design as a compact outline.
  progress('plan', 'running');
  const reqIds = new Set(staged.requirements.map((r) => r.id));
  const { value: outline } = await structuredCall(llm, {
    role: 'system-architect',
    purpose: 'change-plan',
    name: 'change_outline',
    schema: ChangeOutlineOut,
    system: ARCHITECT_SYSTEM,
    user: plannerUser(base, staged, input.instruction, input.userMessage, notes),
    maxCompletionTokens: 3200,
    minCompletionTokens: 1400,
    signal,
    stats,
    projectId: ctx.projectId,
  });
  if (!outline.feasible && outline.conflict) {
    progress('plan', 'done', 'Conflict with a mandatory requirement');
    return { kind: 'conflict', understood: outline.understood, explanation: outline.conflict.explanation, requirementIds: outline.conflict.requirementIds, alternatives: outline.conflict.alternatives };
  }
  const byId = new Map(staged.architecture.components.map((c) => [c.id, c]));
  const plan = {
    understood: outline.understood,
    decisionChanges: [...outline.decisionChanges],
    retireDecisionIds: [...outline.retireDecisionIds],
    retiredTerms: [...outline.retiredTerms],
    affectedSectionIds: [...outline.affectedSectionIds],
    changeReasons: outline.componentChanges.filter((c) => byId.has(c.id)).map((c) => ({ subject: byId.get(c.id)!.name, from: byId.get(c.id)!.technology, to: c.technology, reason: c.reason })),
  };
  const warnings: string[] = [];
  let arch = applyPlan(
    staged.architecture,
    {
      platform: outline.platform,
      style: outline.style,
      removeComponentIds: outline.removeComponentIds,
      upsertComponents: [
        ...outline.componentChanges.filter((c) => byId.has(c.id)).map((c) => ({ ...NULL_PATCH, id: c.id, technology: c.technology, hosting: c.hosting, language: c.language })),
        ...outline.newComponents,
      ],
      relationships: null,
      entities: null,
      workflows: null,
      deployment: outline.deployment,
    },
    warnings,
  );
  progress('plan', 'running', `${outline.componentChanges.length} component(s) changing, ${outline.newComponents.length} new, ${outline.removeComponentIds.length} removed`);

  // Retired vocabulary: what the outline retired, replaced technologies, and the other clouds' products if a cloud is mandated.
  const cloud = cloudOf(staged.constraints);
  // The platform is fully determined by a mandated cloud: enforce it deterministically rather than relying on the
  // outline to restate it (a live run on 2026-12-19 returned platform: null and left "Amazon Web Services" in place).
  if (cloud && arch.platform.cloudKey !== cloud) {
    const regions = staged.constraints.filter((c) => c.category === 'region').map((c) => c.value);
    arch = { ...arch, platform: { provider: CLOUD_NAMES[cloud], cloudKey: cloud, regions, regionStrategy: arch.platform.regionStrategy } };
    notes.push(`Platform set to ${CLOUD_NAMES[cloud]} by the organizational constraint`);
  }
  const replacedTech = outline.componentChanges.map((c) => byId.get(c.id)?.technology).filter((t): t is string => !!t);
  const stale = () => [...new Set([...plan.retiredTerms, ...replacedTech].map((t) => t.trim()).filter((t) => t.length > 1 && !arch.components.some((c) => `${c.technology}`.toLowerCase().includes(t.toLowerCase()))))];
  const vocab = () => [...stale(), ...(cloud ? foreignCloudTerms(cloud) : [])];
  const compText = (c: Component) => [c.technology, c.hosting, c.scaling, c.failureBehavior, c.operations, ...c.interfaces, ...c.inputs, ...c.outputs, ...c.responsibilities].join(' | ');

  // Stage B: refresh descriptive fields only where they still describe retired or non-compliant technology.
  const detail = async (ids: string[], problemsFor: (id: string) => string[], label: string) => {
    for (let i = 0; i < ids.length; i += 6) {
      const batch = ids.slice(i, i + 6);
      progress('plan', 'running', `${label}: ${batch.join(', ')}`);
      const view = { ...staged, architecture: arch };
      const { value } = await structuredCall(llm, {
        role: 'system-architect',
        purpose: `change-details:${i / 6 + 1}`,
        name: 'component_patches',
        schema: ComponentPatchesOut,
        system: ARCHITECT_SYSTEM,
        user: detailUser(view, batch, plan.understood, batch.flatMap(problemsFor), stale()),
        maxCompletionTokens: 600 + 300 * batch.length,
        minCompletionTokens: 400 + 200 * batch.length,
        signal,
        stats,
        projectId: ctx.projectId,
      });
      arch = applyPlan(arch, { platform: null, style: null, removeComponentIds: [], upsertComponents: value.components.filter((c) => batch.includes(c.id)), relationships: null, entities: null, workflows: null, deployment: null }, warnings);
    }
  };
  const changedIds = new Set([...outline.componentChanges.map((c) => c.id), ...outline.newComponents.map((c) => c.id)]);
  const detailNotes = new Map(outline.componentChanges.filter((c) => c.details && byId.has(c.id)).map((c) => [c.id, c.details!]));
  const needsDetail = arch.components.filter((c) => detailNotes.has(c.id) || findTerms(compText(c), vocab()).length).map((c) => c.id);
  if (needsDetail.length) await detail(needsDetail, (id) => {
    const c = arch.components.find((x) => x.id === id);
    const hits = c ? findTerms(compText(c), vocab()) : [];
    return [...(detailNotes.has(id) ? [`${id}: ${detailNotes.get(id)}`] : []), ...(hits.length ? [`${id} still mentions ${hits.join(', ')}`] : [])];
  }, 'Updating component details');

  // Deployment notes are revisited when they still name retired or non-compliant technology, even if the outline left them alone.
  const deployText = () => [...arch.deployment.environments, ...arch.deployment.notes].join(' | ');
  if (findTerms(deployText(), vocab()).length) {
    progress('plan', 'running', 'Updating deployment notes');
    const { value: dep } = await structuredCall(llm, {
      role: 'system-architect',
      purpose: 'change-deployment',
      name: 'deployment',
      schema: DeploymentOut,
      system: ARCHITECT_SYSTEM,
      user: [
        'Rewrite the deployment description (environments and short notes) so it is accurate for the revised design and complies with the organizational constraints. Keep what is still true; replace anything that names retired or non-compliant technology. Notes under 20 words each, at most 5.',
        `CHANGE: ${plan.understood}`,
        `PLATFORM: ${arch.platform.provider}; regions ${arch.platform.regions.join(', ') || 'n/a'}`,
        `ORGANIZATIONAL CONSTRAINTS:\n${constraintLines(staged.constraints)}`,
        `MUST NOT APPEAR: ${findTerms(deployText(), vocab()).join(', ')}`,
        `COMPONENTS (id: technology @ hosting): ${arch.components.map((c) => `${c.id}: ${trunc(c.technology, 40)} @ ${trunc(c.hosting, 30)}`).join('; ')}`,
        `CURRENT DEPLOYMENT (JSON): ${JSON.stringify(arch.deployment)}`,
      ].join('\n\n'),
      maxCompletionTokens: 900,
      minCompletionTokens: 500,
      signal,
      stats,
      projectId: ctx.projectId,
    });
    arch = { ...arch, deployment: dep };
  }

  // Stage C: relationships, entities and workflows only when they are affected.
  const linkText = [...arch.relationships.map((r) => r.label), ...arch.workflows.flatMap((w) => [w.description, ...w.steps.map((st) => st.action)]), ...arch.entities.map((e) => e.name)].join(' | ');
  const ids = new Set(arch.components.map((c) => c.id));
  const brokenLinks = arch.relationships.some((r) => !ids.has(r.from) || !ids.has(r.to)) || arch.workflows.some((w) => w.steps.some((st) => !ids.has(st.from) || !ids.has(st.to))) || arch.entities.some((e) => !ids.has(e.storeId));
  if (outline.modelChange || outline.newComponents.length || outline.removeComponentIds.length || brokenLinks || findTerms(linkText, vocab()).length) {
    progress('plan', 'running', 'Revising interactions, data entities and workflows');
    const { value: links } = await structuredCall(llm, {
      role: 'system-architect',
      purpose: 'change-model',
      name: 'architecture_model',
      schema: ArchitectureLinksOut,
      system: ARCHITECT_SYSTEM,
      user: [LINKS_TASK, `CHANGE: ${plan.understood}${outline.modelChange ? ` ${outline.modelChange}` : ''}`, stale().length ? `RETIRED (must not appear): ${stale().join(', ')}` : '', `PRODUCT: ${staged.analysis.productName} — ${staged.analysis.summary}`, architectureSummary({ ...arch, relationships: [], entities: [], workflows: [] }), `CURRENT ENTITIES: ${arch.entities.map((e) => `${e.name} in ${e.storeId}: ${e.fields.map((f) => f.name).join(', ')}`).join(' | ')}`, `REQUIREMENTS:\n${reqLines(staged.requirements, { max: 30, statementChars: 90 })}`].filter(Boolean).join('\n\n'),
      maxCompletionTokens: 3600,
      minCompletionTokens: 1800,
      signal,
      stats,
      projectId: ctx.projectId,
    });
    arch = { ...arch, ...links };
  }

  // Bounded correction: components that still violate constraints or reference unknown ids get one targeted fix.
  // Up to two bounded correction rounds, each limited to the components that still fail.
  let problems = [...checkArchitecture(arch, reqIds), ...checkConstraints(arch, staged.constraints)];
  for (let round = 1; round <= 2; round++) {
    const offending = arch.components.filter((c) => problems.some((p) => p.includes(` ${c.id} `) || p.includes(`"${c.id}"`)) || findTerms(compText(c), vocab()).length).map((c) => c.id);
    if (!offending.length) break;
    await detail(offending, (id) => {
      const c = arch.components.find((x) => x.id === id)!;
      const hits = findTerms(compText(c), vocab());
      return [...problems.filter((p) => p.includes(` ${id} `) || p.includes(`"${id}"`)), ...(hits.length ? [`${id} still mentions ${hits.join(', ')}; replace with a compliant equivalent (technology and hosting included)`] : [])];
    }, `Correcting ${offending.length} component(s)${round > 1 ? ' (second pass)' : ''}`);
    problems = [...checkArchitecture(arch, reqIds), ...checkConstraints(arch, staged.constraints)];
  }
  staged.architecture = repairArchitecture(arch, reqIds);
  warnings.push(...problems.map((p) => `Unresolved after correction: ${p}`));
  progress('plan', 'done', `${changedIds.size} component(s) changed, ${outline.removeComponentIds.length} removed`);

  // Decisions: rewrite affected ADRs, retire obsolete ones.
  progress('decisions', 'running');
  const oldTech = base.architecture.components.filter((c) => !staged.architecture.components.some((n) => n.technology === c.technology)).map((c) => c.technology);
  const retired = [...new Set([...plan.retiredTerms, ...oldTech].map((t) => t.trim()).filter((t) => t.length > 1 && !staged.architecture.components.some((c) => c.technology.toLowerCase().includes(t.toLowerCase()))))];
  const removedIds = new Set(base.architecture.components.filter((c) => !staged.architecture.components.some((n) => n.id === c.id)).map((c) => c.id));
  const retireIds = new Set(plan.retireDecisionIds);
  const toRewrite = new Map<string, { title: string; newChoice: string; reason: string } | null>();
  for (const d of plan.decisionChanges) if (!d.id || !retireIds.has(d.id)) toRewrite.set(d.id && staged.decisions.some((x) => x.id === d.id) ? d.id : `new:${d.title}`, { title: d.title, newChoice: d.newChoice, reason: d.reason });
  // Dependency rule: an ADR is rewritten when it references a removed component, chooses a retired technology,
  // or (under a mandated cloud) its title/choice names another cloud's product — even if the outline forgot it.
  const foreign = cloud ? foreignCloudTerms(cloud) : [];
  for (const d of staged.decisions)
    if (!retireIds.has(d.id) && !toRewrite.has(d.id) && (d.componentIds.some((c) => removedIds.has(c)) || retired.some((t) => d.chosen.toLowerCase().includes(t.toLowerCase())) || findTerms(`${d.title} | ${d.chosen}`, foreign).length)) toRewrite.set(d.id, null);
  let decisions: Decision[] = staged.decisions.filter((d) => !retireIds.has(d.id));
  const keys = [...toRewrite.keys()];
  for (let i = 0; i < keys.length; i += 4) {
    const batch = keys.slice(i, i + 4);
    const spec = batch
      .map((k) => {
        const cur = decisions.find((d) => d.id === k);
        const ch = toRewrite.get(k);
        return `${cur ? `EXISTING ${cur.id}: ${JSON.stringify({ category: cur.category, title: cur.title, chosen: cur.chosen, requirementIds: cur.requirementIds })}` : `NEW ADR (id null): ${ch?.title}`}${ch ? `\n  New choice: ${ch.newChoice}. Reason: ${ch.reason}` : '\n  Re-evaluate: the components or technologies it referenced changed.'}`;
      })
      .join('\n');
    const relReqs = new Set(batch.flatMap((k) => decisions.find((d) => d.id === k)?.requirementIds ?? []));
    const { value } = await structuredCall(llm, {
      role: 'system-architect',
      purpose: `change-decisions:${i / 4 + 1}`,
      name: 'decisions',
      schema: DecisionsOut,
      system: ARCHITECT_SYSTEM,
      user: [ADR_UPDATE_TASK, `ADRS TO WRITE:\n${spec}`, `ORGANIZATIONAL CONSTRAINTS:\n${constraintLines(staged.constraints)}`, `REVISED ARCHITECTURE:\n${architectureSummary(staged.architecture)}`, `RELEVANT REQUIREMENTS:\n${reqLines(staged.requirements.filter((r) => relReqs.has(r.id) || r.priority === 'must'), { max: 24, statementChars: 110 })}`, retired.length ? `RETIRED (no longer used): ${retired.join(', ')}` : ''].filter(Boolean).join('\n\n'),
      maxCompletionTokens: 700 + 650 * batch.length,
      minCompletionTokens: 400 + 450 * batch.length,
      signal,
      stats,
      projectId: ctx.projectId,
    });
    const rewritten = normaliseDecisions(value, staged.architecture, reqIds, newVersion, decisions);
    for (const d of rewritten) {
      const i2 = decisions.findIndex((x) => x.id === d.id);
      if (i2 >= 0) decisions[i2] = d;
      else decisions.push(d);
    }
  }
  decisions = decisions.map((d) => ({ ...d, componentIds: d.componentIds.filter((c) => staged.architecture.components.some((x) => x.id === c)) }));
  staged.decisions = decisions;
  progress('decisions', toRewrite.size ? 'done' : 'skipped', toRewrite.size ? `${toRewrite.size} ADR(s) updated` : 'No decisions affected');

  // Diagrams and deterministic sections re-render from the new state.
  staged.diagrams = buildDiagrams(staged.architecture);
  staged.sections = refreshDeterministic(staged, newVersion, base.sections);

  // Dependency-aware section rewrite.
  progress('sections', 'running');
  const facets = changedFacets(base, staged);
  const strong = SECTION_DEFS.filter((d) => d.source !== 'deterministic' && d.deps.some((dep) => dep !== 'components:*' && dep !== 'decisions:*' && facets.has(dep))).map((d) => d.id);
  const leftoverTerms = [...retired, ...(cloud ? foreignCloudTerms(cloud) : [])];
  const mentions = sectionsMentioning(staged, leftoverTerms).map((m) => m.id);
  const anyArch = facets.has('components:*') || facets.has('platform') || facets.has('style');
  const affected = SECTION_DEFS.map((d) => d.id).filter((id) => LLM_SECTION_IDS.includes(id) && (plan.affectedSectionIds.includes(id) || strong.includes(id) || mentions.includes(id) || (anyArch && id === 'executive-summary')));
  const changeNote = `${plan.understood}${plan.changeReasons.length ? ` Changes: ${plan.changeReasons.map((r) => `${r.subject}: ${r.from} → ${r.to}`).join('; ')}.` : ''}`.slice(0, 900);
  const rewritten = new Set<string>();
  const rewrite = async (ids: string[], label: string) => {
    for (let i = 0; i < ids.length; i += 4) {
      const batch = ids.slice(i, i + 4);
      progress('sections', 'running', `${label}: ${batch.map((id) => SECTION_BY_ID.get(id)!.title).join(', ')}`);
      let res: Map<string, { blocks: Block[]; applicable: boolean; reason?: string }>;
      try {
        res = await writeSections(llm, staged, batch, { signal, stats, projectId: ctx.projectId, retired, changeNote, purpose: `change-sections:${rewritten.size + 1}` });
      } catch (e) {
        if ((e as { code?: string }).code === 'cancelled' || (e as { code?: string }).code === 'quota-exhausted') throw e;
        res = new Map();
      }
      for (const id of batch) {
        const prev = staged.sections.find((s) => s.id === id);
        const w = res.get(id) ?? (warnings.push(`Section "${SECTION_BY_ID.get(id)!.title}" could not be regenerated; it was marked for review.`), placeholder(id, 'regeneration failed during this change'));
        const sec = assembleSection(id, staged, w, newVersion, prev);
        staged.sections = staged.sections.map((s) => (s.id === id ? sec : s));
        rewritten.add(id);
      }
    }
  };
  await rewrite(affected, 'Rewriting');
  // Leftover check: sections still mentioning retired technology get one more rewrite.
  const leftovers = sectionsMentioning(staged, leftoverTerms);
  const second = leftovers.map((l) => l.id).filter((id) => LLM_SECTION_IDS.includes(id));
  if (second.length) await rewrite(second, 'Removing obsolete references');
  for (const l of sectionsMentioning(staged, leftoverTerms)) warnings.push(`Section "${SECTION_BY_ID.get(l.id)!.title}" still mentions: ${l.terms.join(', ')} (review: may be a comparison).`);
  progress('sections', 'done', `${rewritten.size} section(s) rewritten`);

  progress('diagrams', 'done', `${staged.diagrams.length} diagrams regenerated`);
  progress('validate', 'running');
  warnings.push(...checkArchitecture(staged.architecture, reqIds), ...checkConstraints(staged.architecture, staged.constraints), ...staged.diagrams.flatMap((d) => d.problems.map((p) => `${d.title}: ${p}`)), ...staged.capacity.filter((c) => c.value === null).map((c) => `Capacity metric ${c.key}: ${c.error}`));
  staged.validation = { ok: warnings.length === 0, warnings: [...new Set(warnings)] };
  progress('validate', 'done', staged.validation.ok ? 'No problems found' : `${staged.validation.warnings.length} warning(s)`);

  const changes = diffChanges(base, staged, plan, input.userMessage);
  const changedSomething = changes.componentsChanged.length || changes.decisionsChanged.length || changes.assumptionsChanged.length || changes.constraintsChanged.length || changes.sectionsChanged.length || JSON.stringify(base.architecture) !== JSON.stringify(staged.architecture);
  if (!changedSomething) return { kind: 'noop', message: plan.understood || 'The design already satisfies this request; nothing was changed.' };
  return { kind: 'applied', state: staged, changes };
}

/** Version comparison for the UI (no model calls). */
export function diffVersions(a: DesignState, b: DesignState) {
  const c = diffChanges(a, b, null, '');
  return { componentsChanged: c.componentsChanged, decisionsChanged: c.decisionsChanged, sectionsChanged: c.sectionsChanged, assumptionsChanged: c.assumptionsChanged, constraintsChanged: c.constraintsChanged };
}
