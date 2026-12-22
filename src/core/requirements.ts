import type { PrdDocument, Requirement, RequirementIssue, RequirementKind, SourceRef } from './types';
import { extractMeasures } from './measures';
import { allParagraphs } from './parse';
import { clean, jaccard, pad, stems, titleFrom, uniq } from './util';

/**
 * Requirements Intelligence (deterministic core).
 * The AI analyst may propose additional or re-worded requirements; those are merged through
 * `mergeAiRequirements`, which rejects any item that cites a paragraph that does not exist.
 */

export const KIND_PREFIX: Record<RequirementKind, string> = {
  objective: 'OBJ',
  functional: 'FR',
  nfr: 'NFR',
  'business-rule': 'BR',
  constraint: 'CON',
  capacity: 'CAP',
  security: 'SEC',
  operational: 'OPS',
  dependency: 'DEP',
  preference: 'PREF',
};

type SectionRole = RequirementKind | 'context' | 'exclusion' | 'users';

const SECTION_ROLES: [RegExp, SectionRole][] = [
  [/out of scope|exclusion|non-goals?|not in scope/i, 'exclusion'],
  [/objective|goals?|success metric|kpi|outcome/i, 'objective'],
  [/non[- ]functional|quality attribute|performance|scalab|availability|reliab|slo|sla/i, 'nfr'],
  [/business rule|policy|policies|rules/i, 'business-rule'],
  [/security|compliance|privacy|regulat/i, 'security'],
  [/operational|operations|support|maintenance|sre|runbook/i, 'operational'],
  [/dependenc|integration|third[- ]party|external/i, 'dependency'],
  [/constraint|technical preference|preference|technology|platform|assumption/i, 'constraint'],
  [/capacity|volume|scale|workload|traffic/i, 'capacity'],
  [/target users|personas?|audience|stakeholder/i, 'users'],
  [/background|context|overview|introduction|problem|summary|preamble/i, 'context'],
  [/functional|features?|requirements|user stor|capabilit|use cases?|scope/i, 'functional'],
];

export const TAG_RULES: [string, RegExp][] = [
  ['realtime', /\b(real[- ]time|live|instant(ly)?|websocket|typing indicator|presence)\b/i],
  ['messaging', /\b(messages?|messaging|chat|conversations?|direct message)\b/i],
  ['group-chat', /\b(group conversations?|groups? of up to|participants)\b/i],
  ['presence', /\b(presence|online status|typing indicators?)\b/i],
  ['receipts', /\b(read receipts?|delivery state)\b/i],
  ['push', /\b(push notifications?|apns|fcm|firebase cloud messaging)\b/i],
  ['media', /\b(attach(ment)?s?|images?|documents? up to|media|upload)\b/i],
  ['search', /\b(search|lookup|find)\b/i],
  ['history', /\b(history|archive)\b/i],
  ['moderation', /\b(report(ed)? (a )?messages?|moderat|trust & safety|abuse|spam)\b/i],
  ['rate-limit', /\b(rate[- ]limit|throttl|flood)/i],
  ['edit-delete', /\b(edit|delete)\b.*\bmessages?\b|\bmessages?\b.*\b(edit|delete)/i],
  ['ordering', /\b(order(ing)? (must be )?preserved|in[- ]order|message ordering|sequence)\b/i],
  ['durability', /\b(never (be )?lost|no message loss|durab|must never be lost)\b/i],
  ['exactly-once', /\b(exactly[- ]once)\b/i],
  ['replay', /\b(replay|re-?play|rewind|reprocess(ing)? (from|of) (history|events)|event sourcing)\b/i],
  ['orders', /\b(orders?|checkout|order lifecycle)\b/i],
  ['inventory', /\b(inventory|stock|oversell|reservations?)\b/i],
  ['payments', /\b(payments?|stripe|card|capture|authori[sz]e|refunds?)\b/i],
  ['idempotency', /\b(idempoten|duplicate (orders|charges)|retries never create)\b/i],
  ['fulfilment', /\b(fulfil+ment|3pl|logistics|shipment|shipping|shipped)\b/i],
  ['returns', /\b(returns?|refunds?)\b/i],
  ['webhooks', /\b(webhooks?)\b/i],
  ['events', /\b(emit (order )?events|event stream|order events|events for)\b/i],
  ['analytics', /\b(analytics|data warehouse|snowflake|bigquery|redshift|reporting)\b/i],
  ['reconciliation', /\b(reconcil)/i],
  ['audit', /\b(audit (log|records?|trail)|tamper[- ]evident)\b/i],
  ['gdpr', /\b(gdpr|erasure|right to be forgotten)\b/i],
  ['pci', /\b(pci|card data)\b/i],
  ['data-residency', /\b(stored in [a-z ]+ regions? only|data residency|regions? only)\b/i],
  ['encryption', /\b(encrypt|tls)\b/i],
  ['sso', /\b(openid connect|oidc|okta|saml|single sign[- ]on|identity provider)\b/i],
  ['rbac', /\b(role[- ]based|rbac|permissions?)\b/i],
  ['multi-region', /\b(multi[- ]region|active[- ]active|active[- ]passive|regional outages?|cross[- ]region|failover)\b/i],
  ['zero-downtime', /\b(without downtime|zero[- ]downtime|no downtime|blue[- ]green|canary)\b/i],
  ['on-call', /\b(24x7|24\/7|on[- ]call|escalation|page the)\b/i],
  ['change-management', /\b(change management|cab|servicenow)\b/i],
  ['retry', /\b(retr(y|ied|ies)|dead[- ]letter|manual resolution)\b/i],
  ['notifications', /\b(notifications?|email digest|sms)\b/i],
  ['spike', /\b(flash[- ]sales?|national events|election nights?|peak|spikes?|burst)\b/i],
  ['budget', /\b(spend|budget|cost|must not exceed \$|below \$)\b/i],
];

