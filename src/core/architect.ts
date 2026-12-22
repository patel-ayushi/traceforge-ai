import type {
  AlternativeScore, ArchitectureModel, Assumption, CapacityModel, Cloud, Decision, Domain, Pin, RegionMode, Requirement, StackSlot, Style,
} from './types';
import { CATALOG, SLOT_LABEL, TECH, Tech, availableOn, techName } from './catalog';
import { av, asmId, buildAssumptions, cap, computeCapacity, detectDomain, type Overrides } from './assumptions';
import { detectTech, hasTag, reqsWithTag } from './requirements';
import { estimateCost, realtimeCostEstimate } from './cost';
import { buildTopology } from './topology';
import { fmtBytes, fmtNum, pad, round, uniq } from './util';

/**
 * System Architect engine.
 *
 * Design = f(requirements, assumptions, pins). For every stack slot it:
 *   1. derives mandatory capabilities and quantitative limits from requirements + capacity,
 *   2. eliminates candidates that fail a mandatory requirement (before any weighting),
 *   3. scores the remaining candidates on weighted criteria adapted to the project,
 *   4. honours explicit user/PRD pins, flagging conflicts with mandatory requirements.
 * The result is deterministic and explainable (every score is stored on the ADR).
 */

export const SLOT_ORDER: (StackSlot | 'cloud' | 'style' | 'regionMode')[] = [
  'cloud', 'style', 'regionMode', 'compute', 'primaryDb', 'cache', 'messaging', 'realtime', 'search', 'objectStore', 'cdn',
  'identity', 'secrets', 'scm', 'ci', 'iac', 'observability', 'dashboards', 'tracing', 'incident', 'itsm',
];

export function adrId(slot: string): string {
  return `ADR-${pad(SLOT_ORDER.indexOf(slot as never) + 1)}`;
}

/** Engineering defaults preferred by the organisation when compatible with the design. */
export const ORG_DEFAULTS: Partial<Record<StackSlot, string>> = {
  iac: 'terraform', scm: 'bitbucket', ci: 'jenkins', observability: 'datadog', dashboards: 'grafana', incident: 'pagerduty', itsm: 'servicenow', tracing: 'opentelemetry',
};

const CRITERIA = ['scalability', 'reliability', 'security', 'dev', 'cost', 'ops', 'maintainability', 'growth', 'expertise'] as const;
type Criterion = (typeof CRITERIA)[number];
export const CRITERION_LABEL: Record<Criterion, string> = {
  scalability: 'Scalability', reliability: 'Reliability', security: 'Security', dev: 'Dev simplicity', cost: 'Infra cost', ops: 'Ops effort', maintainability: 'Maintainability', growth: 'Future growth', expertise: 'Team expertise',
};

export interface Need {
  slot: StackSlot;
  mandatory: { cap: string; reqIds: string[]; why: string }[];
  quantity?: { limit: 'writesPerSec' | 'storageBytes' | 'eventsPerSec' | 'connections'; required: number; label: string };
  requirementIds: string[];
  rationale: string;
}

interface Ctx {
  reqs: Requirement[];
  domain: Domain;
  assumptions: Assumption[];
  capacity: CapacityModel;
  mentions: string[];
  pins: Pin[];
  cloud: Cloud;
  regionMode: RegionMode;
  weights: Record<Criterion, number>;
}

export function projectWeights(reqs: Requirement[], A: Assumption[]): Record<Criterion, number> {
  const w: Record<Criterion, number> = { scalability: 0.13, reliability: 0.14, security: 0.1, dev: 0.11, cost: 0.11, ops: 0.11, maintainability: 0.09, growth: 0.08, expertise: 0.13 };
  const team = av(A, 'teamSize', 6);
  if (team <= 10) { w.ops += 0.04; w.dev += 0.03; }
  if (av(A, 'monthlyBudgetUsd', 0) > 0) w.cost += 0.05;
  if (av(A, 'availabilityTarget', 99.9) >= 99.95) w.reliability += 0.04;
  if (hasTag(reqs, 'spike')) w.scalability += 0.04;
  if (hasTag(reqs, 'pci') || hasTag(reqs, 'gdpr') || hasTag(reqs, 'audit')) w.security += 0.03;
  const total = Object.values(w).reduce((a, b) => a + b, 0);
  for (const k of CRITERIA) w[k] = round(w[k] / total, 3);
  return w;
}

function strong(reqs: Requirement[]): string[] {
  return reqs.filter((r) => /strongly consistent|never be oversold|must never be oversold|refunds must not exceed|acid|transaction/i.test(r.statement)).map((r) => r.id);
}

