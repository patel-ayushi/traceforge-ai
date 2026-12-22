import type { ArchitectureModel, ChatMessage, Decision, PatchOp, Requirement, Revision, StackSlot } from './types';
import { CATALOG, SLOT_LABEL, TECH, resolveTech, techName } from './catalog';
import { CRITERION_LABEL, buildArchitecture } from './architect';
import { ASSUMPTION_DEFS, cap, resolveAssumptionKey } from './assumptions';
import { fmtBytes, fmtNum, fmtUsd, stems, tokenize, uniq } from './util';

/**
 * Conversational System Design Intelligence (deterministic layer).
 *
 * classify() separates questions (never mutate) from modification requests (produce PatchOps).
 * answer() builds grounded answers from the model: decision scores, eliminations, requirement
 * citations and what-if recomputation. The AI layer (ai.ts) receives these computed facts as
 * grounding, so numbers in AI answers come from deterministic code, not from the model.
 */

export type Intent =
  | { kind: 'question' }
  | { kind: 'modify'; ops: PatchOp[] }
  | { kind: 'clarify'; question: string };

const QUESTION_START = /^(why|how|what|which|when|where|who|is|are|does|do|did|can|could|should|would|will|explain|compare|tell me|show me|walk me|describe|list)\b/i;
const MODIFY_START = /^(please\s+)?(replace|use|switch|change|set|add|remove|drop|delete|update|migrate|make|support|increase|decrease|reduce|raise|lower|move|introduce|enable|disable|adopt|go with|prefer|swap|pin|unpin|let'?s|we (want|need|should use|will use)|i want)\b/i;

const NUM_RE = /(\d+(?:\.\d+)?)\s*(k|thousand|m|million|mn|b|billion|%)?/i;
const MULT: Record<string, number> = { k: 1e3, thousand: 1e3, m: 1e6, million: 1e6, mn: 1e6, b: 1e9, billion: 1e9 };

export function parseNumber(text: string): number | null {
  const m = text.match(NUM_RE);
  if (!m) return null;
  return Number(m[1]) * (m[2] && m[2] !== '%' ? MULT[m[2].toLowerCase()] : 1);
}

export function classify(text: string, rev: Revision): Intent {
  const t = text.trim();
  const isQuestion = QUESTION_START.test(t) || (/\?\s*$/.test(t) && !MODIFY_START.test(t));
  if (isQuestion && !/^(can|could) you (please )?(replace|use|switch|change|set|add|remove|update|make|move)\b/i.test(t)) return { kind: 'question' };
  if (!MODIFY_START.test(t) && !/\binstead of\b/i.test(t)) return { kind: 'question' };
  const ops = parseModification(t.replace(/^(can|could) you (please )?/i, ''), rev.model, rev.inputs.requirements);
  if (ops.length) return { kind: 'modify', ops };
  return {
    kind: 'clarify',
    question: 'I can apply that, but I need it to be more specific. For example: “Replace Azure Service Bus with Kafka”, “Set daily active users to 5 million”, “Add a requirement that members can replay message history”, “Use active-active multi-region”, or “Use Jenkins instead of GitHub Actions”. Which change did you mean?',
  };
}

export function parseModification(text: string, m: ArchitectureModel, reqs: Requirement[]): PatchOp[] {
  const ops: PatchOp[] = [];
  const t = text.trim();
  const lower = t.toLowerCase();

  // Assumption changes: "change our daily active users to five million"
  const words: Record<string, string> = { one: '1', two: '2', three: '3', four: '4', five: '5', six: '6', seven: '7', eight: '8', nine: '9', ten: '10', twenty: '20', fifty: '50', hundred: '100' };
  const normalized = lower.replace(/\b(one|two|three|four|five|six|seven|eight|nine|ten|twenty|fifty|hundred)\b/g, (w) => words[w]);
  const asm = normalized.match(/\b(?:set|change|update|increase|decrease|raise|lower|make)\b\s+(?:our|the)?\s*(.+?)\s+(?:to|=|at)\s+([\d.,]+\s*(?:k|thousand|m|million|mn|b|billion|%)?)/i);
  if (asm) {
    const key = resolveAssumptionKey(asm[1]);
    const value = parseNumber(asm[2].replace(/,/g, ''));
    if (key && value !== null) {
      const def = ASSUMPTION_DEFS.find((d) => d.key === key)!;
      const minutes = key === 'rpoMinutes' || key === 'rtoMinutes' ? (/hour/.test(normalized) ? value * 60 : /second/.test(normalized) ? value / 60 : value) : value;
      ops.push({ op: 'setAssumption', key, value: minutes, note: `${def.label} → ${asm[2].trim()}` });
      return ops;
    }
  }

  // Region topology
  if (/\bactive[- ]active\b/.test(lower)) ops.push({ op: 'setRegionMode', mode: 'active-active' });
  else if (/\b(multi[- ]region|active[- ]passive|warm standby|regional failover|second region|cross[- ]region failover)\b/.test(lower) && !/\bremove|single\b/.test(lower)) ops.push({ op: 'setRegionMode', mode: 'active-passive' });
  else if (/\bsingle[- ]region\b/.test(lower)) ops.push({ op: 'setRegionMode', mode: 'single' });

  // Style
  if (/\b(remove|drop|eliminate|consolidate|avoid|fewer|no)\b.*\bmicroservices?\b|\bmodular monolith\b|\bmonolith\b/.test(lower)) ops.push({ op: 'setStyle', style: 'modular-monolith' });
  else if (/\b(split|break|move|use|adopt|switch)\b.*\bmicroservices?\b/.test(lower)) ops.push({ op: 'setStyle', style: 'microservices' });
  else if (/\b(use|adopt|switch to|go)\b.*\bserverless\b/.test(lower)) ops.push({ op: 'setStyle', style: 'serverless' });

  // Cloud
  const cloudM = lower.match(/\b(?:move|migrate|switch|use|host)\b.*\b(azure|aws|amazon web services|gcp|google cloud)\b/);
  if (cloudM && !resolveTech(t, m.cloud).length) ops.push({ op: 'setCloud', cloud: /azure/.test(cloudM[1]) ? 'azure' : /gcp|google/.test(cloudM[1]) ? 'gcp' : 'aws' });

  // Technology replacement: "replace X with Y", "use Y instead of X", "switch from X to Y"
  let target = t;
  const rep = t.match(/\breplace\b\s+(.+?)\s+\bwith\b\s+(.+)$/i) || t.match(/\bswap\b\s+(.+?)\s+\b(?:for|with)\b\s+(.+)$/i);
  const inst = t.match(/\b(?:use|adopt|choose|go with|prefer)\b\s+(.+?)\s+\binstead of\b\s+(.+)$/i);
  const sw = t.match(/\bswitch\b(?:\s+from\s+(.+?))?\s+\bto\b\s+(.+)$/i) || t.match(/\bmigrate\b(?:\s+from\s+(.+?))?\s+\bto\b\s+(.+)$/i);
  if (rep) target = rep[2];
  else if (inst) target = inst[1];
  else if (sw) target = sw[2];
  else if (/^(please\s+)?(add|use|adopt|introduce|enable)\b/i.test(t)) target = t.replace(/^(please\s+)?(add|use|adopt|introduce|enable)\b/i, '');

  if (/distributed (sql )?database|horizontally scal\w+ database|distributed db/i.test(target)) {
    const d = m.decisions.find((x) => x.slot === 'primaryDb');
    const best = d?.alternatives.filter((a) => !a.eliminatedBy && TECH.get(a.option)?.caps.some((c) => c === 'distributed' || c === 'partitioned') && a.option !== d.chosen).sort((a, b) => b.total - a.total)[0];
    if (best) ops.push({ op: 'pinTech', slot: 'primaryDb', tech: best.option, note: `Suitable distributed database: ${best.label} (highest-scoring distributed option)` });
  }
  const techs = resolveTech(target, m.cloud);
  for (const x of techs) {
    if (ops.some((o) => o.op === 'pinTech' && o.slot === x.slot)) continue;
    ops.push({ op: 'pinTech', slot: x.slot, tech: x.id, note: t.slice(0, 160) });
    // Vendor family consistency: Datadog dashboards imply Datadog observability.
    if (x.id === 'datadog-dashboards' && m.stack.observability !== 'datadog' && !techs.some((y) => y.slot === 'observability')) ops.push({ op: 'pinTech', slot: 'observability', tech: 'datadog', note: 'Datadog dashboards require Datadog as the telemetry backend' });
    if (x.id === 'grafana-cloud' && !techs.some((y) => y.slot === 'dashboards')) ops.push({ op: 'pinTech', slot: 'dashboards', tech: 'grafana', note: 'Grafana Cloud dashboards' });
  }

  // New requirement: "add a message replay requirement", "add support for X", "members must be able to …"
  const addReq = t.match(/^(?:please\s+)?add\s+(?:a|an|the)?\s*(?:new\s+)?(.+?)\s+requirement\b(.*)$/i) || t.match(/^(?:please\s+)?(?:add\s+)?support\s+(?:for\s+)?(.+)$/i) || t.match(/^(?:please\s+)?add\s+(?:a\s+)?requirement\s+(?:that|for|to)\s+(.+)$/i);
  if (addReq && !ops.some((o) => o.op === 'pinTech')) {
    const phrase = (addReq[1] + ' ' + (addReq[2] || '')).replace(/[.:]+$/, '').trim();
    const statement = /\b(must|shall|should)\b/i.test(phrase) ? phrase.charAt(0).toUpperCase() + phrase.slice(1) : statementFor(phrase, m);
    const kind = /latency|availability|throughput|scal|performance|durab/i.test(phrase) ? 'nfr' : /security|encrypt|audit|compliance|gdpr|pci/i.test(phrase) ? 'security' : /on-call|runbook|operat|monitor/i.test(phrase) ? 'operational' : 'functional';
    ops.push({ op: 'addRequirement', kind, statement: statement.endsWith('.') ? statement : statement + '.', priority: /\bshould|nice to have|optional\b/i.test(t) ? 'should' : 'must', tags: [] });
  } else if (/^(members|customers|users|the system|the platform)\s+(must|shall|should)\b/i.test(t)) {
    ops.push({ op: 'addRequirement', kind: 'functional', statement: t.endsWith('.') ? t : t + '.', priority: /\bshould\b/i.test(t) ? 'should' : 'must', tags: [] });
  }

  // Remove a requirement by ID
  const rm = t.match(/\b(remove|drop|delete)\b\s+((?:FR|NFR|BR|SEC|OPS|CAP|CON|PREF|DEP|OBJ)-\d{3})\b/i);
  if (rm && reqs.some((r) => r.id === rm[2].toUpperCase())) ops.push({ op: 'removeRequirement', id: rm[2].toUpperCase() });

  // Remove a technology → return slot to automatic selection
  const rmTech = t.match(/^(?:please\s+)?(?:remove|drop)\s+(?:the\s+)?(.+)$/i);
  if (rmTech && !ops.length) {
    for (const x of resolveTech(rmTech[1], m.cloud)) ops.push({ op: 'unpinTech', slot: x.slot });
  }
  return dedupeOps(ops);
}

function statementFor(phrase: string, m: ArchitectureModel): string {
  const p = phrase.toLowerCase().replace(/^(a|an|the)\s+/, '');
  if (/replay/.test(p)) return m.domain === 'chat' ? 'Members and downstream consumers must be able to replay conversation messages and events from any retained offset' : 'Consumers must be able to replay retained domain events from a chosen point in time';
  if (/audit/.test(p)) return 'All privileged actions must be recorded in a tamper-evident audit log';
  if (/export/.test(p)) return 'Users must be able to export their data in a machine-readable format';
  return `The system must support ${p}`;
}

function dedupeOps(ops: PatchOp[]): PatchOp[] {
  const seen = new Set<string>();
  return ops.filter((o) => {
    const k = JSON.stringify(o.op === 'pinTech' ? { op: o.op, slot: o.slot } : o);
    if (seen.has(k)) return false;
    seen.add(k);
    return true;
  });
}

// ───────────────────────── Grounded answers ─────────────────────────

export interface Grounding {
  facts: string[];
  refs: string[];
  comparison?: { columns: string[]; rows: string[][] };
  directAnswer: string;
}

export function ground(question: string, rev: Revision, ctx: { sectionId?: string; selection?: string } = {}): Grounding {
  const m = rev.model;
  const reqs = rev.inputs.requirements.filter((r) => !r.tags.includes('exclusion'));
  const q = `${question} ${ctx.selection ?? ''}`;
  const lower = q.toLowerCase();
  const mentioned = resolveTech(q, m.cloud);
  const facts: string[] = [];
  const refs: string[] = [];

  // What-if scale questions: "how will this handle ten million users"
  const words = lower.replace(/\bten\b/g, '10').replace(/\bfive\b/g, '5').replace(/\bhundred\b/g, '100').replace(/\btwenty\b/g, '20').replace(/\bfifty\b/g, '50');
  const scale = words.match(/(\d+(?:\.\d+)?)\s*(k|thousand|m|million|b|billion)?\s*(daily active users|dau|users|members|customers|orders per minute|orders)/);
  if (/\b(how|what|can|could|will|would)\b/.test(lower) && scale) {
    const value = Number(scale[1]) * (scale[2] ? MULT[scale[2]] : 1);
    const key = /orders per minute/.test(scale[3]) ? 'peakOrdersPerMin' : /orders/.test(scale[3]) ? 'ordersPerYear' : 'dau';
    return whatIf(rev, key, value, `${scale[1]}${scale[2] ? ' ' + scale[2] : ''} ${scale[3]}`);
  }

  // Decision rationale: find the decision(s) the question is about
  let decisions: Decision[] = [];
  for (const t of mentioned) {
    const d = m.decisions.find((x) => x.slot === t.slot);
    if (d && !decisions.includes(d)) decisions.push(d);
  }
  const slotWords: [RegExp, string][] = [[/kubernetes|k8s|container|compute|hosting/, 'compute'], [/database|db\b|datastore|storage engine/, 'primaryDb'], [/queue|messaging|broker|event bus|kafka/, 'messaging'], [/websocket|real[- ]time|signalr|pubsub/, 'realtime'], [/cache|redis/, 'cache'], [/search/, 'search'], [/region|failover|disaster|dr\b|outage/, 'regionMode'], [/microservice|monolith|architecture style/, 'style'], [/ci\/cd|pipeline|jenkins|github actions/, 'ci'], [/cloud provider|azure|aws|gcp/, 'cloud'], [/monitor|observability|datadog|grafana/, 'observability'], [/pagerduty|on-call|incident/, 'incident']];
  if (!decisions.length) for (const [re, slot] of slotWords) if (re.test(lower)) { const d = m.decisions.find((x) => x.slot === slot); if (d) decisions.push(d); }
  const adrRef = q.match(/ADR-\d{3}/i);
  if (adrRef) { const d = m.decisions.find((x) => x.id === adrRef[0].toUpperCase()); if (d) decisions = [d]; }
  if (!decisions.length && ctx.sectionId) {
    const sectionSlot: Record<string, string> = { 'sec-database': 'primaryDb', 'sec-reliability': 'regionMode', 'sec-cicd': 'ci', 'sec-scm': 'scm', 'sec-iac': 'iac', 'sec-monitoring': 'incident', 'sec-telemetry': 'observability', 'sec-infrastructure': 'compute' };
    const d = m.decisions.find((x) => x.slot === sectionSlot[ctx.sectionId!]);
    if (d) decisions.push(d);
  }

  // Region failure
  if (/region (fails|failure|goes down|outage)|regional outage|what happens .*(fail|outage)|disaster/.test(lower)) {
    const d = m.decisions.find((x) => x.slot === 'regionMode')!;
    facts.push(`${d.id}: ${d.decision} Context: ${d.context}`);
    facts.push(`RPO ${m.slo.rpoMinutes} min, RTO ${m.slo.rtoMinutes} min (${m.assumptions.find((a) => a.key === 'rpoMinutes')?.provenance === 'prd' ? 'PRD-stated' : 'assumed'}).`);
    facts.push(m.regionMode === 'single' ? `Single region ${m.regions[0]}: recovery by rebuilding from ${techName(m.stack.iac)} and restoring geo-redundant backups.` : `Standby region ${m.regions[1]} holds asynchronously replicated ${techName(m.stack.primaryDb)} data; ${techName(m.stack.cdn)} shifts traffic after the database is promoted (runbook). In-flight messages acknowledged after the last replicated write may be lost up to the RPO.`);
    if (m.stack.messaging) facts.push(`${techName(m.stack.messaging)} queues in the failed region drain after recovery; producers in the standby region use its local namespace.`);
    return { facts, refs: uniq([d.id, ...d.requirementIds]), directAnswer: `If ${m.regions[0]} fails, ${m.regionMode === 'single' ? `the service is down until it is rebuilt in another region (target RTO ${m.slo.rtoMinutes} min).` : `on-call promotes the standby database in ${m.regions[1]} and the edge shifts traffic there, targeting RTO ${m.slo.rtoMinutes} min with at most ${m.slo.rpoMinutes} min of data loss.`}` };
  }

  // Cost
  if (/\bcost|spend|price|budget|expensive|monthly\b/.test(lower) && !decisions.length) {
    const total = m.cost.reduce((a, c) => ({ low: a.low + c.monthlyUsd.low, high: a.high + c.monthlyUsd.high }), { low: 0, high: 0 });
    const budget = Number(m.assumptions.find((a) => a.key === 'monthlyBudgetUsd')?.value || 0);
    const top = [...m.cost].sort((a, b) => b.monthlyUsd.high - a.monthlyUsd.high).slice(0, 4);
    return {
      facts: [`Total indicative ${fmtUsd(total.low)}–${fmtUsd(total.high)} per month.`, ...top.map((c) => `${c.item} (${c.tech}): ${fmtUsd(c.monthlyUsd.low)}–${fmtUsd(c.monthlyUsd.high)} — ${c.basis}`), budget ? `Budget: ${fmtUsd(budget)}/month.` : 'No budget stated.'],
      refs: ['sec-cost'],
      comparison: { columns: ['Line item', 'Technology', 'Monthly range'], rows: m.cost.map((c) => [c.item, c.tech, `${fmtUsd(c.monthlyUsd.low)}–${fmtUsd(c.monthlyUsd.high)}`]) },
      directAnswer: `The indicative monthly infrastructure cost is ${fmtUsd(total.low)}–${fmtUsd(total.high)}${budget ? `, against a budget of ${fmtUsd(budget)}` : ''}. The largest drivers are ${top.slice(0, 2).map((c) => c.item.toLowerCase()).join(' and ')}. These are planning ranges from explicit unit-price assumptions, not a quote.`,
    };
  }

  // Which requirement caused X
  if (/which (prd )?requirement|what requirement|caused|drove|driven by|why do we need/.test(lower) && decisions.length) {
    const d = decisions[0];
    const rs = reqs.filter((r) => d.requirementIds.includes(r.id));
    return {
      facts: rs.map((r) => `${r.id} (${r.provenance === 'prd' ? r.sources.map((s) => `${s.sectionTitle} ¶${s.paragraphId}`).join('; ') : 'user-added'}): “${r.statement}”`).concat([`${d.id} context: ${d.context}`]),
      refs: uniq([d.id, ...rs.map((r) => r.id), ...d.assumptionIds]),
      directAnswer: rs.length ? `${d.id} (${d.title} → ${label(d.chosen)}) is driven by ${rs.slice(0, 4).map((r) => r.id).join(', ')}${d.assumptionIds.length ? ` and depends on assumptions ${d.assumptionIds.slice(0, 3).join(', ')}` : ''}.` : `${d.id} is not tied to a specific PRD requirement; it follows from ${d.context}`,
    };
  }

  if (decisions.length) {
    const d = decisions[0];
    const chosen = d.alternatives.find((a) => a.option === d.chosen);
    const other = mentioned.map((x) => d.alternatives.find((a) => a.option === x.id && a.option !== d.chosen)).find(Boolean) || (/kubernetes|k8s/.test(lower) ? d.alternatives.find((a) => TECH.get(a.option)?.caps.includes('kubernetes')) : undefined) || (/kafka/.test(lower) ? d.alternatives.find((a) => a.option === 'kafka' || a.option === 'aws-msk') : undefined);
    facts.push(`${d.id} ${d.title}: chosen ${label(d.chosen)}${d.status === 'pinned' ? ' (pinned by user)' : ''}${d.status === 'conflict' ? ` — CONFLICT: ${d.conflict}` : ''}.`);
    facts.push(`Context: ${d.context}`);
    if (chosen) facts.push(`${chosen.label}: score ${chosen.total}; ${chosen.notes || 'no special notes'}.`);
    if (other) facts.push(other.eliminatedBy ? `${other.label} was eliminated before scoring: ${other.eliminatedBy}.` : `${other.label}: score ${other.total}; ${other.notes || ''}.`);
    const altTech = other ? TECH.get(other.option) : undefined;
    const chosenTech = TECH.get(d.chosen);
    const becomes: string[] = [];
    if (altTech && chosenTech) {
      const extra = altTech.caps.filter((c) => !chosenTech.caps.includes(c) && !['acid-partition', 'poison-queue', 'work-queue', 'at-least-once', 'containers', 'autoscale', 'websocket', 'exact-lookup', 'objects'].includes(c));
      if (extra.length) becomes.push(`${altTech.name} becomes more appropriate if you need: ${extra.map(capLabel).join(', ')}.`);
      if (altTech.limits && chosenTech.limits) {
        const k = (Object.keys(chosenTech.limits) as (keyof NonNullable<typeof chosenTech.limits>)[])[0];
        if (k && altTech.limits[k] && chosenTech.limits[k] && altTech.limits[k]! > chosenTech.limits[k]!) becomes.push(`It also becomes necessary if load exceeds ~${fmtNum(chosenTech.limits[k]!)} (${String(k).replace(/PerSec/, '/s')}), the planning ceiling for ${chosenTech.name}.`);
      }
      if (altTech.antiExpertise?.length && other?.notes.includes('no stated experience')) becomes.push('The team has no stated experience with it, which the scoring penalises; hiring or training would change that.');
    }
    const crit = other && chosen ? Object.keys(chosen.criteria).filter((k) => CRITERION_LABEL[k as keyof typeof CRITERION_LABEL]) : [];
    const comparison = other && chosen ? { columns: ['Criterion', chosen.label, other.label], rows: crit.map((k) => [CRITERION_LABEL[k as keyof typeof CRITERION_LABEL], String(chosen.criteria[k]), other.eliminatedBy ? '—' : String(other.criteria[k] ?? '—')]).concat([['Weighted score', String(chosen.total), other.eliminatedBy ? 'eliminated' : String(other.total)]]) } : undefined;
    const reqTexts = reqs.filter((r) => d.requirementIds.includes(r.id)).slice(0, 4);
    for (const r of reqTexts) facts.push(`${r.id}: ${r.statement}`);
    for (const aId of d.assumptionIds.slice(0, 3)) {
      const a = m.assumptions.find((x) => x.id === aId);
      if (a) facts.push(`${a.id} ${a.label} = ${fmtNum(Number(a.value))} (${a.provenance === 'assumption' ? 'engineering assumption' : a.provenance}, ${a.confidence} confidence).`);
    }
    facts.push(...becomes);
    const direct = other
      ? other.eliminatedBy
        ? `${label(d.chosen)} was selected because ${other.label} fails a hard constraint for this project: ${other.eliminatedBy}. ${becomes[0] ?? ''}`
        : `${label(d.chosen)} scored ${chosen?.total} against ${other.total} for ${other.label} on this project’s weighted criteria (${chosen?.notes || 'see comparison'}). ${becomes[0] ?? ''}`
      : `${d.decision}`;
    return { facts, refs: uniq([d.id, ...d.requirementIds.slice(0, 6), ...d.assumptionIds.slice(0, 3)]), comparison, directAnswer: direct.trim() };
  }

  // Generic retrieval over requirements and decisions
  const qs = stems(q);
  const scoredReqs = reqs.map((r) => ({ r, s: [...stems(r.statement)].filter((x) => qs.has(x)).length })).filter((x) => x.s > 0).sort((a, b) => b.s - a.s).slice(0, 5);
  const scoredDec = m.decisions.map((d) => ({ d, s: [...stems(d.context + ' ' + d.decision)].filter((x) => qs.has(x)).length })).filter((x) => x.s > 1).sort((a, b) => b.s - a.s).slice(0, 3);
  for (const { r } of scoredReqs) { facts.push(`${r.id}: ${r.statement}`); refs.push(r.id); }
  for (const { d } of scoredDec) { facts.push(`${d.id} ${d.title}: ${d.decision}`); refs.push(d.id); }
  return {
    facts,
    refs,
    directAnswer: facts.length ? `Here is what the current design says about that: ${facts.slice(0, 3).join(' ')}` : `I couldn’t match that to a specific requirement or decision. Try asking about a component (e.g. “Why ${techName(m.stack.primaryDb)}?”), a requirement ID, cost, failover, or a what-if such as “How would this handle 10 million users?”.`,
  };
}

function whatIf(rev: Revision, key: string, value: number, phrase: string): Grounding {
  const before = rev.model;
  const after = buildArchitecture({ requirements: rev.inputs.requirements, assumptionOverrides: { ...rev.inputs.assumptionOverrides, [key]: { value, at: new Date().toISOString(), note: 'what-if (not applied)' } }, pins: rev.inputs.pins }, before.systemName);
  const changes = after.decisions.filter((d) => before.decisions.find((x) => x.slot === d.slot)?.chosen !== d.chosen);
  const figs = ['designPeakWrites', 'peakConnections', 'peakAsyncEvents', 'retainedMessageStorage', 'peakOrdersPerSec', 'peakEventsPerSec', 'peakRps', 'storageThreeYears'];
  const rows = figs.filter((f) => before.capacity.figures.some((x) => x.key === f)).map((f) => {
    const b = before.capacity.figures.find((x) => x.key === f)!;
    const a = after.capacity.figures.find((x) => x.key === f)!;
    const fmt = (v: number) => (b.unit === 'bytes' ? fmtBytes(v) : `${fmtNum(v)} ${b.unit}`);
    return [b.label, fmt(b.value), fmt(a.value)];
  });
  const costB = before.cost.reduce((a, c) => a + c.monthlyUsd.high, 0);
  const costA = after.cost.reduce((a, c) => a + c.monthlyUsd.high, 0);
  rows.push(['Indicative monthly cost (high)', fmtUsd(costB), fmtUsd(costA)]);
  const facts = [
    `What-if (not applied to the draft): ${ASSUMPTION_DEFS.find((d) => d.key === key)?.label} = ${fmtNum(value)}.`,
    ...changes.map((d) => {
      const prev = before.decisions.find((x) => x.slot === d.slot)!;
      const elim = d.alternatives.find((a) => a.option === prev.chosen)?.eliminatedBy;
      return `${d.id} ${d.title} would change: ${label(prev.chosen)} → ${label(d.chosen)}${elim ? ` because ${elim}` : ''}.`;
    }),
  ];
  if (!changes.length) facts.push('No technology decision changes; the current choices have enough headroom. Scaling is handled by autoscaling limits and partitioning.');
  return {
    facts,
    refs: uniq([...changes.map((d) => d.id), 'sec-capacity', 'sec-scalability']),
    comparison: { columns: ['Metric', 'Current draft', phrase], rows },
    directAnswer: changes.length
      ? `At ${phrase}, the design would need ${changes.length} decision change${changes.length > 1 ? 's' : ''}: ${changes.map((d) => `${d.title.toLowerCase()} → ${label(d.chosen)}`).join('; ')}. Say “set ${key === 'dau' ? 'daily active users' : ASSUMPTION_DEFS.find((d) => d.key === key)?.label.toLowerCase()} to ${fmtNum(value)}” to apply it.`
      : `At ${phrase}, the current decisions hold; capacity scales within existing headroom (see comparison). Say “set ${key === 'dau' ? 'daily active users' : 'the value'} to ${fmtNum(value)}” to apply it to the draft.`,
  };
}

function label(id: string): string {
  return TECH.has(id) ? techName(id) : id.replace(/-/g, ' ');
}

function capLabel(c: string): string {
  const map: Record<string, string> = { partitioned: 'horizontal partitioning at very high write rates', ttl: 'native item expiry (TTL)', 'archive-replay': 'archive and replay', 'schema-registry': 'schema registry', 'managed-connections': 'fully managed connections', groups: 'connection groups', 'zero-downtime': 'zero-downtime deployments', serverless: 'scale-to-zero functions', 'cross-region-replica': 'cross-region replicas', 'read-replicas': 'read replicas', pitr: 'point-in-time restore', 'ordered-partition': 'ordered partitions', replay: 'event replay', retention: 'long-term log retention', 'partition-order': 'strict per-partition ordering', 'kafka-api': 'Kafka protocol compatibility', 'exactly-once-stream': 'transactional exactly-once stream processing', pubsub: 'pub/sub fan-out', dlq: 'native dead-lettering', fifo: 'FIFO ordering', transactions: 'broker transactions', kubernetes: 'Kubernetes-level control', 'multi-region-write': 'multi-region writes', distributed: 'horizontal write scaling', acid: 'multi-row ACID transactions', relational: 'relational querying', 'change-feed': 'change feed', fulltext: 'full-text relevance search' };
  return map[c] ?? c;
}

export function deterministicAnswer(question: string, rev: Revision, ctx: ChatMessage['context'] = {}): Omit<ChatMessage, 'id' | 'at' | 'role'> {
  const g = ground(question, rev, ctx);
  const tail = g.facts.length ? `\n\n${g.facts.filter((f) => !g.directAnswer.includes(f)).slice(0, 6).map((f) => `• ${f}`).join('\n')}` : '';
  return { text: `${g.directAnswer}${tail}`, kind: 'answer', refs: g.refs, comparison: g.comparison, mode: 'deterministic', version: rev.version };
}

export function suggestQuestions(rev: Revision, sectionId?: string): string[] {
  const m = rev.model;
  const out: string[] = [];
  const msg = m.decisions.find((d) => d.slot === 'messaging');
  if (msg && !/kafka|event-hubs|msk/.test(msg.chosen ?? '')) {
    const alt = msg.alternatives.find((a) => a.option !== msg.chosen && a.option === 'kafka') ?? msg.alternatives.find((a) => a.option !== msg.chosen && /kafka|msk|event-hubs/.test(a.option));
    if (alt) out.push(`Why ${label(msg.chosen)} instead of ${alt.option === 'kafka' ? 'Kafka' : alt.label}?`);
  }
  if (m.decisions.find((d) => d.slot === 'compute')?.alternatives.some((a) => TECH.get(a.option)?.caps.includes('kubernetes'))) out.push('Why are we not using Kubernetes?');
  const db = m.decisions.find((d) => d.slot === 'primaryDb');
  if (db) out.push(`Which PRD requirements drove ${label(db.chosen)}?`);
  out.push(m.domain === 'commerce' ? 'How would this handle 5,000 orders per minute?' : 'How will this system handle ten million users?');
  out.push('What happens when a region fails?');
  out.push('What is the estimated monthly infrastructure cost?');
  if (sectionId === 'sec-cicd' && m.stack.ci !== 'jenkins') out.push('Use Jenkins instead of GitHub Actions');
  if (m.domain === 'chat' && !m.capabilities.includes('message-replay')) out.push('Add a message replay requirement');
  if (!m.stack.incident || m.stack.observability !== 'datadog') out.push('Add Datadog dashboards and PagerDuty incident escalation');
  return uniq(out).slice(0, 6);
}

export function catalogForPrompt(m: ArchitectureModel): string {
  return CATALOG.filter((t) => t.clouds.includes('any') || t.clouds.includes(m.cloud)).map((t) => `${t.id} (${SLOT_LABEL[t.slot]}): ${t.name}`).join('\n');
}

export function capFigure(m: ArchitectureModel, key: string) {
  return cap(m.capacity, key);
}

export { SLOT_LABEL, tokenize };
export type { StackSlot };
