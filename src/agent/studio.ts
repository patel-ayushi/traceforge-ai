import type { PrdDocument } from '../core/types';
import { computeCapacity, formatQuantity } from './capacity';
import type { ChangeInput } from './change';
import type { ReadIntent } from './intent';
import { estimateTokens, LlmError, type ChatResponse, type LlmProvider, type Message, type ToolDef } from './llm';
import type { CallStats } from './llmjson';
import { fence, isInjection, READ_FOCUS, reqLines, STUDIO_READ_SYSTEM, STUDIO_SYSTEM, studioContext, trunc } from './prompts';
import { CONSTRAINT_CATEGORIES, type ChatTurn, type ConstraintCategory, type DesignState, type Recommendation } from './schemas';
import { sectionText } from './sections';

/**
 * Interactive Studio agent. Two separate execution paths, chosen by the harness before any model call:
 *
 * - READ-ONLY (questions, explanations, feasibility, what-ifs, comparisons, reviews, recommendations): one plain-text
 *   completion with the relevant design context retrieved deterministically. No tools are offered, so the model can
 *   neither call nor hallucinate a modification tool, and there is no tool-call JSON to fail validation. A
 *   recommendation is returned as a non-binding proposal for the user to approve later.
 * - WRITE (only after the harness established an explicit instruction or approval): native tool calling with an
 *   allowlisted tool registry and a bounded loop. Read tools run immediately against the current version; terminal
 *   tools end the turn and are executed by the harness, which validates and applies changes transactionally.
 *
 * The model never gets shell, file or network access, and its tool choice never authorizes a change by itself.
 */

export interface Proposal {
  summary: string;
  instruction: string;
}

export type StudioOutcome =
  | { kind: 'answer'; markdown: string; proposals: Proposal[]; tools: string[]; notes?: string[] }
  | { kind: 'change'; input: ChangeInput; preface?: string; tools: string[] }
  | { kind: 'restore'; version: number; reason?: string; tools: string[] }
  | { kind: 'clarify'; question: string; tools: string[] };

export const MUTATION_TOOLS = new Set(['propose_architecture_changes', 'update_assumption', 'update_constraint', 'restore_design_version']);

const obj = (properties: Record<string, unknown>, required: string[] = Object.keys(properties)) => ({ type: 'object', properties, required, additionalProperties: false });
const str = (description: string) => ({ type: 'string', description });

const ASSUMPTION_UPDATES = { type: 'array', description: 'Numbers the user stated (e.g. daily_active_users = 10000000).', items: obj({ key: str('assumption key from ASSUMPTIONS, snake_case'), value: { type: 'number' }, reason: str('why') }, ['key', 'value']) };
const CONSTRAINT_UPDATES = { type: 'array', description: 'Organizational standards the user stated.', items: obj({ category: { type: 'string', enum: [...CONSTRAINT_CATEGORIES] }, value: str('e.g. "Microsoft Azure", "Python", "Terraform", "Datadog"'), action: { type: 'string', enum: ['set', 'remove'] } }) };

export const STUDIO_TOOLS: ToolDef[] = [
  { name: 'read_prd', description: 'Search the original PRD; returns matching paragraphs with their IDs.', parameters: obj({ query: str('keywords') }) },
  { name: 'get_requirements', description: 'Get requirements by IDs or by kind (functional, nfr, business-rule, security, compliance, constraint, dependency, operational, capacity).', parameters: obj({ ids: { type: 'array', items: { type: 'string' } }, kind: str('optional kind filter') }, []) },
  { name: 'get_architecture', description: 'Full detail of components (interfaces, data, scaling, failure behaviour), entities and workflows.', parameters: obj({ component_ids: { type: 'array', items: { type: 'string' }, description: 'optional subset' } }, []) },
  { name: 'get_design_section', description: 'Read the current text of a design document section.', parameters: obj({ section_id: str('section id') }) },
  { name: 'get_assumptions', description: 'All assumptions with ranges, basis and rationale, and the capacity formulas.', parameters: obj({}, []) },
  { name: 'get_constraints', description: 'Organizational constraints currently in force.', parameters: obj({}, []) },
  { name: 'get_decision_history', description: 'Full ADR including alternatives, trade-offs and in which version it last changed.', parameters: obj({ decision_id: str('e.g. ADR-003') }) },
  { name: 'calculate_capacity', description: 'Hypothetical capacity for overridden assumption values. Does NOT change the design.', parameters: obj({ overrides: { type: 'array', items: obj({ key: str('assumption key'), value: { type: 'number' } }) } }) },
  {
    name: 'respond',
    description: 'Final answer to a question, explanation, challenge or what-if. Never changes the design.',
    parameters: obj({ answer_markdown: str('the answer in markdown'), recommendation: { anyOf: [obj({ summary: str('one line'), instruction: str('complete, self-contained change instruction') }), { type: 'null' }] } }, ['answer_markdown', 'recommendation']),
  },
  {
    name: 'propose_architecture_changes',
    description: 'Apply a modification to the draft design. The application re-plans the architecture, updates decisions, sections and diagrams, validates and saves a new version.',
    parameters: obj({ instruction: str('complete, self-contained description of the change'), assumption_updates: ASSUMPTION_UPDATES, constraint_updates: CONSTRAINT_UPDATES, explain: { type: 'boolean', description: 'user also asked for the reasoning' } }, ['instruction', 'assumption_updates', 'constraint_updates', 'explain']),
  },
  { name: 'update_assumption', description: 'Change one assumption value; capacity is recalculated and affected decisions re-evaluated.', parameters: obj({ key: str('assumption key'), value: { type: 'number' }, reason: str('why') }, ['key', 'value']) },
  { name: 'update_constraint', description: 'Set or remove one organizational constraint; the design is re-evaluated to comply.', parameters: obj({ category: { type: 'string', enum: [...CONSTRAINT_CATEGORIES] }, value: str('value'), action: { type: 'string', enum: ['set', 'remove'] } }) },
  { name: 'restore_design_version', description: 'Restore an earlier design version as a new version (history is kept).', parameters: obj({ version: { type: 'integer' }, reason: str('why') }, ['version']) },
  { name: 'ask_clarification', description: 'Ask one short question when the request has materially different interpretations.', parameters: obj({ question: str('the question') }) },
];