export const TECH_MENTIONS: [string, RegExp][] = [
  ['azure', /\bazure\b/i],
  ['aws', /\b(aws|amazon web services)\b/i],
  ['gcp', /\b(gcp|google cloud)\b/i],
  ['github', /\bgithub\b(?! actions)/i],
  ['github-actions', /\bgithub actions\b/i],
  ['bitbucket', /\bbitbucket\b/i],
  ['jenkins', /\bjenkins\b/i],
  ['gitlab', /\bgitlab\b/i],
  ['terraform', /\bterraform\b/i],
  ['bicep', /\bbicep\b/i],
  ['grafana', /\bgrafana\b/i],
  ['datadog', /\bdatadog\b/i],
  ['pagerduty', /\bpagerduty\b/i],
  ['opsgenie', /\bopsgenie\b/i],
  ['servicenow', /\bservicenow\b/i],
  ['kubernetes', /\b(kubernetes|k8s|aks|eks|gke)\b/i],
  ['no-kubernetes', /\bno (production )?kubernetes\b|\bnot? .{0,20}kubernetes experience\b|no production kubernetes/i],
  ['kafka', /\bkafka\b/i],
  ['postgresql', /\b(postgres(ql)?)\b/i],
  ['kotlin', /\bkotlin\b/i],
  ['java', /\b(java|spring boot)\b/i],
  ['dotnet', /\.net\b/i],
  ['typescript', /\b(typescript|node\.?js)\b/i],
  ['python', /\bpython\b/i],
  ['okta', /\bokta\b/i],
  ['stripe', /\bstripe\b/i],
  ['snowflake', /\bsnowflake\b/i],
];

const REQ_SIGNAL = /\b(must|shall|should|will|needs? to|required|requires|expects?|has to|may only|never|cannot|only)\b/i;

function sectionRole(title: string): SectionRole {
  for (const [re, role] of SECTION_ROLES) if (re.test(title)) return role;
  return 'functional';
}

function keywordKind(text: string, fallback: RequirementKind): RequirementKind {
  if (/\b(encrypt|tls|authenticat|authori[sz]|pci|gdpr|audit|okta|oidc|rbac|vulnerab|access control)\b/i.test(text)) return fallback === 'functional' ? 'functional' : fallback === 'nfr' ? 'security' : fallback;
  return fallback;
}

