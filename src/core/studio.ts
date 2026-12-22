import type {
  ArchitectureModel, ChangeSummary, DesignInputs, DesignSection, EngineMode, PatchOp, PrdDocument, Requirement, RequirementIssue, Revision, StackSlot,
} from './types';
import { buildArchitecture } from './architect';
import { ASSUMPTION_DEFS, av } from './assumptions';
import { SLOT_LABEL, TECH, availableOn, techName } from './catalog';
import { renderDocument, sectionTitle } from './document';
import { KIND_PREFIX, detectIssues, detectTags } from './requirements';
import { extractMeasures } from './measures';
import { clean, nowIso, pad, titleFrom, uniq } from './util';

/**
 * Interactive Design Editor core: immutable revisions + validated patch operations.
 * A conversational change never edits rendered text directly; it edits the design inputs
 * (requirements, assumptions, pins), then the architecture and document are recomputed and
 * diffed section-by-section so only genuinely affected sections are highlighted.
 */

export interface DesignState {
  runId: string;
  prd: PrdDocument;
  revisions: Revision[];
}

export type Inputs = Omit<DesignInputs, 'prd'>;

export class PatchError extends Error {
  constructor(message: string, public readonly clarify = true) {
    super(message);
  }
}

export function buildRevision(prd: PrdDocument, inputs: Inputs, version: number, author: Revision['author'], summary: string, changes: ChangeSummary | null, mode: EngineMode): { revision: Revision; sections: DesignSection[] } {
  const model = buildArchitecture({ requirements: inputs.requirements, assumptionOverrides: inputs.assumptionOverrides, pins: inputs.pins }, prd.title);
  const sections = renderDocument({ ...inputs, prdTitle: prd.title }, model);
  const revision: Revision = {
    version, createdAt: nowIso(), author, summary, changes, inputs: structuredClone(inputs), model, mode,
    sectionHashes: Object.fromEntries(sections.map((s) => [s.id, s.hash])),
  };
  return { revision, sections };
}

export function initialInputs(requirements: Requirement[], issues: RequirementIssue[], narratives: Record<string, string> = {}): Inputs {
  return { requirements, issues, assumptionOverrides: {}, pins: [], manualEdits: {}, narratives };
}

export function sectionsFor(prd: PrdDocument, rev: Revision): DesignSection[] {
  return renderDocument({ ...rev.inputs, prdTitle: prd.title }, rev.model);
}

/** Validate operations against the catalog, assumption registry and current model. Throws PatchError. */
export function validateOps(ops: PatchOp[], current: Revision): PatchOp[] {
  if (!Array.isArray(ops) || !ops.length) throw new PatchError('No change could be identified in that request.');
  if (ops.length > 12) throw new PatchError('That request would apply too many changes at once; please split it.');
  const out: PatchOp[] = [];
  for (const op of ops) {
    switch (op?.op) {
      case 'setAssumption': {
        const def = ASSUMPTION_DEFS.find((d) => d.key === op.key);
        if (!def) throw new PatchError(`“${op.key}” is not a recognised planning assumption.`);
        const v = Number(op.value);
        if (!Number.isFinite(v) || v < 0) throw new PatchError(`The value for ${def.label} must be a non-negative number.`);
        if (['availabilityTarget'].includes(op.key) && (v < 90 || v >= 100)) throw new PatchError('Availability must be between 90 and 99.999%.');
        out.push({ op: 'setAssumption', key: op.key, value: v, note: op.note?.slice(0, 200) });
        break;
      }
      case 'pinTech': {
        const t = TECH.get(op.tech);
        if (!t) throw new PatchError(`I don’t have “${op.tech}” in the technology catalog.`);
        if (t.slot !== op.slot) out.push({ op: 'pinTech', slot: t.slot, tech: t.id, note: op.note });
        else out.push({ op: 'pinTech', slot: op.slot, tech: op.tech, note: op.note });
        break;
      }
      case 'unpinTech':
        if (!SLOT_LABEL[op.slot]) throw new PatchError('Unknown architecture concern.');
        out.push(op);
        break;
      case 'setStyle':
        if (!['modular-monolith', 'microservices', 'serverless'].includes(op.style)) throw new PatchError('Unknown architecture style.');
        out.push(op);
        break;
      case 'setRegionMode':
        if (!['single', 'active-passive', 'active-active'].includes(op.mode)) throw new PatchError('Unknown regional topology.');
        out.push(op);
        break;
      case 'setCloud':
        if (!['azure', 'aws', 'gcp'].includes(op.cloud)) throw new PatchError('Supported clouds are Azure, AWS and GCP.');
        out.push(op);
        break;
      case 'addRequirement': {
        const statement = clean(String(op.statement || ''));
        if (statement.length < 8 || statement.length > 600) throw new PatchError('The new requirement needs a clear statement.');
        if (!KIND_PREFIX[op.kind]) throw new PatchError('Unknown requirement type.');
        out.push({ op: 'addRequirement', kind: op.kind, statement, priority: op.priority || 'must', tags: uniq([...(op.tags || []), ...detectTags(statement)]) });
        break;
      }
      case 'removeRequirement':
        if (!current.inputs.requirements.some((r) => r.id === op.id)) throw new PatchError(`Requirement ${op.id} does not exist.`);
        out.push(op);
        break;
      default:
        throw new PatchError('Unsupported change operation.');
    }
  }
  return out;
}