const TERMINAL = new Set(['respond', 'propose_architecture_changes', 'update_assumption', 'update_constraint', 'restore_design_version', 'ask_clarification']);

/** Executes a read-only tool against the current version. Output is compact and size-limited. */
export function runReadTool(name: string, args: any, s: DesignState, prd: PrdDocument): string {
  const cap = (x: string) => (x.length > 2600 ? `${x.slice(0, 2600)}… [truncated: request specific ids for more detail]` : x);
  switch (name) {
    case 'read_prd': {
      const q = String(args.query ?? '').toLowerCase().split(/\W+/).filter((w) => w.length > 2);
      const scored = prd.sections.flatMap((sec) => sec.paragraphs.map((p) => ({ sec, p, score: q.filter((w) => p.text.toLowerCase().includes(w)).length })));
      const hits = scored.filter((x) => x.score > 0).sort((a, b) => b.score - a.score).slice(0, 5);
      return cap(hits.length ? hits.map((h) => `[${h.p.id}] (${h.sec.title}) ${isInjection(h.p.text) ? '(withheld: contains instructions addressed to AI systems)' : h.p.text}`).join('\n') : 'No matching PRD paragraphs.');
    }
    case 'get_requirements': {
      const ids = Array.isArray(args.ids) ? new Set(args.ids.map(String)) : null;
      const rs = s.requirements.filter((r) => (!ids || ids.has(r.id)) && (!args.kind || r.kind === args.kind));
      return cap(rs.map((r) => `${r.id} [${r.priority}, ${r.kind}, ${r.provenance}${r.paragraphIds.length ? ` ¶${r.paragraphIds.join(',')}` : ''}] ${r.statement}`).join('\n') || 'No matching requirements.');
    }
    case 'get_architecture': {
      const ids = Array.isArray(args.component_ids) && args.component_ids.length ? new Set(args.component_ids.map(String)) : null;
      const a = s.architecture;
      return cap(JSON.stringify({ components: a.components.filter((c) => !ids || ids.has(c.id)), entities: ids ? undefined : a.entities, workflows: ids ? undefined : a.workflows.map((w) => ({ id: w.id, name: w.name, steps: w.steps })) }));
    }
    case 'get_design_section': {
      const sec = s.sections.find((x) => x.id === String(args.section_id));
      return sec ? cap(`${sec.number}. ${sec.title} (v${sec.updatedInVersion})\n${sec.applicable ? sectionText(sec) : `Not applicable: ${sec.notApplicableReason}`}`) : `Unknown section. Valid ids: ${s.sections.map((x) => x.id).join(', ')}`;
    }
    case 'get_assumptions':
      return cap(JSON.stringify({ assumptions: s.assumptions.map(({ id, key, label, value, unit, low, high, basis, confidence, rationale }) => ({ id, key, label, value, unit, low, high, basis, confidence, rationale })), formulas: s.capacityModel.map((m) => `${m.key} = ${m.formula} [${m.unit}]`) }));
    case 'get_constraints':
      return s.constraints.length ? s.constraints.map((c) => `${c.id} ${c.category}: ${c.value} (${c.source}, since v${c.sinceVersion})`).join('\n') : 'No organizational constraints are set.';
    case 'get_decision_history': {
      const d = s.decisions.find((x) => x.id === String(args.decision_id).toUpperCase());
      return d ? cap(JSON.stringify(d)) : `Unknown decision. Valid: ${s.decisions.map((x) => x.id).join(', ')}`;
    }
    case 'calculate_capacity': {
      const overrides: Record<string, number> = {};
      for (const o of Array.isArray(args.overrides) ? args.overrides : []) if (o && typeof o.key === 'string' && Number.isFinite(Number(o.value))) overrides[o.key] = Number(o.value);
      const unknown = Object.keys(overrides).filter((k) => !s.assumptions.some((a) => a.key === k));
      const rows = computeCapacity(s.assumptions, s.capacityModel, overrides);
      return [
        'HYPOTHETICAL (not saved):',
        ...rows.map((r) => {
          const cur = s.capacity.find((c) => c.key === r.key);
          return `${r.key}: ${formatQuantity(cur?.value ?? null, r.unit)} now -> ${formatQuantity(r.value, r.unit)} [${r.formula}]`;
        }),
        unknown.length ? `Unknown assumption keys ignored: ${unknown.join(', ')}. Valid keys: ${s.assumptions.map((a) => a.key).join(', ')}` : '',
      ].filter(Boolean).join('\n');
    }
    default:
      return `Unknown tool ${name}.`;
  }
}

/** Short digest of older turns (deterministic, no model call). */
export function digestTurns(turns: ChatTurn[]): string[] {
  const out: string[] = [];
  for (let i = 0; i < turns.length; i++) {
    const t = turns[i];
    if (t.role !== 'user') continue;
    const reply = turns.slice(i + 1).find((x) => x.role === 'assistant');
    const outcome = !reply ? 'no reply' : reply.kind === 'change' ? `applied as v${reply.createdVersion}` : reply.kind === 'restore' ? `restored (v${reply.createdVersion})` : reply.kind === 'clarify' ? 'asked a clarification' : reply.kind === 'conflict' ? 'conflict, not applied' : reply.kind === 'error' ? 'failed' : 'answered';
    out.push(`- v${t.version} user: "${t.text.slice(0, 140).replace(/\s+/g, ' ')}" → ${outcome}`);
  }
  return out.slice(-10);
}

/**
 * Conversation as the model should see it: failed attempts are left out. A user message whose only replies were
 * errors (and that the user then re-sent or retried) would otherwise appear twice in a row with no answer between,
 * which reads as insistence and biases the model toward acting.
 */
export function conversationTurns(history: ChatTurn[]): ChatTurn[] {
  const out: ChatTurn[] = [];
  for (let i = 0; i < history.length; i++) {
    const t = history[i];
    if (t.role === 'assistant') {
      if (t.kind !== 'error') out.push(t);
      continue;
    }
    const next = history.slice(i + 1).find((x) => x.role === 'user' || x.kind !== 'error');
    if (next && next.role === 'assistant') out.push(t);
  }
  return out;
}