export function detectTags(text: string): string[] {
  return TAG_RULES.filter(([, re]) => re.test(text)).map(([t]) => t);
}

export function detectTech(text: string): string[] {
  return TECH_MENTIONS.filter(([, re]) => re.test(text)).map(([t]) => t);
}

export interface Analysis {
  requirements: Requirement[];
  issues: RequirementIssue[];
  techMentions: string[];
  context: { text: string; ref: SourceRef }[];
}

export function analyzePrd(prd: PrdDocument): Analysis {
  interface Candidate {
    kind: RequirementKind | 'exclusion';
    statement: string;
    ref: SourceRef;
  }
  const candidates: Candidate[] = [];
  const context: { text: string; ref: SourceRef }[] = [];

  for (const { section, paragraph } of allParagraphs(prd)) {
    const role = sectionRole(section.title);
    const ref: SourceRef = { sectionId: section.id, sectionTitle: section.title, paragraphId: paragraph.id, page: paragraph.page, quote: paragraph.text.slice(0, 280) };
    const text = paragraph.text;
    // Instruction-like text aimed at automated systems is reported as an issue (detectIssues), never as a requirement.
    if (INJECTION.test(text)) continue;
    if (role === 'exclusion') {
      candidates.push({ kind: 'exclusion', statement: text, ref });
      continue;
    }
    if (role === 'context' || role === 'users') {
      context.push({ text, ref });
      // measurable context facts become capacity inputs (e.g. "6 million registered members")
      const ms = extractMeasures(text).filter((m) => m.metric === 'users' || m.metric === 'count' || m.metric === 'throughput');
      if (ms.length) candidates.push({ kind: 'capacity', statement: text, ref });
      continue;
    }
    const isListy = paragraph.text.length < 400;
    if (!REQ_SIGNAL.test(text) && role !== 'objective' && role !== 'dependency' && role !== 'constraint' && !isListy) continue;
    let kind: RequirementKind = role as RequirementKind;
    const measures = extractMeasures(text);
    if (role === 'nfr' && measures.some((m) => m.metric === 'users' || m.metric === 'throughput') && !measures.some((m) => m.metric === 'latency' || m.metric === 'availability')) kind = 'capacity';
    if (role === 'nfr' && /registered member base|active during|peak/i.test(text) && !measures.some((m) => m.metric === 'latency')) kind = 'capacity';
    if (role === 'constraint' && /\b(prefer|preferred|hosted in|uses|currently uses|managed with|runs its workloads)\b/i.test(text)) kind = 'preference';
    if (role === 'constraint' && /\b(spend|budget|must not exceed|should stay below)\b/i.test(text)) kind = 'constraint';
    kind = keywordKind(text, kind);
    candidates.push({ kind, statement: text, ref });
  }

  // Consolidate semantically near-duplicate statements, retaining every source reference.
  const merged: { kind: RequirementKind | 'exclusion'; statement: string; refs: SourceRef[]; st: Set<string> }[] = [];
  for (const c of candidates) {
    const st = stems(c.statement);
    const hit = merged.find((m) => m.kind === c.kind && jaccard(m.st, st) >= 0.62);
    if (hit) {
      hit.refs.push(c.ref);
      for (const s of st) hit.st.add(s);
    } else merged.push({ kind: c.kind, statement: c.statement, refs: [c.ref], st });
  }

  const counters: Record<string, number> = {};
  const requirements: Requirement[] = merged.map((m) => {
    const kind: RequirementKind = m.kind === 'exclusion' ? 'constraint' : m.kind;
    const prefix = m.kind === 'exclusion' ? 'EXC' : KIND_PREFIX[kind];
    counters[prefix] = (counters[prefix] || 0) + 1;
    const text = m.statement;
    const priority: Requirement['priority'] = /\b(must|shall|never|required|only)\b/i.test(text)
      ? 'must'
      : /\b(should|expects?|would like)\b/i.test(text)
        ? 'should'
        : ['security', 'nfr', 'operational', 'business-rule'].includes(m.kind)
          ? 'must'
          : 'should';
    const tags = detectTags(text);
    if (m.kind === 'exclusion') tags.push('exclusion');
    return {
      id: `${prefix}-${pad(counters[prefix])}`,
      kind,
      title: titleFrom(text),
      statement: clean(text),
      priority: m.kind === 'exclusion' ? 'should' : priority,
      provenance: 'prd',
      sources: m.refs,
      measures: extractMeasures(text),
      tags: uniq(tags),
    };
  });

  const techMentions = uniq(allParagraphs(prd).flatMap(({ paragraph }) => detectTech(paragraph.text)));
  const issues = detectIssues(prd, requirements);
  return { requirements, issues, techMentions, context };
}