export function applyOpsToInputs(inputs: Inputs, ops: PatchOp[], model: ArchitectureModel, request: string): { inputs: Inputs; notes: string[]; conflicts: string[] } {
  const next: Inputs = structuredClone(inputs);
  const notes: string[] = [];
  const conflicts: string[] = [];
  const at = nowIso();
  for (const op of ops) {
    switch (op.op) {
      case 'setAssumption': {
        const prev = av(model.assumptions, op.key, NaN);
        next.assumptionOverrides[op.key] = { value: op.value, note: op.note || request.slice(0, 160), at };
        const label = ASSUMPTION_DEFS.find((d) => d.key === op.key)!.label;
        notes.push(`${label}: ${Number.isNaN(prev) ? 'not set' : prev.toLocaleString('en-US')} → ${Number(op.value).toLocaleString('en-US')} (user-confirmed).`);
        break;
      }
      case 'pinTech': {
        next.pins = next.pins.filter((p) => p.slot !== op.slot);
        next.pins.push({ slot: op.slot, value: op.tech, reason: op.note || request.slice(0, 160), by: 'user', at });
        const t = TECH.get(op.tech)!;
        if (!availableOn(t, model.cloud)) conflicts.push(`${t.name} is not native to ${model.cloud.toUpperCase()}.`);
        notes.push(`${SLOT_LABEL[op.slot]} pinned to ${t.name}.`);
        break;
      }
      case 'unpinTech':
        next.pins = next.pins.filter((p) => p.slot !== op.slot);
        notes.push(`${SLOT_LABEL[op.slot]} returned to automatic selection.`);
        break;
      case 'setStyle':
        next.pins = next.pins.filter((p) => p.slot !== 'style');
        next.pins.push({ slot: 'style', value: op.style, reason: request.slice(0, 160), by: 'user', at });
        notes.push(`Architecture style set to ${op.style}.`);
        break;
      case 'setRegionMode':
        next.pins = next.pins.filter((p) => p.slot !== 'regionMode');
        next.pins.push({ slot: 'regionMode', value: op.mode, reason: request.slice(0, 160), by: 'user', at });
        notes.push(`Regional topology set to ${op.mode}.`);
        break;
      case 'setCloud': {
        next.pins = next.pins.filter((p) => p.slot !== 'cloud');
        next.pins.push({ slot: 'cloud', value: op.cloud, reason: request.slice(0, 160), by: 'user', at });
        const dropped = next.pins.filter((p) => TECH.get(p.value) && !availableOn(TECH.get(p.value)!, op.cloud));
        next.pins = next.pins.filter((p) => !dropped.includes(p));
        if (dropped.length) notes.push(`Removed cloud-specific pins: ${dropped.map((p) => techName(p.value)).join(', ')}.`);
        notes.push(`Cloud provider set to ${op.cloud.toUpperCase()}.`);
        break;
      }
      case 'addRequirement': {
        const prefix = KIND_PREFIX[op.kind];
        const n = Math.max(0, ...next.requirements.filter((r) => r.id.startsWith(prefix + '-')).map((r) => Number(r.id.split('-')[1]))) + 1;
        const id = `${prefix}-${pad(n)}`;
        next.requirements.push({ id, kind: op.kind, title: titleFrom(op.statement), statement: op.statement, priority: op.priority, provenance: 'user', sources: [], measures: extractMeasures(op.statement), tags: op.tags });
        notes.push(`Added ${id} (${op.priority.toUpperCase()}, user-confirmed): ${op.statement}`);
        break;
      }
      case 'removeRequirement': {
        const r = next.requirements.find((x) => x.id === op.id)!;
        if (r.provenance === 'prd' && r.priority === 'must') {
          r.tags = uniq([...r.tags, 'exclusion', 'waived']);
          conflicts.push(`${r.id} is a mandatory PRD requirement. It is marked as waived in this draft and must be confirmed by the product owner.`);
        } else next.requirements = next.requirements.filter((x) => x.id !== op.id);
        notes.push(`Removed ${op.id}.`);
        break;
      }
    }
  }
  next.issues = mergeIssues(next.issues, next.requirements);
  return { inputs: next, notes, conflicts };
}