export interface TurnOptions {
  llm: LlmProvider;
  projectId: string;
  projectTitle: string;
  prd: PrdDocument;
  state: DesignState;
  version: number;
  approvedVersion: number | null;
  history: ChatTurn[];
  recommendations: Recommendation[];
  text: string;
  context?: ChatTurn['context'];
  signal?: AbortSignal;
  stats: CallStats;
  onTool?: (name: string) => void;
  /** Called when the agent retries after a recoverable failure (for honest progress display). */
  onRetry?: (reason: string) => void;
}

const BUDGET = 7600; // per-request ceiling under the free tier's tokens-per-minute limit
const WRITE_COMPLETION = 2000; // output reservation of a write turn
const WORDS_STOP = new Set('the a an and or but of to in on for with is are was were be been can could would should will shall may might do does did we our you your this that these those it its what why how when where which who there their them they than then if as at by from into about any some all not no yes please just only also have has had more most less much many very really design architecture system current'.split(' '));

/** Generic vocabulary expansion so "p95" finds "response time", "goes down" finds failover, etc. Not project-specific. */
const SYNONYMS: [RegExp, string[]][] = [
  [/\b(?:p9\d|p50|latency|response time|fast|slow|ms|milliseconds?|performance)\b/, ['latency', 'response', 'p95', 'p99', 'timeout', 'cache', 'performance', 'checkout', 'api']],
  [/\b(?:availability|uptime|99\.\d+|sla|slo|downtime|outage|goes down|fails?|failover|disaster|resilien\w*)\b/, ['availability', 'uptime', 'failover', 'replica', 'rto', 'rpo', 'zone', 'region', 'backup', 'resilience']],
  [/\b(?:cost|costs|price|pricing|budget|cheap\w*|expensive|spend\w*)\b/, ['cost', 'budget', 'pricing', 'tier', 'reserved', 'serverless']],
  [/\b(?:users?|dau|mau|traffic|load|scale|scaling|volume|throughput|rps|tps|per (?:second|minute|hour|day)|peak|million|thousand)\b/, ['users', 'peak', 'load', 'throughput', 'capacity', 'scale', 'scaling', 'requests']],
  [/\b(?:database|db|postgres\w*|sql|mysql|cosmos|dynamo\w*|storage)\b/, ['database', 'postgres', 'postgresql', 'sql', 'store', 'data']],
  [/\b(?:kafka|queue|queues|event\w*|messag\w*|bus|stream\w*|async\w*)\b/, ['event', 'events', 'queue', 'message', 'messaging', 'bus', 'kafka', 'stream']],
  [/\b(?:cache|caching|redis|memcache\w*|cdn)\b/, ['cache', 'caching', 'redis', 'cdn']],
  [/\b(?:kubernetes|k8s|aks|eks|gke|container\w*|serverless|functions?)\b/, ['kubernetes', 'container', 'compute', 'hosting', 'serverless']],
  [/\b(?:security|secure|auth\w*|identity|pci|encrypt\w*|secrets?|compliance)\b/, ['security', 'identity', 'auth', 'encryption', 'pci', 'compliance']],
  [/\b(?:cloud|azure|aws|gcp|google cloud|migrat\w*)\b/, ['cloud', 'platform', 'azure', 'aws', 'gcp', 'region']],
];

function keywords(text: string): string[] {
  const t = text.toLowerCase();
  const words = t.split(/[^a-z0-9.%]+/).filter((w) => w.length > 2 && !WORDS_STOP.has(w));
  for (const [re, extra] of SYNONYMS) if (re.test(t)) words.push(...extra);
  return [...new Set(words)];
}

const score = (hay: string, kw: string[]) => {
  const h = hay.toLowerCase();
  return kw.reduce((n, w) => n + (h.includes(w) ? 1 : 0), 0);
};

const PER_SECONDS: Record<string, number> = { s: 1, sec: 1, second: 1, min: 60, minute: 60, h: 3600, hr: 3600, hour: 3600, day: 86400 };
const singular = (w: string) => w.replace(/(?:ies)$/, 'y').replace(/s$/, '');

/** Capacity keys an expression depends on, down to assumption keys (for explaining derived figures). */
function assumptionChain(key: string, s: DesignState, seen = new Set<string>()): string[] {
  if (seen.has(key)) return [];
  seen.add(key);
  const m = s.capacityModel.find((x) => x.key === key);
  if (!m) return s.assumptions.some((a) => a.key === key) ? [key] : [];
  return [...new Set((m.formula.match(/[a-z_][a-z0-9_]*/gi) ?? []).flatMap((id) => assumptionChain(id, s, seen)))];
}

/**
 * Deterministic cross-check of rates stated in requirements (e.g. "1,200 orders per minute") against the rates the
 * capacity model derives from assumptions. Generic: any "<number> <noun> per <time unit>" against any capacity row
 * with a "<noun>/<time unit>" unit. Reported to the model so it can point out conflicts, never resolved silently.
 */
export function findDiscrepancies(s: DesignState): string[] {
  const out: string[] = [];
  const rate = /(\d[\d,]*(?:\.\d+)?)\s*(k|m|million|thousand)?\s+([a-z]+)\s*(?:per|\/|a|each)\s*(second|sec|minute|min|hour|hr|day)\b/gi;
  for (const r of s.requirements) {
    for (const m of r.statement.matchAll(rate)) {
      const mult = /^(k|thousand)$/i.test(m[2] ?? '') ? 1e3 : /^(m|million)$/i.test(m[2] ?? '') ? 1e6 : 1;
      const stated = Number(m[1].replace(/,/g, '')) * mult;
      const noun = singular(m[3].toLowerCase());
      const per = PER_SECONDS[m[4].toLowerCase()];
      const rows = s.capacity
        .map((c) => ({ c, u: /^([a-z]+)\s*\/\s*(s|sec|second|min|minute|h|hr|hour|day)$/i.exec(c.unit.trim()) }))
        .filter((x) => x.u && singular(x.u[1].toLowerCase()) === noun && x.c.value !== null && Number.isFinite(x.c.value));
      if (!rows.length) continue;
      const best = rows.find((x) => PER_SECONDS[x.u![2].toLowerCase()] === per) ?? rows[0];
      const derivedPerSec = (best.c.value as number) / PER_SECONDS[best.u![2].toLowerCase()];
      const statedPerSec = stated / per;
      const ratio = derivedPerSec / statedPerSec;
      if (ratio > 0.8 && ratio < 1.25) continue;
      const formula = s.capacityModel.find((x) => x.key === best.c.key)?.formula;
      const inputs = assumptionChain(best.c.key, s).map((k) => s.assumptions.find((a) => a.key === k)).filter((a) => a && a.basis !== 'prd');
      out.push(`${r.id} (${r.provenance === 'prd' ? 'from the PRD' : r.provenance}) states ${m[0].trim()}, but the capacity model derives ${best.c.key} = ${formatQuantity(best.c.value, best.c.unit)}${formula ? ` (${formula})` : ''}${inputs.length ? ` from assumed values ${inputs.map((a) => `${a!.key}=${a!.value}`).join(', ')}` : ''} — about ${ratio < 1 ? `${Math.round(1 / ratio)}× lower` : `${Math.round(ratio)}× higher`} than the stated figure. Sizing should follow the stated requirement; the assumptions have not been reconciled with it.`);
    }
  }
  return [...new Set(out)].slice(0, 4);
}