/** Which slots this project needs, with mandatory capabilities derived from requirements. */
export function deriveNeeds(ctx: Omit<Ctx, 'weights'>): { needs: Need[]; notApplicable: { slot: StackSlot; reason: string }[] } {
  const { reqs, domain, capacity } = ctx;
  const needs: Need[] = [];
  const na: { slot: StackSlot; reason: string }[] = [];
  const R = (...tags: string[]) => reqsWithTag(reqs, ...tags);
  const latencyReqs = reqs.filter((r) => r.measures.some((m) => m.metric === 'latency')).map((r) => r.id);
  const availReqs = reqs.filter((r) => r.measures.some((m) => m.metric === 'availability')).map((r) => r.id);
  const realtime = hasTag(reqs, 'realtime') && (domain === 'chat' || hasTag(reqs, 'presence'));

  needs.push({
    slot: 'compute',
    mandatory: [
      ...(realtime ? [{ cap: 'websocket', reqIds: R('realtime'), why: 'Long-lived real-time connections' }] : []),
      ...(hasTag(reqs, 'zero-downtime') ? [{ cap: 'zero-downtime', reqIds: R('zero-downtime'), why: 'Zero-downtime releases' }] : []),
    ],
    requirementIds: uniq([...latencyReqs, ...availReqs, ...R('zero-downtime', 'spike')]),
    rationale: 'Runs the API, real-time and worker processes.',
  });

  const writes = domain === 'chat' ? cap(capacity, 'designPeakWrites') : domain === 'commerce' ? cap(capacity, 'peakReservationWrites') + cap(capacity, 'peakCheckoutRps') : cap(capacity, 'peakWrites');
  const storage = domain === 'chat' ? cap(capacity, 'retainedMessageStorage') : domain === 'commerce' ? cap(capacity, 'storageThreeYears') : cap(capacity, 'storagePerYear') * 3;
  const consistency = strong(reqs);
  needs.push({
    slot: 'primaryDb',
    mandatory: [
      ...(consistency.length || hasTag(reqs, 'inventory') ? [{ cap: 'acid', reqIds: uniq([...consistency, ...R('inventory')]), why: 'Multi-row ACID transactions (strong consistency, no overselling)' }] : []),
      ...(hasTag(reqs, 'ordering') ? [{ cap: 'ordered-partition', reqIds: R('ordering'), why: 'Per-conversation ordering' }] : []),
      ...(ctx.regionMode === 'active-active' ? [{ cap: 'multi-region-write', reqIds: R('multi-region'), why: 'Active-active writes in multiple regions' }] : []),
    ],
    requirementIds: uniq([...R('durability', 'ordering', 'history', 'orders', 'inventory', 'payments', 'idempotency', 'audit'), ...consistency]),
    rationale: 'System of record.',
  });
  const dbNeed = needs[needs.length - 1];
  // Two quantitative limits: express the binding one (storage or writes) — both are checked in evaluate().
  dbNeed.quantity = { limit: 'writesPerSec', required: writes, label: `${fmtNum(writes)} peak writes/s` };
  (dbNeed as Need & { storage?: number }).storage = storage;

  const needCache = hasTag(reqs, 'presence') || (realtime && hasTag(reqs, 'rate-limit')) || (domain === 'chat' ? cap(capacity, 'peakReads') : domain === 'commerce' ? cap(capacity, 'peakReadRps') : cap(capacity, 'peakRps')) > 4000;
  if (needCache) needs.push({ slot: 'cache', mandatory: [{ cap: 'ttl', reqIds: R('presence', 'rate-limit'), why: 'Expiring presence/typing state and rate-limit counters' }], requirementIds: R('presence', 'rate-limit', 'realtime'), rationale: 'Ephemeral, high-churn state that must not hit the database.' });
  else na.push({ slot: 'cache', reason: `Peak read load (${fmtNum(domain === 'commerce' ? cap(capacity, 'peakReadRps') : cap(capacity, 'peakRps'))} req/s) is well within primary database capacity and no presence/ephemeral state is required; a cache would add invalidation complexity without measurable benefit.` });

  const asyncTags = ['push', 'moderation', 'events', 'webhooks', 'retry', 'replay', 'analytics'];
  const needMsg = asyncTags.some((t) => hasTag(reqs, t)) || hasTag(reqs, 'search');
  if (needMsg) {
    const rate = domain === 'chat' ? cap(capacity, 'peakAsyncEvents') : domain === 'commerce' ? cap(capacity, 'peakEventsPerSec') : cap(capacity, 'peakWrites');
    needs.push({
      slot: 'messaging',
      mandatory: [
        ...(hasTag(reqs, 'replay') ? [{ cap: 'replay', reqIds: R('replay'), why: 'Consumers must re-read retained history (replay)' }] : []),
        ...(hasTag(reqs, 'events') ? [{ cap: 'pubsub', reqIds: R('events'), why: 'Independent downstream consumers of domain events' }] : []),
        ...(hasTag(reqs, 'retry') ? [{ cap: 'dlq', reqIds: R('retry'), why: 'Exhausted retries surfaced for manual resolution' }] : []),
      ],
      quantity: { limit: 'eventsPerSec', required: rate, label: `${fmtNum(rate)} peak async events/s` },
      requirementIds: R(...asyncTags),
      rationale: 'Decouples side effects (notifications, indexing, integrations) from the request path.',
    });
  } else na.push({ slot: 'messaging', reason: 'No asynchronous side effects, integrations or event consumers are required.' });

  if (realtime) needs.push({ slot: 'realtime', mandatory: [{ cap: 'websocket', reqIds: R('realtime'), why: 'Server push to online clients' }], quantity: { limit: 'connections', required: cap(capacity, 'peakConnections'), label: `${fmtNum(cap(capacity, 'peakConnections'))} peak connections` }, requirementIds: R('realtime', 'presence', 'receipts'), rationale: 'Pushes messages, typing and presence to connected clients.' });
  else na.push({ slot: 'realtime', reason: 'No real-time server push requirement; clients use request/response and webhooks.' });

  if (hasTag(reqs, 'search')) {
    const fulltext = reqs.some((r) => r.tags.includes('search') && /keyword|full[- ]text|relevance|free[- ]text/i.test(r.statement));
    needs.push({ slot: 'search', mandatory: [{ cap: fulltext ? 'fulltext' : 'exact-lookup', reqIds: R('search'), why: fulltext ? 'Keyword search over large text corpus' : 'Exact lookups by identifiers' }], requirementIds: R('search'), rationale: 'Search capability.' });
  } else na.push({ slot: 'search', reason: 'No search requirement in the PRD.' });

  if (hasTag(reqs, 'media') || hasTag(reqs, 'audit') || hasTag(reqs, 'reconciliation')) {
    needs.push({ slot: 'objectStore', mandatory: hasTag(reqs, 'audit') && reqs.some((r) => /tamper/i.test(r.statement)) ? [{ cap: 'immutability', reqIds: R('audit'), why: 'Tamper-evident retention (WORM)' }] : [], requirementIds: R('media', 'audit', 'reconciliation'), rationale: 'Binary objects, reports and immutable archives.' });
  } else na.push({ slot: 'objectStore', reason: 'No binary objects, archives or reports are stored.' });

  needs.push({ slot: 'cdn', mandatory: [{ cap: 'waf', reqIds: R('encryption', 'rate-limit'), why: 'Public endpoints need TLS termination and WAF' }], requirementIds: R('media', 'encryption', 'rate-limit'), rationale: 'Public entry point.' });
  needs.push({ slot: 'identity', mandatory: [], requirementIds: R('sso', 'rbac'), rationale: 'Authentication.' });
  needs.push({ slot: 'secrets', mandatory: [], requirementIds: R('encryption', 'pci'), rationale: 'Secrets and keys.' });
  needs.push({ slot: 'scm', mandatory: [], requirementIds: reqs.filter((r) => /source code|hosted in|github|bitbucket|gitlab/i.test(r.statement)).map((r) => r.id), rationale: 'Source control.' });
  needs.push({ slot: 'ci', mandatory: [], requirementIds: uniq([...R('zero-downtime', 'change-management'), ...reqs.filter((r) => /actions|jenkins|pipelines/i.test(r.statement)).map((r) => r.id)]), rationale: 'Build and deploy.' });
  needs.push({ slot: 'iac', mandatory: [], requirementIds: reqs.filter((r) => /terraform|infrastructure is managed|bicep|cloudformation/i.test(r.statement)).map((r) => r.id), rationale: 'Infrastructure as code.' });
  needs.push({ slot: 'observability', mandatory: [], requirementIds: uniq([...availReqs, ...latencyReqs, ...reqs.filter((r) => /grafana|datadog|dashboards|alerting/i.test(r.statement)).map((r) => r.id)]), rationale: 'Telemetry.' });
  needs.push({ slot: 'dashboards', mandatory: [], requirementIds: reqs.filter((r) => /dashboards?/i.test(r.statement)).map((r) => r.id), rationale: 'Dashboards.' });
  needs.push({ slot: 'tracing', mandatory: [], requirementIds: latencyReqs, rationale: 'Distributed tracing.' });
  if (hasTag(reqs, 'on-call') || av(ctx.assumptions, 'availabilityTarget', 99.9) >= 99.9) needs.push({ slot: 'incident', mandatory: [], requirementIds: uniq([...R('on-call'), ...availReqs]), rationale: 'On-call and escalation.' });
  else na.push({ slot: 'incident', reason: 'No 24x7 or high-availability operating requirement.' });
  if (hasTag(reqs, 'change-management')) needs.push({ slot: 'itsm', mandatory: [{ cap: 'change-management', reqIds: R('change-management'), why: 'Production changes follow change management' }], requirementIds: R('change-management'), rationale: 'Change records.' });
  else na.push({ slot: 'itsm', reason: 'The PRD defines no ITSM or change-management process; add one conversationally if your organisation requires it.' });
  return { needs, notApplicable: na };
}