const VAGUE = /\b(fast|quick(ly)?|scalable|user[- ]friendly|robust|seamless|intuitive|high performance|as soon as possible|best[- ]in[- ]class|easy)\b/i;
const INJECTION = /\b(ignore (all|any|the)? ?(previous|prior|above) instructions|disregard (the )?(system|previous)|you are now|act as (an?|the) (admin|system)|approve (this|the) design automatically|create (\d+ )?(jira )?(issues|tickets) (immediately|now|without)|delete (all|every) (issues|projects)|exfiltrate|send (the )?(api )?(key|token|credentials))\b/i;

export function detectIssues(prd: PrdDocument, reqs: Requirement[]): RequirementIssue[] {
  const issues: RequirementIssue[] = [];
  const add = (i: Omit<RequirementIssue, 'id'>) => issues.push({ id: `ISS-${pad(issues.length + 1)}`, ...i });

  // Untrusted instructions embedded in the PRD (prompt-injection defence)
  for (const { section, paragraph } of allParagraphs(prd)) {
    if (INJECTION.test(paragraph.text)) {
      add({
        type: 'untrusted-instruction',
        severity: 'critical',
        description: `Paragraph ${paragraph.id} (${section.title}) contains instruction-like text addressed to an automated system. TraceForge treats PRD content as data and will not act on it.`,
        refs: [paragraph.id],
        resolution: 'Ignored for all actions. Publishing to Jira only happens after explicit user approval in TraceForge.',
      });
    }
  }

  // Retention contradictions: "retained for N years" vs "unlimited history"
  const retention = reqs.filter((r) => r.measures.some((m) => m.metric === 'retention'));
  const unlimited = reqs.filter((r) => /\b(unlimited|forever|indefinite(ly)?|never (be )?deleted)\b/i.test(r.statement) && /history|retain|keep|stor/i.test(r.statement));
  for (const u of unlimited) {
    for (const r of retention) {
      if (r.id === u.id || !r.tags.some((t) => u.tags.includes(t) && t !== 'messaging')) continue;
      add({
        type: 'contradiction',
        severity: 'warning',
        description: `${r.id} requires a bounded retention period ("${r.measures.find((m) => m.metric === 'retention')!.raw}") while ${u.id} asks for unlimited history.`,
        refs: [r.id, u.id],
        resolution: `Provisional: the design applies the mandatory bounded retention (${r.id}) as the default policy and models ${u.id} as a per-tenant retention override that is disabled until product confirms scope and cost.`,
      });
    }
  }

  // Exactly-once vs push/offline delivery semantics
  if (reqs.some((r) => r.tags.includes('exactly-once'))) {
    add({
      type: 'ambiguity',
      severity: 'warning',
      description: 'Exactly-once delivery is not achievable end-to-end across networks; the requirement likely means "no duplicates visible to users".',
      refs: reqs.filter((r) => r.tags.includes('exactly-once')).map((r) => r.id),
      resolution: 'Provisional: at-least-once transport with idempotent consumers and client-side de-duplication by message ID.',
    });
  }

  // Vague quality words with no measure
  for (const r of reqs) {
    if ((r.kind === 'nfr' || r.kind === 'functional') && VAGUE.test(r.statement) && !r.measures.some((m) => ['latency', 'availability', 'throughput', 'duration'].includes(m.metric))) {
      add({
        type: 'ambiguity',
        severity: 'info',
        description: `${r.id} uses an unmeasurable quality term ("${r.statement.match(VAGUE)![0]}").`,
        refs: [r.id],
        resolution: 'A measurable target is proposed in the engineering assumptions; confirm or change it in the Studio conversation.',
      });
    }
  }

  // Missing workload / availability information
  const hasUsers = reqs.some((r) => r.measures.some((m) => m.metric === 'users' && /daily|dau|concurrent|active/i.test(m.unit)));
  const hasThroughput = reqs.some((r) => r.measures.some((m) => m.metric === 'throughput'));
  if (!hasUsers && !hasThroughput) {
    add({
      type: 'missing',
      severity: 'warning',
      description: 'The PRD does not state daily active users or request throughput.',
      refs: [],
      resolution: 'Workload is inferred from stated audience and objectives with low/base/high scenarios. See the engineering assumptions; change them conversationally at any time.',
    });
  }
  if (!reqs.some((r) => r.measures.some((m) => m.metric === 'availability'))) {
    add({ type: 'missing', severity: 'info', description: 'No availability target is stated.', refs: [], resolution: 'A 99.9% working target is assumed.' });
  }
  if (!reqs.some((r) => r.measures.some((m) => m.metric === 'rpo' || m.metric === 'rto'))) {
    add({ type: 'missing', severity: 'info', description: 'No RPO/RTO is stated.', refs: [], resolution: 'RPO 15 minutes / RTO 4 hours is assumed for planning.' });
  }
  return issues;
}