/** Retrieves the parts of the design most relevant to the question (deterministic keyword scoring, size-capped). */
export function relevantDetail(text: string, s: DesignState, prd: PrdDocument, maxChars = 4200): string {
  const kw = keywords(text);
  if (!kw.length) return '';
  const parts: string[] = [];
  const decisions = s.decisions
    .map((d) => ({ d, n: score(`${d.id} ${d.category} ${d.title} ${d.chosen} ${d.problem}`, kw) }))
    .filter((x) => x.n > 0)
    .sort((a, b) => b.n - a.n)
    .slice(0, 2);
  for (const { d } of decisions) parts.push(`${d.id} ${d.title}: chose ${trunc(d.chosen, 90)}. Rationale: ${trunc(d.rationale, 260)} Alternatives: ${d.alternatives.map((a) => `${trunc(a.option, 50)} — ${trunc(a.assessment, 110)}`).join('; ')}. Trade-offs: ${d.tradeoffs.map((x) => trunc(x, 90)).join('; ')}. Risks: ${d.risks.map((x) => trunc(x, 90)).join('; ')}.`);
  const comps = s.architecture.components
    .map((c) => ({ c, n: score(JSON.stringify(c), kw) }))
    .filter((x) => x.n > 1)
    .sort((a, b) => b.n - a.n)
    .slice(0, 4);
  for (const { c } of comps) parts.push(`Component ${trunc(JSON.stringify({ ...c, requirementIds: undefined }), 520)}`);
  const reqs = s.requirements
    .map((r) => ({ r, n: score(r.statement, kw) }))
    .filter((x) => x.n > 0)
    .sort((a, b) => b.n - a.n)
    .slice(0, 8)
    .map((x) => x.r);
  if (reqs.length) parts.push(`Relevant requirements:\n${reqLines(reqs, { statementChars: 140 })}`);
  const paras = prd.sections
    .flatMap((sec) => sec.paragraphs.map((p) => ({ sec, p, n: score(p.text, kw) })))
    .filter((x) => x.n > 1 && !isInjection(x.p.text))
    .sort((a, b) => b.n - a.n)
    .slice(0, 4);
  if (paras.length) parts.push(`PRD excerpts:\n${paras.map((x) => `[${x.p.id}] (${x.sec.title}) ${trunc(x.p.text, 300)}`).join('\n')}`);
  let out = '';
  for (const part of parts) if (out.length + part.length < maxChars) out += `${part}\n`;
  return out.trim();
}

/** Removes provider/format artefacts from a plain-text answer: chat-template tokens, JSON or code-fence wrappers. */
export function normaliseAnswer(raw: string): string {
  let t = String(raw ?? '');
  if (t.includes('<|message|>')) t = t.slice(t.lastIndexOf('<|message|>') + '<|message|>'.length);
  if (/assistantfinal/.test(t)) t = t.slice(t.lastIndexOf('assistantfinal') + 'assistantfinal'.length);
  t = t.replace(/<\|[a-z_]+\|>/g, '').trim();
  const fenced = /^```(?:markdown|md|text|json)?\s*\n([\s\S]*?)\n```\s*$/i.exec(t);
  if (fenced) t = fenced[1].trim();
  if (/^\{[\s\S]*\}$/.test(t)) {
    const j = lenientJson(t);
    const inner = j && (j.answer_markdown ?? j.answer ?? j.markdown ?? j.content ?? j.arguments?.answer_markdown ?? j.parameters?.answer_markdown);
    if (typeof inner === 'string' && inner.trim()) t = inner.trim();
  }
  return t;
}

/** Text that is the model's private reasoning rather than an answer ("Need to answer question, refer to ADR-001…"). */
function looksLikeReasoning(t: string): boolean {
  return /^(?:we need|need to|the user|user (?:asks|wants|is asking)|let'?s (?:think|answer|see|check)|i need to|i should|i will|analysis\b|okay,? (?:so|the user|we))/i.test(t.trim());
}

/** Splits a read-only answer into the visible markdown and its optional machine-readable proposals. */
export function extractProposals(text: string): { markdown: string; proposals: Proposal[] } {
  const re = /(?:```\s*proposal\s*\n([\s\S]*?)```|<proposal>([\s\S]*?)(?:<\/proposal>|$))/i;
  const m = re.exec(text);
  if (!m) return { markdown: text.trim(), proposals: [] };
  const body = (m[1] ?? m[2] ?? '').trim();
  const proposals: Proposal[] = [];
  for (const line of body.split('\n')) {
    const l = line.replace(/^\s*(?:[-*•]|\d+[.)])\s*/, '').trim();
    if (!l) continue;
    let summary = '';
    let instruction = '';
    const sep = l.indexOf('::');
    if (sep > 0) {
      summary = l.slice(0, sep);
      instruction = l.slice(sep + 2);
    } else {
      const kv = /summary:\s*(.+?)\s*[|;]\s*instruction:\s*(.+)$/i.exec(l);
      if (kv) [summary, instruction] = [kv[1], kv[2]];
    }
    summary = summary.replace(/^summary:\s*/i, '').replace(/\*\*/g, '').trim();
    instruction = instruction.replace(/^instruction:\s*/i, '').trim();
    if (summary.length >= 3 && instruction.length >= 12) proposals.push({ summary: summary.slice(0, 200), instruction: instruction.slice(0, 1200) });
  }
  return { markdown: text.replace(m[0], '').trim(), proposals: proposals.slice(0, 3) };
}