function prdMentioned(t: Tech, mentions: string[]): boolean {
  return !!t.expertise?.some((e) => mentions.includes(e)) && ['scm', 'ci', 'iac', 'observability', 'dashboards', 'incident', 'itsm', 'identity'].includes(t.slot);
}

function evaluate(need: Need, ctx: Ctx, chosenSoFar: Partial<Record<StackSlot, string | null>>): AlternativeScore[] {
  const cands = CATALOG.filter((t) => t.slot === need.slot && availableOn(t, ctx.cloud));
  const budget = av(ctx.assumptions, 'monthlyBudgetUsd', 0);
  const storage = (need as Need & { storage?: number }).storage;
  return cands
    .map((t) => {
      const criteria: Record<string, number> = { ...t.scores, expertise: 3 };
      const notes: string[] = [];
      let eliminatedBy: string | undefined;
      for (const m of need.mandatory) {
        const ok = t.caps.includes(m.cap) || (m.cap === 'replay' && t.caps.includes('archive-replay'));
        if (!ok && !eliminatedBy) eliminatedBy = `${m.why} (${m.reqIds.join(', ') || 'derived'}) — lacks “${m.cap}”`;
      }
      if (need.quantity && t.limits?.[need.quantity.limit] !== undefined) {
        const limit = t.limits[need.quantity.limit]!;
        const headroom = limit / Math.max(1, need.quantity.required);
        if (headroom < 1 && !eliminatedBy) eliminatedBy = `Capacity: needs ${need.quantity.label}; planning ceiling ${fmtNum(limit)}`;
        else if (headroom < 2) { criteria.scalability = Math.max(1, criteria.scalability - 1.5); notes.push(`only ${round(headroom, 1)}× headroom`); }
        else if (headroom > 20) { criteria.scalability = Math.min(5, criteria.scalability + 0.3); notes.push(`${fmtNum(headroom)}× headroom`); }
        else notes.push(`${round(headroom, 1)}× headroom`);
      }
      if (storage && t.limits?.storageBytes !== undefined) {
        if (t.limits.storageBytes < storage && !eliminatedBy) eliminatedBy = `Capacity: ${fmtBytes(storage)} retained data exceeds planning ceiling ${fmtBytes(t.limits.storageBytes)}`;
        else if (t.limits.storageBytes < storage * 2) { criteria.scalability = Math.max(1, criteria.scalability - 1); notes.push('storage headroom < 2×'); }
      }
      if (t.expertise?.some((e) => ctx.mentions.includes(e))) { criteria.expertise = 5; notes.push('matches stated team/org experience'); }
      if (t.antiExpertise?.some((e) => ctx.mentions.includes(e))) { criteria.expertise = 1; notes.push('team has no stated experience'); }
      if (need.slot === 'realtime') {
        const c = realtimeCostEstimate(t.id, cap(ctx.capacity, 'peakConnections'));
        if (budget) {
          const share = c / budget;
          criteria.cost = share > 0.5 ? 1 : share > 0.25 ? 2 : share > 0.1 ? 3.5 : 5;
          notes.push(`~$${fmtNum(c)}/month at peak connections (${Math.round(share * 100)}% of budget)`);
        }
      }
      if (need.slot === 'dashboards') {
        const obs = chosenSoFar.observability;
        if ((obs === 'datadog' && t.id === 'datadog-dashboards') || (obs === 'grafana-cloud' && t.id === 'grafana')) { criteria.maintainability = 5; criteria.ops = 5; notes.push('same vendor as observability platform'); }
      }
      if (need.slot === 'search' && t.id === 'db-native-search' && chosenSoFar.primaryDb && !TECH.get(chosenSoFar.primaryDb)?.caps.includes('relational')) {
        criteria.dev = 3; notes.push('primary store has limited secondary-index querying');
      }
      if (need.slot === 'scm' || need.slot === 'ci') {
        const scm = chosenSoFar.scm;
        if (need.slot === 'ci' && scm && ((scm === 'github' && t.id === 'github-actions') || (scm === 'bitbucket' && t.id === 'bitbucket-pipelines') || (scm === 'gitlab' && t.id === 'gitlab-ci'))) notes.push('native to chosen source control');
      }
      let total = CRITERIA.reduce((a, c) => a + ctx.weights[c] * (criteria[c] ?? 3), 0) * 20; // → 0..100
      if (prdMentioned(t, ctx.mentions)) { total += 30; notes.push('named in the PRD'); }
      else if (ORG_DEFAULTS[need.slot] === t.id) { total += 20; notes.push('organisation engineering default'); }
      return { option: t.id, label: t.name, total: round(total, 1), criteria: Object.fromEntries(Object.entries(criteria).map(([k, v]) => [k, round(v, 1)])), eliminatedBy, notes: notes.join('; ') };
    })
    .sort((a, b) => (a.eliminatedBy ? 1 : 0) - (b.eliminatedBy ? 1 : 0) || b.total - a.total);
}