function mergeIssues(existing: RequirementIssue[], reqs: Requirement[]): RequirementIssue[] {
  // keep untrusted-instruction findings from the original analysis; recompute the rest
  const keep = existing.filter((i) => i.type === 'untrusted-instruction');
  const fresh = detectIssues({ id: '', title: '', fileName: '', format: 'md', sections: [], charCount: 0 }, reqs).filter((i) => i.type !== 'untrusted-instruction');
  return [...keep, ...fresh].map((i, n) => ({ ...i, id: `ISS-${pad(n + 1)}` }));
}

export function diffRevisions(prd: PrdDocument, before: Revision, after: Revision): Omit<ChangeSummary, 'request' | 'operations' | 'notes' | 'conflicts'> {
  const changedSections = Object.keys(after.sectionHashes).filter((id) => before.sectionHashes[id] !== after.sectionHashes[id]).map((id) => ({ id, title: sectionTitle(id) }));
  const decisionChanges = after.model.decisions
    .map((d) => {
      const prev = before.model.decisions.find((x) => x.slot === d.slot);
      if (!prev) return { id: d.id, title: d.title, from: '—', to: label(d.chosen) };
      if (prev.chosen !== d.chosen) return { id: d.id, title: d.title, from: label(prev.chosen), to: label(d.chosen) };
      return null;
    })
    .filter(Boolean) as ChangeSummary['decisionChanges'];
  for (const d of before.model.decisions) if (!after.model.decisions.some((x) => x.slot === d.slot)) decisionChanges.push({ id: d.id, title: d.title, from: label(d.chosen), to: 'Not applicable' });
  const capacityChanges = after.model.capacity.figures
    .map((f) => {
      const prev = before.model.capacity.figures.find((x) => x.key === f.key);
      if (!prev || Math.abs(prev.value - f.value) < 1e-9) return null;
      return { key: f.key, label: f.label, from: prev.value, to: f.value, unit: f.unit };
    })
    .filter(Boolean) as ChangeSummary['capacityChanges'];
  void prd;
  return { changedSections, decisionChanges, capacityChanges };
}

function label(id: string): string {
  if (TECH.has(id)) return techName(id);
  return id.replace(/-/g, ' ');
}