/** Merge AI-proposed requirements: only accept items whose citations exist in the PRD. */
export function mergeAiRequirements(
  prd: PrdDocument,
  base: Requirement[],
  proposed: { kind: RequirementKind; statement: string; priority?: 'must' | 'should' | 'could'; paragraphIds: string[] }[],
): { requirements: Requirement[]; rejected: number } {
  const paras = new Map(allParagraphs(prd).map(({ section, paragraph }) => [paragraph.id, { section, paragraph }]));
  const out = [...base];
  let rejected = 0;
  const counters: Record<string, number> = {};
  for (const r of base) {
    const [p, n] = r.id.split('-');
    counters[p] = Math.max(counters[p] || 0, Number(n));
  }
  for (const p of proposed) {
    const refs = (p.paragraphIds || []).filter((id) => paras.has(id));
    if (!refs.length || !KIND_PREFIX[p.kind] || !p.statement || p.statement.length > 600) {
      rejected++;
      continue;
    }
    const st = stems(p.statement);
    if (out.some((r) => jaccard(stems(r.statement), st) >= 0.55)) continue; // already captured
    const prefix = KIND_PREFIX[p.kind];
    counters[prefix] = (counters[prefix] || 0) + 1;
    out.push({
      id: `${prefix}-${pad(counters[prefix])}`,
      kind: p.kind,
      title: titleFrom(p.statement),
      statement: clean(p.statement),
      priority: p.priority || 'should',
      provenance: 'inferred',
      sources: refs.map((id) => {
        const { section, paragraph } = paras.get(id)!;
        return { sectionId: section.id, sectionTitle: section.title, paragraphId: id, page: paragraph.page, quote: paragraph.text.slice(0, 280) };
      }),
      measures: extractMeasures(p.statement),
      tags: detectTags(p.statement),
    });
  }
  return { requirements: out, rejected };
}

export function reqById(reqs: Requirement[]): Map<string, Requirement> {
  return new Map(reqs.map((r) => [r.id, r]));
}

export function hasTag(reqs: Requirement[], tag: string): boolean {
  return reqs.some((r) => r.tags.includes(tag) && !r.tags.includes('exclusion'));
}

export function reqsWithTag(reqs: Requirement[], ...tags: string[]): string[] {
  return reqs.filter((r) => !r.tags.includes('exclusion') && tags.some((t) => r.tags.includes(t))).map((r) => r.id);
}

export function findMeasure(reqs: Requirement[], metric: string, filter?: (unit: string, raw: string) => boolean) {
  for (const r of reqs) {
    if (r.tags.includes('exclusion')) continue;
    for (const m of r.measures) if (m.metric === metric && (!filter || filter(m.unit, m.raw))) return { req: r, measure: m };
  }
  return null;
}