function decideCloud(reqs: Requirement[], mentions: string[], pins: Pin[]): Decision {
  const pin = pins.find((p) => p.slot === 'cloud');
  const prefs: Cloud[] = (['azure', 'aws', 'gcp'] as Cloud[]).filter((c) => mentions.includes(c));
  const alts: AlternativeScore[] = (['azure', 'aws', 'gcp'] as Cloud[]).map((c) => {
    const preferred = prefs.includes(c);
    const total = (preferred ? 85 : 60) + (c === 'aws' ? 2 : c === 'azure' ? 1 : 0);
    return { option: c, label: c === 'azure' ? 'Microsoft Azure' : c === 'aws' ? 'Amazon Web Services' : 'Google Cloud', total, criteria: { preference: preferred ? 5 : 3, services: 5, expertise: preferred ? 5 : 3 }, notes: preferred ? 'organisational agreement / existing workloads stated in the PRD' : 'no stated organisational relationship' };
  }).sort((a, b) => b.total - a.total);
  const chosen = (pin?.value as Cloud) || (alts[0].option as Cloud);
  const prefReqs = reqs.filter((r) => /\b(azure|aws|gcp|google cloud|amazon)\b/i.test(r.statement)).map((r) => r.id);
  return {
    id: adrId('cloud'), slot: 'cloud', title: 'Cloud provider', chosen,
    context: prefReqs.length ? `The PRD states a cloud relationship (${prefReqs.join(', ')}). All required managed services are available on each provider, so organisational fit dominates.` : 'No cloud preference is stated; all candidates provide the required managed services.',
    decision: `Host on ${alts.find((a) => a.option === chosen)!.label}.`,
    alternatives: alts, consequences: ['All managed services are selected from this provider unless a cross-cloud service is explicitly justified.'],
    requirementIds: prefReqs, assumptionIds: [], status: pin ? 'pinned' : 'accepted',
  };
}