/** Returns an explanation when every operation is already satisfied by the current design. */
export function noOpReason(ops: PatchOp[], current: Revision): string | null {
  const m = current.model;
  const reasons: string[] = [];
  for (const op of ops) {
    if (op.op === 'setStyle' && m.style === op.style) reasons.push(`The design already uses a ${op.style.replace('-', ' ')} (ADR-002); there are no microservices to remove.`);
    else if (op.op === 'setRegionMode' && m.regionMode === op.mode) reasons.push(`The design is already ${op.mode} across ${m.regions.join(' and ')} (ADR-003).`);
    else if (op.op === 'setCloud' && m.cloud === op.cloud) reasons.push(`The design already runs on ${op.cloud.toUpperCase()}.`);
    else if (op.op === 'pinTech' && m.stack[op.slot] === op.tech) reasons.push(`${SLOT_LABEL[op.slot]} already uses ${techName(op.tech)}.`);
    else if (op.op === 'setAssumption' && Number(m.assumptions.find((a) => a.key === op.key)?.value) === Number(op.value)) reasons.push(`That assumption is already ${Number(op.value).toLocaleString('en-US')}.`);
    else return null;
  }
  return reasons.join(' ');
}

export function applyChange(state: DesignState, ops: PatchOp[], request: string, mode: EngineMode): { revision: Revision; sections: DesignSection[] } {
  const current = state.revisions[state.revisions.length - 1];
  const valid = validateOps(ops, current);
  const noop = noOpReason(valid, current);
  if (noop) throw new PatchError(noop, false);
  const { inputs, notes, conflicts } = applyOpsToInputs(current.inputs, valid, current.model, request);
  const built = buildRevision(state.prd, inputs, current.version + 1, 'ai', '', null, mode);
  const diff = diffRevisions(state.prd, current, built.revision);
  const newConflicts = built.revision.model.decisions.filter((d) => d.status === 'conflict' && d.conflict).map((d) => `${d.id}: ${d.conflict}`);
  const changes: ChangeSummary = { request, operations: valid, ...diff, conflicts: uniq([...conflicts, ...newConflicts]), notes };
  built.revision.changes = changes;
  built.revision.summary = summarize(changes);
  // Manual edits on affected sections are preserved but flagged stale (never silently overwritten).
  for (const s of built.sections) if (s.manual?.stale) changes.notes.push(`Your manual edit in “${s.title}” was kept; the generated content beneath it changed — review it.`);
  return built;
}

export function summarize(c: ChangeSummary): string {
  const parts: string[] = [];
  if (c.decisionChanges.length) parts.push(c.decisionChanges.map((d) => `${d.title}: ${d.from} → ${d.to}`).join('; '));
  else if (c.notes.length) parts.push(c.notes[0]);
  parts.push(`${c.changedSections.length} section${c.changedSections.length === 1 ? '' : 's'} updated`);
  return parts.join(' · ');
}

export function restoreVersion(state: DesignState, version: number, mode: EngineMode, reason: string): { revision: Revision; sections: DesignSection[] } {
  const current = state.revisions[state.revisions.length - 1];
  const target = state.revisions.find((r) => r.version === version);
  if (!target) throw new PatchError(`Version ${version} does not exist.`, false);
  const built = buildRevision(state.prd, target.inputs, current.version + 1, 'user', '', null, mode);
  const diff = diffRevisions(state.prd, current, built.revision);
  built.revision.changes = { request: reason, operations: [], ...diff, conflicts: [], notes: [`Restored the design inputs of version ${version}.`] };
  built.revision.summary = `Restored v${version} · ${diff.changedSections.length} sections changed`;
  return built;
}

export function undoLast(state: DesignState, mode: EngineMode) {
  if (state.revisions.length < 2) throw new PatchError('There is no earlier version to return to.', false);
  return restoreVersion(state, state.revisions[state.revisions.length - 2].version, mode, 'Undo last change');
}