/** True when a read-only answer claims that it changed the design (it cannot). */
export function claimsChange(text: string): boolean {
  return /\b(?:applied|saved) as v\d+\b|\bcreated (?:design )?(?:version )?v\d+\b|\b(?:i|we)(?:'ve| have)? (?:now |just |already )?(?:updated|applied|changed|modified|migrated|implemented|saved|rewritten|regenerated) (?:the |your |this )?(?:design|architecture|document|diagrams?|sections?)\b|\bthe (?:design|architecture) (?:has been|is now|was just) (?:updated|changed|modified|migrated)\b/i.test(text);
}

function readSystem(o: TurnOptions, intent: ReadIntent, compact: boolean): string {
  const pending = o.recommendations.filter((r) => r.status === 'pending').slice(-3);
  const discrepancies = findDiscrepancies(o.state);
  return [
    STUDIO_READ_SYSTEM,
    studioContext({ title: o.projectTitle }, o.version, o.approvedVersion, o.state, pending, digestTurns(conversationTurns(o.history).slice(0, -6))),
    `CAPACITY FORMULAS:\n${o.state.capacityModel.map((m) => `${m.key} = ${m.formula} [${m.unit}]`).join('\n')}`,
    discrepancies.length ? `DISCREPANCIES (deterministic cross-check of stated requirements against assumption-derived figures):\n- ${discrepancies.join('\n- ')}` : '',
    compact ? '' : (() => { const d = relevantDetail(o.text, o.state, o.prd); return d ? `RELEVANT DETAIL (retrieved for this question):\n${d}` : ''; })(),
    READ_FOCUS[intent] ?? '',
  ]
    .filter(Boolean)
    .join('\n\n');
}

function conversationMessages(o: TurnOptions, keep: number): Message[] {
  const out: Message[] = [];
  for (const t of conversationTurns(o.history).slice(-keep)) out.push({ role: t.role, content: t.role === 'user' ? fence('user_message', t.text.slice(0, 1200)) : t.text.slice(0, 900) });
  const sel = o.context?.selection ? `\n(Selected text in section ${o.context.sectionId ?? 'unknown'}: "${o.context.selection.slice(0, 600)}")` : o.context?.sectionId ? `\n(The user is looking at section ${o.context.sectionId}.)` : '';
  out.push({ role: 'user', content: fence('user_message', o.text.slice(0, 4000) + sel) });
  return out;
}

/**
 * Read-only turn: normally exactly one model request. Recovery is bounded to one extra request and is specific to
 * the failure: provider-rejected output is salvaged locally when it already contains an answer; empty or truncated
 * output is retried once with a larger completion budget and a brevity note; an oversized request is retried once
 * with less context. Rate limits, quota, network and auth failures are handled by the provider layer (Retry-After,
 * bounded backoff, no retry on auth) and surface as errors. Nothing here can modify the design.
 */
export async function runReadOnlyTurn(o: TurnOptions & { intent: ReadIntent }): Promise<Extract<StudioOutcome, { kind: 'answer' }>> {
  let compact = false;
  let keep = 6;
  let boost = false;
  let correction = '';
  const maxRequests = 2;
  for (let attempt = 0; attempt < maxRequests; attempt++) {
    if (attempt > 0) o.onRetry?.(correction || 'retry');
    const build = () => [{ role: 'system' as const, content: readSystem(o, o.intent, compact) }, ...conversationMessages(o, keep), ...(correction ? [{ role: 'user' as const, content: correction }] : [])];
    let messages = build();
    // Fit the request into the per-request budget: fewer earlier turns first, then less retrieved detail.
    while (estimateTokens(messages) + 1200 > BUDGET && (keep > 0 || !compact)) {
      if (keep > 0) keep = Math.max(0, keep - 2);
      else compact = true;
      messages = build();
    }
    const input = estimateTokens(messages);
    const maxCompletion = Math.min(boost ? 3800 : 2600, BUDGET - input);
    if (maxCompletion < 900) throw new LlmError('too-large', 'The conversation context is too large for the per-minute token limit.');
    let r: ChatResponse;
    try {
      r = await o.llm.chat({ role: 'studio-agent', purpose: `studio-read:${attempt + 1}`, messages, maxCompletionTokens: maxCompletion, signal: o.signal, projectId: o.projectId, temperature: 0.3 });
    } catch (e) {
      if (!(e instanceof LlmError)) throw e;
      if (e.code === 'invalid-output') {
        o.stats.requests += 1;
        // Salvage locally when the rejected generation already holds the answer (structured or prose); a
        // modification it describes becomes a non-binding proposal only.
        const fg = (e as LlmError & { failedGeneration?: string }).failedGeneration ?? '';
        const recovered = recoverToolCall(fg);
        if (recovered && MUTATION_TOOLS.has(recovered.name) && typeof recovered.args?.instruction === 'string' && recovered.args.instruction.trim()) {
          const prop = { summary: trunc(String(recovered.args.instruction), 140), instruction: String(recovered.args.instruction).slice(0, 1200) };
          return finishAnswer(`I can make this change if you confirm it: **${prop.summary}**. The design has not been changed.`, [prop], o, ['recovered-locally', 'ignored-tool-call']);
        }
        const structured = recovered && typeof recovered.args?.answer_markdown === 'string' ? normaliseAnswer(recovered.args.answer_markdown) : '';
        if (structured) return finishAnswer(structured, [], o, ['recovered-locally']);
        const prose = normaliseAnswer(fg);
        if (prose.length >= 80 && !/^\{/.test(prose) && !looksLikeReasoning(prose)) return finishAnswer(prose, [], o, ['recovered-locally']);
        correction = 'Your previous reply could not be delivered. Reply again with the answer as plain markdown text only — no JSON, no tool calls.';
        continue;
      }
      if (e.code === 'too-large' && attempt === 0) {
        compact = true;
        keep = 0;
        correction = '';
        continue;
      }
      throw e;
    }
    o.stats.requests += 1;
    o.stats.tokens += r.usage.totalTokens;
    o.stats.latencyMs += r.latencyMs;
    // No tools were offered. If a tool call still arrives, it is never executed: an answer inside it is used, and a
    // modification it describes becomes a non-binding proposal for the user to approve.
    const fromTools = r.toolCalls.map((c) => ({ name: c.name, args: lenientJson(c.arguments) ?? {} }));
    const toolAnswer = fromTools.find((c) => typeof c.args.answer_markdown === 'string')?.args.answer_markdown as string | undefined;
    const toolProposals: Proposal[] = fromTools.filter((c) => MUTATION_TOOLS.has(c.name) && typeof c.args.instruction === 'string' && c.args.instruction.trim()).map((c) => ({ summary: trunc(String(c.args.instruction), 140), instruction: String(c.args.instruction).slice(0, 1200) }));
    let text = normaliseAnswer(r.content || toolAnswer || '');
    if (!text && toolProposals.length) text = `I can make this change if you confirm it: **${toolProposals[0].summary}**. The design has not been changed.`;
    const truncated = r.finishReason === 'length';
    if (!text || looksLikeReasoning(text) || (truncated && text.length < 500)) {
      boost = true;
      correction = 'Your previous reply was empty or cut off. Answer again concisely (under 300 words) as plain markdown text.';
      continue;
    }
    return finishAnswer(text, toolProposals, o, [...(truncated ? ['truncated'] : []), ...(fromTools.length ? ['ignored-tool-call'] : [])], truncated);
  }
  throw new LlmError('invalid-output', 'The AI model did not return a usable answer after a retry.');
}

function finishAnswer(raw: string, extra: Proposal[], o: TurnOptions, notes: string[], truncated = false): Extract<StudioOutcome, { kind: 'answer' }> {
  const { markdown, proposals } = extractProposals(raw);
  let md = markdown || raw.trim();
  if (truncated) md += '\n\n_(This answer reached the length limit and may be incomplete — ask me to continue.)_';
  if (claimsChange(md)) {
    md += `\n\n_Note: no changes were made in this conversation turn — the design is still **v${o.version}**._`;
    notes.push('claimed-change-corrected');
  }
  return { kind: 'answer', markdown: md, proposals: [...proposals, ...extra].slice(0, 3), tools: [], notes };
}

/** Strict validation of a modification tool call before it can reach the change pipeline. */
export function validateModArgs(name: string, a: any, s: DesignState): string[] {
  const errs: string[] = [];
  const isStr = (v: unknown, min = 1, max = 4000) => typeof v === 'string' && v.trim().length >= min && v.length <= max;
  const assumptionKeys = new Set(s.assumptions.map((x) => x.key));
  const checkAssumption = (u: any, where: string) => {
    if (!u || typeof u !== 'object') return errs.push(`${where}: must be an object`);
    if (!isStr(u.key, 1, 80) || !assumptionKeys.has(u.key)) errs.push(`${where}.key "${u.key}" is not an assumption key (valid: ${[...assumptionKeys].join(', ')})`);
    if (typeof u.value !== 'number' || !Number.isFinite(u.value)) errs.push(`${where}.value must be a finite number`);
  };
  const checkConstraint = (u: any, where: string) => {
    if (!u || typeof u !== 'object') return errs.push(`${where}: must be an object`);
    if (!CONSTRAINT_CATEGORIES.includes(u.category)) errs.push(`${where}.category must be one of ${CONSTRAINT_CATEGORIES.join(', ')}`);
    if (u.action !== 'set' && u.action !== 'remove') errs.push(`${where}.action must be "set" or "remove"`);
    if (u.action !== 'remove' && !isStr(u.value, 1, 200)) errs.push(`${where}.value must be a non-empty string`);
  };
  if (!a || typeof a !== 'object') return ['arguments must be a JSON object'];
  if (name === 'propose_architecture_changes') {
    if (!isStr(a.instruction, 8)) errs.push('instruction must be a complete, self-contained description of the change');
    if (!Array.isArray(a.assumption_updates)) errs.push('assumption_updates must be an array');
    else a.assumption_updates.forEach((u: any, i: number) => checkAssumption(u, `assumption_updates[${i}]`));
    if (!Array.isArray(a.constraint_updates)) errs.push('constraint_updates must be an array');
    else a.constraint_updates.forEach((u: any, i: number) => checkConstraint(u, `constraint_updates[${i}]`));
    if (typeof a.explain !== 'boolean') errs.push('explain must be a boolean');
  } else if (name === 'update_assumption') checkAssumption(a, 'arguments');
  else if (name === 'update_constraint') checkConstraint(a, 'arguments');
  else if (name === 'restore_design_version' && !Number.isInteger(a.version)) errs.push('version must be an integer');
  return errs;
}

/** Shortens a text to about `max` characters, keeping its opening and as much of its end as possible. */
export function excerptKeepingEnd(text: string, max: number): string {
  if (text.length <= max) return text;
  const head = Math.min(300, Math.floor(max / 3));
  return `${text.slice(0, head)}\n… [shortened] …\n${text.slice(text.length - (max - head))}`;
}

/**
 * Write turn: runs only after the harness established write authorization for this message. The model still may
 * answer (respond) or ask (ask_clarification) instead of changing anything. Modification arguments are validated
 * strictly; invalid ones are sent back once for correction and never guessed.
 */
export async function runStudioTurn(o: TurnOptions): Promise<StudioOutcome> {
  const { llm, state } = o;
  const recent = conversationTurns(o.history).slice(-6);
  const older = conversationTurns(o.history).slice(0, -6);
  const pending = o.recommendations.filter((r) => r.status === 'pending').slice(-3);
  const messages: Message[] = [{ role: 'system', content: `${STUDIO_SYSTEM}\n\n${studioContext({ title: o.projectTitle }, o.version, o.approvedVersion, state, pending, digestTurns(older))}` }];
  for (const t of recent) messages.push({ role: t.role, content: t.role === 'user' ? fence('user_message', t.text.slice(0, 1200)) : t.text.slice(0, 900) });
  const sel = o.context?.selection ? `\n(Selected text in section ${o.context.sectionId ?? 'unknown'}: "${o.context.selection.slice(0, 600)}")` : o.context?.sectionId ? `\n(The user is looking at section ${o.context.sectionId}.)` : '';
  messages.push({ role: 'user', content: fence('user_message', o.text.slice(0, 4000) + sel) });

  const tools: string[] = [];
  const toolsJson = JSON.stringify(STUDIO_TOOLS);
  // "Apply all recommended changes" refers to the latest reply, whose recommendations usually come last: include as
  // much of it as the budget allows (a 900-character excerpt hid them and the model invented its own changes).
  const latest = recent.map((t) => t.role).lastIndexOf('assistant');
  if (latest >= 0 && recent[latest].text.length > 900) {
    const m = messages[1 + latest];
    const spare = BUDGET - WRITE_COMPLETION - estimateTokens(messages, toolsJson);
    m.content = excerptKeepingEnd(recent[latest].text, 900 + Math.max(0, spare) * 3);
  }
  let corrections = 0;
  const correct = (note: string) => {
    if (corrections++ >= 1) return false;
    o.onRetry?.('correction');
    messages.push({ role: 'user', content: note });
    return true;
  };
  const answerOf = (args: any): StudioOutcome => {
    const rec = args.recommendation && typeof args.recommendation.instruction === 'string' && args.recommendation.instruction.trim() ? [{ summary: String(args.recommendation.summary ?? args.recommendation.instruction).slice(0, 200), instruction: String(args.recommendation.instruction).slice(0, 1200) }] : [];
    const md = normaliseAnswer(String(args.answer_markdown));
    return { kind: 'answer', markdown: claimsChange(md) ? `${md}\n\n_Note: no changes were made in this conversation turn — the design is still **v${o.version}**._` : md, proposals: rec, tools };
  };

  for (let round = 0; round < 4; round++) {
    const fits = () => estimateTokens(messages, toolsJson) + 900 <= BUDGET;
    for (let i = 1; !fits() && i < messages.length - 1; i++) {
      const m = messages[i];
      if (m.role === 'tool' && m.content.length > 300) m.content = `${m.content.slice(0, 300)}… [compacted]`;
    }
    while (!fits() && messages.length > 2 && messages[1].role !== 'tool' && !messages[1].toolCalls && messages[1] !== messages[messages.length - 1]) {
      if (messages.slice(2).some((m) => m.role === 'user')) messages.splice(1, 1);
      else break;
    }
    const input = estimateTokens(messages, toolsJson);
    const maxCompletion = Math.min(WRITE_COMPLETION, BUDGET - input);
    if (maxCompletion < 700) throw new LlmError('too-large', 'The conversation context is too large for the per-minute token limit.');
    const lastRound = round === 3;
    let r: ChatResponse;
    try {
      r = await llm.chat({ role: 'studio-agent', purpose: `studio:${round + 1}`, messages, tools: lastRound ? STUDIO_TOOLS.filter((t) => TERMINAL.has(t.name)) : STUDIO_TOOLS, toolChoice: 'required', maxCompletionTokens: maxCompletion, signal: o.signal, projectId: o.projectId, temperature: 0.3 });
    } catch (e) {
      if (!(e instanceof LlmError) || e.code !== 'invalid-output') throw e;
      o.stats.requests += 1;
      // The provider rejected the model's output. Observed causes (sanitized logs): prose instead of a tool call,
      // a hallucinated tool name ("response_schema", "json", or the model's own channel name "commentary") carrying
      // a valid answer or a valid modification, or non-JSON arguments.
      const fg = (e as LlmError & { failedGeneration?: string }).failedGeneration ?? '';
      const recovered = recoverToolCall(fg);
      if (recovered && typeof recovered.args?.answer_markdown === 'string' && recovered.args.answer_markdown.trim() && !MUTATION_TOOLS.has(recovered.name)) {
        tools.push('respond');
        return answerOf(recovered.args);
      }
      if (recovered && hasRequiredArgs(recovered.name, recovered.args)) {
        // A complete call to a known tool: continue as if it had been delivered. Modification arguments still go
        // through the strict validation below, so invalid ones get a specific correction instead of a generic one.
        r = { content: '', toolCalls: [{ id: `recovered_${round}`, name: recovered.name, arguments: JSON.stringify(recovered.args) }], finishReason: 'tool_calls', usage: { promptTokens: 0, completionTokens: 0, totalTokens: 0 }, latencyMs: 0, model: llm.model, cached: false };
      } else {
        const prose = normaliseAnswer(fg);
        if (!correct(`Your previous reply could not be processed (${recovered ? `there is no tool named "${recovered.name.slice(0, 40)}"` : 'no valid tool call'}). The user asked for a change to the design: call exactly one tool — normally propose_architecture_changes — with valid JSON arguments (escape quotes and newlines inside strings).`)) {
          // A second failure: if the model wrote a real answer, return it as a read-only answer; never guess a change.
          if (prose.length >= 80 && !/^\{/.test(prose) && !looksLikeReasoning(prose)) return answerOf({ answer_markdown: prose });
          throw e;
        }
        continue;
      }
    }
    if (r.usage.totalTokens) {
      o.stats.requests += 1;
      o.stats.tokens += r.usage.totalTokens;
      o.stats.latencyMs += r.latencyMs;
    }
    if (!r.toolCalls.length) {
      const text = normaliseAnswer(r.content);
      if (text) return answerOf({ answer_markdown: text });
      if (correct('Your previous reply was empty. Call exactly one tool with valid JSON arguments.')) continue;
      throw new LlmError('invalid-output', 'The model returned neither an answer nor a tool call.');
    }
    // Terminal calls win; if several modification calls arrive, merge them into one transaction.
    const calls = r.toolCalls.map((c) => {
      const args = lenientJson(c.arguments);
      return { ...c, name: resolveToolName(c.name, args), args };
    });
    const known = calls.filter((c) => TERMINAL.has(c.name) || STUDIO_TOOLS.some((t) => t.name === c.name));
    const terminal = known.filter((c) => TERMINAL.has(c.name) && c.args);
    if (terminal.length) {
      const mods = terminal.filter((c) => ['propose_architecture_changes', 'update_assumption', 'update_constraint'].includes(c.name));
      const invalid = mods.flatMap((c) => validateModArgs(c.name, c.args, state).map((x) => `${c.name}: ${x}`));
      if (invalid.length) {
        if (correct(`Your modification arguments failed validation:\n- ${invalid.slice(0, 8).join('\n- ')}\nCall the tool again with corrected arguments.`)) continue;
        throw new LlmError('invalid-output', `Invalid modification arguments: ${invalid.slice(0, 3).join('; ')}`);
      }
      for (const c of terminal) { tools.push(c.name); o.onTool?.(c.name); }
      if (mods.length) {
        const input: ChangeInput = { instruction: '', userMessage: o.text, assumptionUpdates: [], constraintUpdates: [], explain: false };
        const instr: string[] = [];
        for (const c of mods) {
          const a = c.args;
          if (c.name === 'propose_architecture_changes') {
            instr.push(String(a.instruction));
            for (const u of a.assumption_updates) input.assumptionUpdates.push({ key: String(u.key), value: Number(u.value), reason: u.reason ? String(u.reason) : undefined });
            for (const u of a.constraint_updates) input.constraintUpdates.push({ category: u.category as ConstraintCategory, value: String(u.value ?? ''), action: u.action === 'remove' ? 'remove' : 'set' });
            input.explain ||= !!a.explain;
          } else if (c.name === 'update_assumption') {
            input.assumptionUpdates.push({ key: String(a.key), value: Number(a.value), reason: a.reason ? String(a.reason) : undefined });
            instr.push(`Set assumption ${a.key} to ${a.value} and re-evaluate affected architecture decisions.`);
          } else {
            input.constraintUpdates.push({ category: a.category, value: String(a.value ?? ''), action: a.action === 'remove' ? 'remove' : 'set' });
            instr.push(`${a.action === 'remove' ? 'Remove' : 'Apply'} the organizational ${a.category} standard "${a.value}" throughout the design.`);
          }
        }
        input.instruction = instr.join(' ');
        return { kind: 'change', input, preface: r.content.trim() || undefined, tools };
      }
      const t = terminal[0];
      if (t.name === 'restore_design_version' && Number.isInteger(Number(t.args.version))) return { kind: 'restore', version: Number(t.args.version), reason: t.args.reason, tools };
      if (t.name === 'ask_clarification' && t.args.question) return { kind: 'clarify', question: String(t.args.question).slice(0, 600), tools };
      if (t.name === 'respond' && t.args.answer_markdown) return answerOf(t.args);
    }
    // A hallucinated tool name carrying an answer ("response_schema") is treated as respond.
    const stray = calls.find((c) => !known.includes(c) && c.args && typeof c.args.answer_markdown === 'string');
    if (stray) {
      tools.push('respond');
      return answerOf(stray.args);
    }
    // Read tools: execute and continue the loop.
    messages.push({ role: 'assistant', content: r.content ?? '', toolCalls: r.toolCalls });
    for (const c of calls) {
      tools.push(c.name);
      o.onTool?.(c.name);
      const out = c.args === null ? 'Invalid JSON arguments.' : TERMINAL.has(c.name) ? 'Missing required arguments.' : STUDIO_TOOLS.some((t) => t.name === c.name) ? runReadTool(c.name, c.args, state, o.prd) : `Unknown tool ${c.name}. Use only the listed tools.`;
      messages.push({ role: 'tool', toolCallId: c.id, name: c.name, content: out });
    }
  }
  throw new LlmError('invalid-output', 'The AI Architect did not finish the turn within the allowed number of steps.');
}

/** Escapes raw newlines and tabs inside string literals only, so pretty-printed JSON keeps its structure. */
function escapeControlsInStrings(x: string): string {
  let out = '';
  let inString = false;
  for (let i = 0; i < x.length; i++) {
    const c = x[i];
    if (inString && c === '\\') out += c + (x[++i] ?? '');
    else if (inString && c === '\n') out += '\\n';
    else if (inString && c === '\t') out += '\\t';
    else if (inString && c === '\r') continue;
    else {
      if (c === '"') inString = !inString;
      out += c;
    }
  }
  return out;
}

const paramsOf = (name: string) => STUDIO_TOOLS.find((t) => t.name === name)?.parameters as { properties: Record<string, unknown>; required: string[] } | undefined;

/** True when `name` is a listed tool and every required argument is present (values are validated separately). */
function hasRequiredArgs(name: string, args: any): boolean {
  const p = paramsOf(name);
  return !!p && !!args && typeof args === 'object' && p.required.every((k) => args[k] !== undefined);
}

/**
 * Maps a tool name that does not exist (the model sometimes writes "json" or its channel name "commentary") to the
 * one listed tool whose argument signature matches exactly: all required arguments present and none unknown. An
 * ambiguous or partial match keeps the original name. This only repairs the label; it grants nothing: the write path
 * is authorized before any model call and modification arguments are still validated strictly.
 */
export function resolveToolName(name: string, args: any): string {
  if (paramsOf(name) || !args || typeof args !== 'object' || Array.isArray(args)) return name;
  const keys = Object.keys(args);
  const matches = STUDIO_TOOLS.filter((t) => {
    const p = paramsOf(t.name)!;
    return p.required.length > 0 && hasRequiredArgs(t.name, args) && keys.every((k) => k in p.properties);
  });
  return matches.length === 1 ? matches[0].name : name;
}

/** Parses JSON, tolerating code fences, surrounding prose and raw newlines inside strings. */
export function lenientJson(raw: string): any {
  if (!raw) return null;
  const tryParse = (x: string) => {
    try {
      return JSON.parse(x);
    } catch {
      try {
        return JSON.parse(escapeControlsInStrings(x));
      } catch {
        return null;
      }
    }
  };
  const direct = tryParse(raw.trim() || '{}');
  if (direct && typeof direct === 'object') return direct;
  const start = raw.indexOf('{');
  const end = raw.lastIndexOf('}');
  if (start < 0 || end <= start) return null;
  const v = tryParse(raw.slice(start, end + 1));
  return v && typeof v === 'object' ? v : null;
}

/** Best-effort recovery of a tool call from a provider-rejected generation (JSON arguments, possibly wrapped). */
export function recoverToolCall(text: string): { name: string; args: any } | null {
  const j = lenientJson(text);
  if (!j || typeof j !== 'object') return null;
  if (typeof j.name === 'string' && (j.arguments || j.parameters)) {
    const a = j.arguments ?? j.parameters;
    const args = typeof a === 'string' ? lenientJson(a) ?? {} : a;
    return { name: resolveToolName(j.name, args), args };
  }
  if (typeof j.answer_markdown === 'string') return { name: 'respond', args: j };
  // Bare arguments without a tool name.
  const name = resolveToolName('', j);
  return name ? { name, args: j } : null;
}