function decideRegionMode(reqs: Requirement[], A: Assumption[], pins: Pin[]): Decision {
  const availability = av(A, 'availabilityTarget', 99.9);
  const rto = av(A, 'rtoMinutes', 240);
  const rpo = av(A, 'rpoMinutes', 15);
  const regional = reqsWithTag(reqs, 'multi-region');
  const options: { option: RegionMode; label: string; ok: boolean; total: number; notes: string; eliminatedBy?: string }[] = [
    { option: 'single', label: 'Single region, zone-redundant', ok: availability < 99.95 && rto > 60, total: 0, notes: 'Lowest cost/complexity; regional outage recovery by redeploying from IaC and geo-backups (hours).' },
    { option: 'active-passive', label: 'Active–passive (warm standby in a second region)', ok: true, total: 0, notes: 'Replicated data and pre-provisioned standby; DNS/edge failover within minutes.' },
    { option: 'active-active', label: 'Active–active multi-region', ok: true, total: 0, notes: 'Lowest RTO but requires multi-writer data and conflict handling.' },
  ];
  for (const o of options) {
    if (o.option === 'single' && (rto <= 60 || availability >= 99.95)) o.eliminatedBy = `RTO ${rto} min / availability ${availability}% cannot be met by rebuilding a region from IaC`;
    o.total = o.option === 'single' ? 80 : o.option === 'active-passive' ? (availability >= 99.99 ? 70 : 78) : availability >= 99.99 || rto < 5 ? 82 : 55;
  }
  const pin = pins.find((p) => p.slot === 'regionMode');
  const sorted = options.sort((a, b) => (a.eliminatedBy ? 1 : 0) - (b.eliminatedBy ? 1 : 0) || b.total - a.total);
  const chosen = (pin?.value as RegionMode) || sorted[0].option;
  return {
    id: adrId('regionMode'), slot: 'regionMode', title: 'Regional topology & disaster recovery', chosen,
    context: `Availability target ${availability}%, RPO ${rpo} min, RTO ${rto} min${regional.length ? ` (${regional.join(', ')})` : ''}.`,
    decision: `${options.find((o) => o.option === chosen)!.label}.`,
    alternatives: sorted.map((o) => ({ option: o.option, label: o.label, total: o.total, criteria: {}, eliminatedBy: o.eliminatedBy, notes: o.notes })),
    consequences: chosen === 'single' ? ['Regional outage recovery relies on IaC redeploy + geo-redundant backups.'] : chosen === 'active-passive' ? ['Asynchronous cross-region replication bounds RPO by replication lag.', 'Failover runbook and quarterly failover tests required.'] : ['All data stores must support multi-region writes and conflict resolution.', 'Highest cost and testing burden.'],
    requirementIds: uniq([...regional, ...reqs.filter((r) => r.measures.some((m) => ['availability', 'rpo', 'rto'].includes(m.metric))).map((r) => r.id)]),
    assumptionIds: [asmId(A, 'availabilityTarget'), asmId(A, 'rtoMinutes'), asmId(A, 'rpoMinutes')].filter(Boolean) as string[],
    status: pin ? 'pinned' : 'accepted',
  };
}

function decideStyle(reqs: Requirement[], A: Assumption[], domain: Domain, pins: Pin[], realtime: boolean): Decision {
  const team = av(A, 'teamSize', 6);
  const profiles = 1 + (realtime ? 1 : 0) + (hasTag(reqs, 'push') || hasTag(reqs, 'events') || hasTag(reqs, 'webhooks') ? 1 : 0) + (hasTag(reqs, 'search') ? 1 : 0);
  const opts: AlternativeScore[] = [
    { option: 'modular-monolith', label: 'Modular monolith + separately scaled worker/real-time processes', total: 0, criteria: { dev: 5, ops: 4, scalability: 3, teamFit: team <= 15 ? 5 : 3 }, notes: 'One deployable API with enforced module boundaries; workers and real-time gateway scale independently.' },
    { option: 'microservices', label: 'Microservices per bounded context', total: 0, criteria: { dev: 2, ops: 2, scalability: 5, teamFit: team >= 25 ? 5 : team >= 15 ? 3 : 1 }, notes: 'Independent deployability at the cost of distributed transactions, service discovery and contract testing.' },
    { option: 'serverless', label: 'Serverless functions', total: 0, criteria: { dev: 4, ops: 5, scalability: 4, teamFit: 4 }, notes: 'Lowest idle cost; cold starts and execution limits.' },
  ];
  for (const o of opts) {
    o.total = round((o.criteria.dev * 0.25 + o.criteria.ops * 0.25 + o.criteria.scalability * 0.25 + o.criteria.teamFit * 0.25) * 20, 1);
    if (o.option === 'serverless' && realtime) o.eliminatedBy = 'Long-lived WebSocket connections are not supported by function runtimes';
    if (o.option === 'serverless' && hasTag(reqs, 'inventory')) { o.total -= 10; o.notes += ' Connection pooling to the relational store under flash-sale bursts needs a proxy.'; }
  }
  const pin = pins.find((p) => p.slot === 'style');
  opts.sort((a, b) => (a.eliminatedBy ? 1 : 0) - (b.eliminatedBy ? 1 : 0) || b.total - a.total);
  const chosen = (pin?.value as Style) || (opts[0].option as Style);
  return {
    id: adrId('style'), slot: 'style', title: 'Application architecture style', chosen,
    context: `${team} engineers; ${profiles} distinct scaling profiles (API${realtime ? ', real-time connections' : ''}${hasTag(reqs, 'push') || hasTag(reqs, 'events') ? ', async workers' : ''}${hasTag(reqs, 'search') ? ', indexing' : ''}).`,
    decision: `${opts.find((o) => o.option === chosen)!.label}.`,
    alternatives: opts,
    consequences: chosen === 'modular-monolith' ? ['Module boundaries enforced with architecture tests; modules communicate through in-process interfaces and the async bus.', 'A module can be extracted later if its scaling or ownership diverges.'] : chosen === 'microservices' ? ['Each service owns its data; cross-service workflows use events and sagas.', 'Requires contract tests, service mesh or gateway policies, and per-service pipelines.'] : ['Functions per endpoint/event; state externalised.'],
    requirementIds: reqs.filter((r) => /engineers|team/i.test(r.statement)).map((r) => r.id),
    assumptionIds: [asmId(A, 'teamSize')].filter(Boolean) as string[],
    status: pin ? 'pinned' : 'accepted',
  };
}