export function manualEdit(state: DesignState, sectionId: string, text: string | null, mode: EngineMode) {
  const current = state.revisions[state.revisions.length - 1];
  const inputs: Inputs = structuredClone(current.inputs);
  if (text === null || !text.trim()) delete inputs.manualEdits[sectionId];
  else inputs.manualEdits[sectionId] = { text: text.slice(0, 20000), editedAt: nowIso(), baseHash: current.sectionHashes[sectionId] };
  const built = buildRevision(state.prd, inputs, current.version + 1, 'user', '', null, mode);
  built.revision.changes = { request: text === null ? 'Reverted manual edit' : 'Manual section edit', operations: [], changedSections: [{ id: sectionId, title: sectionTitle(sectionId) }], decisionChanges: [], capacityChanges: [], conflicts: [], notes: [] };
  built.revision.summary = `${text === null ? 'Reverted manual edit in' : 'Edited'} “${sectionTitle(sectionId)}”`;
  return built;
}

/** Plain-text projection of a section, used for word-level comparisons. */
export function sectionText(s: DesignSection): string {
  const lines: string[] = [];
  const walk = (b: DesignSection['blocks'][number]) => {
    switch (b.type) {
      case 'p': lines.push(b.text); break;
      case 'list': lines.push(...b.items); break;
      case 'table': lines.push(...b.rows.map((r) => r.join(' · '))); break;
      case 'code': case 'mermaid': lines.push(b.code); break;
      case 'callout': lines.push(`${b.title}: ${b.text}`); break;
      case 'kv': lines.push(...b.items.map((i) => `${i.k}: ${i.v}`)); break;
      case 'details': lines.push(b.summary); b.blocks.forEach(walk); break;
      default: break;
    }
  };
  if (s.manual) lines.push(s.manual.text);
  s.blocks.forEach(walk);
  return lines.join('\n');
}

/** Line-level diff (LCS) between two section texts. */
export function lineDiff(a: string, b: string): { type: 'same' | 'add' | 'del'; text: string }[] {
  const A = a.split('\n');
  const B = b.split('\n');
  const n = A.length;
  const m = B.length;
  if (n * m > 400_000) return [...A.map((t) => ({ type: 'del' as const, text: t })), ...B.map((t) => ({ type: 'add' as const, text: t }))];
  const dp = Array.from({ length: n + 1 }, () => new Int32Array(m + 1));
  for (let i = n - 1; i >= 0; i--) for (let j = m - 1; j >= 0; j--) dp[i][j] = A[i] === B[j] ? dp[i + 1][j + 1] + 1 : Math.max(dp[i + 1][j], dp[i][j + 1]);
  const out: { type: 'same' | 'add' | 'del'; text: string }[] = [];
  let i = 0;
  let j = 0;
  while (i < n && j < m) {
    if (A[i] === B[j]) { out.push({ type: 'same', text: A[i] }); i++; j++; }
    else if (dp[i + 1][j] >= dp[i][j + 1]) out.push({ type: 'del', text: A[i++] });
    else out.push({ type: 'add', text: B[j++] });
  }
  while (i < n) out.push({ type: 'del', text: A[i++] });
  while (j < m) out.push({ type: 'add', text: B[j++] });
  return out;
}

export function compareVersions(prd: PrdDocument, a: Revision, b: Revision) {
  const sa = sectionsFor(prd, a);
  const sb = sectionsFor(prd, b);
  return sb
    .filter((s) => a.sectionHashes[s.id] !== b.sectionHashes[s.id] || !!s.manual !== !!sa.find((x) => x.id === s.id)?.manual)
    .map((s) => ({ id: s.id, title: s.title, diff: lineDiff(sectionText(sa.find((x) => x.id === s.id)!), sectionText(s)).filter((d, i, arr) => d.type !== 'same' || arr[i - 1]?.type !== 'same' || arr[i + 1]?.type !== 'same') }));
}

export const SLOTS = Object.keys(SLOT_LABEL) as StackSlot[];