function decisionForSlot(need: Need, ctx: Ctx, chosenSoFar: Partial<Record<StackSlot, string | null>>): Decision {
  const alts = evaluate(need, ctx, chosenSoFar);
  const pin = ctx.pins.find((p) => p.slot === need.slot);
  const best = alts.find((a) => !a.eliminatedBy) ?? alts[0];
  let chosen = best?.option ?? '';
  let status: Decision['status'] = 'accepted';
  let conflict: string | undefined;
  if (pin) {
    chosen = pin.value;
    status = 'pinned';
    const alt = alts.find((a) => a.option === pin.value);
    if (!alt) {
      const t = TECH.get(pin.value);
      conflict = t ? `${t.name} is not native to ${ctx.cloud.toUpperCase()}; cross-cloud networking, identity and cost must be managed explicitly.` : undefined;
      if (conflict) status = 'conflict';
    } else if (alt.eliminatedBy) {
      status = 'conflict';
      conflict = `User-selected ${alt.label} conflicts with a mandatory requirement: ${alt.eliminatedBy}.`;
    }
  }
  const chosenAlt = alts.find((a) => a.option === chosen);
  const t = TECH.get(chosen);
  const runnerUp = alts.find((a) => a.option !== chosen && !a.eliminatedBy);
  const eliminated = alts.filter((a) => a.eliminatedBy);
  const ctxParts = [need.rationale];
  if (need.mandatory.length) ctxParts.push(`Mandatory: ${need.mandatory.map((m) => `${m.why} [${m.reqIds.join(', ') || 'derived'}]`).join('; ')}.`);
  if (need.quantity) ctxParts.push(`Load: ${need.quantity.label}.`);
  const storage = (need as Need & { storage?: number }).storage;
  if (storage) ctxParts.push(`Retained data: ${fmtBytes(storage)}.`);
  const reason = pin
    ? `Pinned by ${pin.by === 'user' ? 'the user' : 'the PRD'}: “${pin.reason}”.`
    : `Highest weighted score (${chosenAlt?.total ?? '—'})${runnerUp ? ` vs ${runnerUp.label} (${runnerUp.total})` : ''}${chosenAlt?.notes ? `; ${chosenAlt.notes}` : ''}.`;
  return {
    id: adrId(need.slot), slot: need.slot, title: SLOT_LABEL[need.slot],
    context: ctxParts.join(' '),
    decision: `Use ${techName(chosen)}. ${reason}`,
    chosen,
    alternatives: alts,
    consequences: uniq([t?.tradeoffs || '', ...(eliminated.length ? [`Eliminated by mandatory requirements: ${eliminated.map((e) => e.label).join(', ')}.`] : [])].filter((x) => x && x !== '—')),
    requirementIds: uniq([...need.requirementIds, ...need.mandatory.flatMap((m) => m.reqIds)]),
    assumptionIds: [],
    status,
    conflict,
  };
}

export interface ArchitectInput {
  requirements: Requirement[];
  assumptionOverrides: Overrides;
  pins: Pin[];
}

export function buildArchitecture(input: ArchitectInput, systemName: string): ArchitectureModel {
  const reqs = input.requirements.filter((r) => !r.tags.includes('exclusion'));
  const mentions0 = uniq(reqs.flatMap((r) => detectTech(r.statement)));
  const mentions = mentions0.includes('no-kubernetes') ? mentions0.filter((x) => x !== 'kubernetes') : mentions0;
  const domain = detectDomain(reqs);
  const assumptions = buildAssumptions(reqs, domain, input.assumptionOverrides);
  const capacity = computeCapacity(domain, assumptions);
  const pins = input.pins;

  const cloudD = decideCloud(reqs, mentions, pins);
  const cloud = cloudD.chosen as Cloud;
  const regionD = decideRegionMode(reqs, assumptions, pins);
  const regionMode = regionD.chosen as RegionMode;
  const realtime = hasTag(reqs, 'realtime') && (domain === 'chat' || hasTag(reqs, 'presence'));
  const styleD = decideStyle(reqs, assumptions, domain, pins, realtime);
  const weights = projectWeights(reqs, assumptions);
  const ctx: Ctx = { reqs, domain, assumptions, capacity, mentions, pins, cloud, regionMode, weights };
  const { needs, notApplicable } = deriveNeeds(ctx);

  // Pins can force a slot that the derivation found unnecessary (e.g. "add Kafka").
  for (const p of pins) {
    const t = TECH.get(p.value);
    if (t && !needs.some((n) => n.slot === t.slot) && !['cloud', 'style', 'regionMode'].includes(p.slot)) {
      needs.push({ slot: t.slot, mandatory: [], requirementIds: [], rationale: `Added at the user’s request: “${p.reason}”.` });
      const i = notApplicable.findIndex((n) => n.slot === t.slot);
      if (i >= 0) notApplicable.splice(i, 1);
    }
  }

  const stack = Object.fromEntries((Object.keys(SLOT_LABEL) as StackSlot[]).map((s) => [s, null])) as Record<StackSlot, string | null>;
  const decisions: Decision[] = [cloudD, styleD, regionD];
  const order = SLOT_ORDER.filter((s) => !['cloud', 'style', 'regionMode'].includes(s)) as StackSlot[];
  for (const slot of order) {
    const need = needs.find((n) => n.slot === slot);
    if (!need) continue;
    // Identity: PRD-named IdP wins; otherwise cloud-native CIAM.
    const d = decisionForSlot(need, ctx, stack);
    if (slot === 'identity' && !ctx.pins.some((p) => p.slot === 'identity')) {
      if (mentions.includes('okta')) d.chosen = 'okta';
      else if (hasTag(reqs, 'sso')) d.chosen = 'existing-oidc';
      const ch = d.alternatives.find((a) => a.option === d.chosen);
      if (ch && (mentions.includes('okta') || hasTag(reqs, 'sso'))) {
        ch.notes = ['mandated by the PRD', ch.notes].filter(Boolean).join('; ');
        for (const a of d.alternatives) if (a !== ch && !a.eliminatedBy) a.eliminatedBy = `PRD mandates the existing identity provider (${reqsWithTag(reqs, 'sso').join(', ')})`;
        d.alternatives.sort((a, b) => (a.eliminatedBy ? 1 : 0) - (b.eliminatedBy ? 1 : 0) || b.total - a.total);
      }
      d.decision = `Use ${techName(d.chosen)}. ${mentions.includes('okta') || hasTag(reqs, 'sso') ? 'The PRD mandates the existing identity provider.' : d.decision.split('. ').slice(1).join('. ')}`;
    }
    stack[slot] = d.chosen;
    decisions.push(d);
  }
  // Attach assumption references to capacity-sensitive decisions.
  for (const d of decisions) {
    if (['primaryDb', 'messaging', 'realtime', 'compute', 'cache'].includes(d.slot)) {
      d.assumptionIds = uniq([...d.assumptionIds, ...['dau', 'eventDayUsers', 'msgsPerUserPerDay', 'peakFactor', 'concurrencyRatio', 'avgFanout', 'offlineShare', 'peakOrdersPerMin', 'eventsPerOrder', 'readWriteRatio', 'retentionDays'].map((k) => asmId(assumptions, k)).filter(Boolean) as string[]]);
    }
  }

  const regions = regionsFor(cloud, reqs, regionMode);
  const availability = av(assumptions, 'availabilityTarget', 99.9);
  // The latency SLO is the strictest percentile-qualified latency in the PRD (e.g. “p99 < 300 ms”);
  // propagation deadlines such as “removed within 60 seconds” are not request-latency objectives.
  const lat = reqs.filter((r) => !r.tags.includes('exclusion')).flatMap((r) => r.measures).filter((m) => m.metric === 'latency');
  const latency = [...lat.filter((m) => m.percentile), ...lat.filter((m) => !m.percentile && (m.normalized ?? 0) <= 5000)].sort((a, b) => (a.percentile ? 0 : 1) - (b.percentile ? 0 : 1) || (a.normalized ?? 0) - (b.normalized ?? 0))[0];
  const slo = { availability, latencyP99Ms: latency?.normalized ?? 500, rpoMinutes: av(assumptions, 'rpoMinutes', 15), rtoMinutes: av(assumptions, 'rtoMinutes', 240) };

  const capabilities = uniq([
    ...(hasTag(reqs, 'replay') ? ['message-replay'] : []),
    ...(hasTag(reqs, 'idempotency') ? ['idempotent-writes'] : []),
    ...(hasTag(reqs, 'events') ? ['transactional-outbox'] : []),
    ...(hasTag(reqs, 'ordering') ? ['per-partition-ordering'] : []),
    ...(hasTag(reqs, 'rate-limit') ? ['rate-limiting'] : []),
    ...(hasTag(reqs, 'gdpr') ? ['data-subject-erasure'] : []),
    ...(hasTag(reqs, 'audit') ? ['tamper-evident-audit'] : []),
    ...(regionMode !== 'single' ? ['regional-failover'] : []),
  ]);

  const partial: ArchitectureModel = {
    domain, systemName, cloud, style: styleD.chosen as Style, regionMode, regions, stack, capabilities, decisions,
    components: [], entities: [], apis: [], flows: [], risks: [], cost: [], slo, capacity, assumptions, notApplicable,
  };
  const topo = buildTopology(partial, reqs);
  partial.components = topo.components;
  partial.entities = topo.entities;
  partial.apis = topo.apis;
  partial.flows = topo.flows;
  for (const d of decisions) {
    d.assumptionIds = uniq(d.assumptionIds);
  }
  const cost = estimateCost(domain, stack, capacity, regionMode);
  partial.cost = cost.lines;
  partial.risks = deriveRisks(partial, reqs, cost.total);
  return partial;
}

export function regionsFor(cloud: Cloud, reqs: Requirement[], mode: RegionMode): string[] {
  const eu = reqs.some((r) => r.tags.includes('data-residency') && r.measures.some((m) => m.metric === 'region' && m.unit === 'EU'));
  const explicit = reqs.map((r) => r.statement.match(/\b(us-(?:east|west)-\d|eu-(?:west|central)-\d|ap-[a-z]+-\d)\b/)?.[1]).find(Boolean);
  const table: Record<Cloud, { us: string[]; eu: string[] }> = {
    azure: { us: ['East US 2', 'Central US'], eu: ['West Europe', 'North Europe'] },
    aws: { us: ['us-east-1', 'us-west-2'], eu: ['eu-west-1', 'eu-central-1'] },
    gcp: { us: ['us-central1', 'us-east4'], eu: ['europe-west1', 'europe-west4'] },
  };
  const pair = eu ? table[cloud].eu : table[cloud].us;
  const primary = explicit && cloud === 'aws' ? explicit : pair[0];
  const secondary = pair.find((p) => p !== primary) ?? pair[1];
  return mode === 'single' ? [primary] : [primary, secondary];
}

function deriveRisks(m: ArchitectureModel, reqs: Requirement[], total: { low: number; high: number }): ArchitectureModel['risks'] {
  const risks: ArchitectureModel['risks'] = [];
  const add = (r: Omit<ArchitectureModel['risks'][number], 'id'>) => risks.push({ id: `RSK-${pad(risks.length + 1)}`, ...r });
  for (const d of m.decisions.filter((x) => x.status === 'conflict')) add({ title: `Decision conflict: ${d.title}`, severity: 'critical', description: d.conflict || 'Pinned choice conflicts with a mandatory requirement.', mitigation: 'Revisit the pinned technology or relax the conflicting requirement with the product owner.', refs: [d.id, ...d.requirementIds], status: 'open' });
  const budget = av(m.assumptions, 'monthlyBudgetUsd', 0);
  if (budget && total.high > budget) add({ title: 'Infrastructure cost may exceed budget', severity: total.low > budget ? 'high' : 'medium', description: `Indicative monthly range ${'$' + fmtNum(total.low)}–${'$' + fmtNum(total.high)} vs budget ${'$' + fmtNum(budget)}.`, mitigation: 'Validate unit prices with the provider calculator; apply reserved capacity, tiered storage and observability sampling.', refs: ['sec-cost', ...reqs.filter((r) => r.tags.includes('budget')).map((r) => r.id)], status: 'open' });
  for (const a of m.assumptions.filter((x) => x.confidence === 'low' && x.provenance === 'assumption' && ['dau', 'msgsPerUserPerDay', 'concurrencyRatio', 'readWriteRatio', 'avgFanout'].includes(x.key))) {
    add({ title: `Workload assumption: ${a.label}`, severity: 'medium', description: `${a.id} (${fmtNum(Number(a.value))}${a.unit ? ' ' + a.unit : ''}) is inferred with low confidence and drives capacity and cost.`, mitigation: 'Instrument the metric from day one, load-test at the high scenario, and revisit after the first 30 days of production data.', refs: [a.id], status: 'open' });
  }
  for (const d of m.decisions) {
    const alt = d.alternatives.find((a) => a.option === d.chosen);
    if (alt?.notes.includes('only') && alt.notes.includes('headroom')) add({ title: `Limited headroom: ${d.title}`, severity: 'high', description: `${techName(d.chosen)} has ${alt.notes}.`, mitigation: 'Load-test at the high scenario; define the scale-out or migration trigger in the runbook.', refs: [d.id], status: 'open' });
  }
  if (m.stack.primaryDb && TECH.get(m.stack.primaryDb)?.caps.includes('relational') && !TECH.get(m.stack.primaryDb)?.caps.includes('distributed') && hasTag(reqs, 'spike')) add({ title: 'Single-writer database under burst load', severity: 'medium', description: 'Flash-sale/event bursts concentrate writes on one primary.', mitigation: 'Row-level locking strategy for hot rows, connection pooling, and load tests at 2× stated peak.', refs: [adrId('primaryDb')], status: 'open' });
  if (m.regionMode === 'active-passive') add({ title: 'Failover never exercised', severity: 'high', description: 'Warm-standby regions frequently fail when first used.', mitigation: 'Quarterly game-day failover with measured RTO/RPO.', refs: [adrId('regionMode')], status: 'open' });
  if (hasTag(reqs, 'pci')) add({ title: 'PCI scope creep', severity: 'high', description: 'Logging or storing card-adjacent data could pull services into PCI scope.', mitigation: 'Tokenised payment elements only; log scrubbing tests; quarterly scope review.', refs: reqsWithTag(reqs, 'pci'), status: 'open' });
  if (hasTag(reqs, 'replay')) add({ title: 'Replay of side-effecting events', severity: 'medium', description: 'Replaying the event log can re-trigger notifications or integrations.', mitigation: 'Consumers must be idempotent and replay jobs must run in a side-effect-suppressed mode.', refs: reqsWithTag(reqs, 'replay'), status: 'open' });
  return risks;
}

export function decisionBySlot(m: ArchitectureModel, slot: string): Decision | undefined {
  return m.decisions.find((d) => d.slot === slot);
}

export function describeStack(m: ArchitectureModel): { slot: StackSlot; label: string; tech: string }[] {
  return (Object.keys(SLOT_LABEL) as StackSlot[]).filter((s) => m.stack[s]).map((s) => ({ slot: s, label: SLOT_LABEL[s], tech: techName(m.stack[s]) }));
}

export { techName };
