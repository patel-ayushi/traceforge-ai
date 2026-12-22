import type { Assumption, CapacityFigure, CapacityModel, Domain, Provenance, Requirement } from './types';
import { findMeasure, hasTag } from './requirements';
import { fmtNum, pad, round } from './util';

/**
 * Intelligent Assumption Engine + deterministic capacity model.
 *
 * Every value the PRD does not state is an explicit, labelled assumption with
 * low/base/high scenarios, rationale, confidence and the design sections that depend on it.
 * Capacity figures are pure functions of assumptions → reproducible and recalculated on change.
 */

export type Overrides = Record<string, { value: number | string; note?: string; at: string }>;

interface Def {
  key: string;
  label: string;
  unit?: string;
  aliases: RegExp;
  dependents: string[];
}

export const ASSUMPTION_DEFS: Def[] = [
  { key: 'dau', label: 'Daily active users', unit: 'users', aliases: /\b(daily active users|dau|active users|users per day)\b/i, dependents: ['sec-capacity', 'sec-database', 'sec-scalability', 'sec-cost', 'sec-infrastructure'] },
  { key: 'registeredUsers', label: 'Registered user base', unit: 'users', aliases: /\b(registered (users|members)|member base|user base)\b/i, dependents: ['sec-capacity'] },
  { key: 'eventDayUsers', label: 'Event-day active users (spike scenario)', unit: 'users', aliases: /\b(event[- ]day|peak day|spike) users\b/i, dependents: ['sec-capacity', 'sec-scalability', 'sec-cost'] },
  { key: 'msgsPerUserPerDay', label: 'Messages sent per active user per day', unit: 'messages', aliases: /\bmessages? (sent )?per (active )?user\b/i, dependents: ['sec-capacity', 'sec-database', 'sec-cost'] },
  { key: 'peakFactor', label: 'Peak-to-average traffic ratio', unit: '×', aliases: /\b(peak[- ]to[- ]average|peak factor)\b/i, dependents: ['sec-capacity', 'sec-scalability'] },
  { key: 'concurrencyRatio', label: 'Peak concurrent share of active users', unit: '%', aliases: /\b(concurren(t|cy) (ratio|share)|concurrent users)\b/i, dependents: ['sec-capacity', 'sec-scalability', 'sec-cost'] },
  { key: 'avgMessageBytes', label: 'Average stored message size (incl. metadata)', unit: 'bytes', aliases: /\b(message size)\b/i, dependents: ['sec-capacity', 'sec-database'] },
  { key: 'mediaShare', label: 'Share of messages with attachments', unit: '%', aliases: /\b(attachment share|media share)\b/i, dependents: ['sec-capacity', 'sec-cost'] },
  { key: 'avgAttachmentBytes', label: 'Average attachment size', unit: 'bytes', aliases: /\b(attachment size)\b/i, dependents: ['sec-capacity', 'sec-cost'] },
  { key: 'avgFanout', label: 'Average recipients per message', unit: 'recipients', aliases: /\b(fan[- ]?out|recipients per message)\b/i, dependents: ['sec-capacity', 'sec-scalability'] },
  { key: 'offlineShare', label: 'Recipients offline at delivery time', unit: '%', aliases: /\b(offline (share|ratio|recipients))\b/i, dependents: ['sec-capacity'] },
  { key: 'retentionDays', label: 'Primary data retention', unit: 'days', aliases: /\b(retention|retain)\b/i, dependents: ['sec-database', 'sec-capacity', 'sec-cost'] },
  { key: 'ordersPerYear', label: 'Orders per year', unit: 'orders', aliases: /\b(orders per year|annual orders)\b/i, dependents: ['sec-capacity', 'sec-database', 'sec-cost'] },
  { key: 'annualGrowth', label: 'Annual volume growth', unit: '%', aliases: /\b(growth)\b/i, dependents: ['sec-capacity'] },
  { key: 'peakOrdersPerMin', label: 'Peak orders per minute', unit: 'orders/min', aliases: /\b(orders per minute|peak orders)\b/i, dependents: ['sec-capacity', 'sec-scalability', 'sec-cost'] },
  { key: 'itemsPerOrder', label: 'Average lines per order', unit: 'lines', aliases: /\b(lines per order|items per order)\b/i, dependents: ['sec-capacity'] },
  { key: 'readWriteRatio', label: 'Read-to-write ratio', unit: ':1', aliases: /\b(read[- ]to[- ]write|read\/write)\b/i, dependents: ['sec-capacity', 'sec-database'] },
  { key: 'orderRecordBytes', label: 'Stored bytes per order (order, lines, payment, events)', unit: 'bytes', aliases: /\b(bytes per order|order size)\b/i, dependents: ['sec-capacity', 'sec-database'] },
  { key: 'eventsPerOrder', label: 'Domain events per order', unit: 'events', aliases: /\b(events per order)\b/i, dependents: ['sec-capacity', 'sec-dataflow'] },
  { key: 'requestsPerUserPerDay', label: 'API requests per active user per day', unit: 'requests', aliases: /\b(requests per user)\b/i, dependents: ['sec-capacity'] },
  { key: 'recordBytes', label: 'Average record size', unit: 'bytes', aliases: /\b(record size)\b/i, dependents: ['sec-capacity'] },
  { key: 'availabilityTarget', label: 'Availability target', unit: '%', aliases: /\b(availability|uptime|sla)\b/i, dependents: ['sec-reliability', 'sec-monitoring', 'sec-cost'] },
  { key: 'rpoMinutes', label: 'Recovery point objective', unit: 'min', aliases: /\b(rpo|recovery point)\b/i, dependents: ['sec-reliability'] },
  { key: 'rtoMinutes', label: 'Recovery time objective', unit: 'min', aliases: /\b(rto|recovery time)\b/i, dependents: ['sec-reliability'] },
  { key: 'teamSize', label: 'Engineering team size', unit: 'engineers', aliases: /\b(team size|engineers)\b/i, dependents: ['sec-alternatives', 'sec-recommended'] },
  { key: 'monthlyBudgetUsd', label: 'Monthly infrastructure budget', unit: 'USD', aliases: /\b(budget|spend)\b/i, dependents: ['sec-cost', 'sec-alternatives'] },
];

export function detectDomain(reqs: Requirement[]): Domain {
  const score = (tags: string[]) => reqs.filter((r) => !r.tags.includes('exclusion') && r.tags.some((t) => tags.includes(t))).length;
  const chat = score(['messaging', 'realtime', 'presence', 'group-chat']);
  const commerce = score(['orders', 'payments', 'inventory', 'fulfilment']);
  if (chat >= 5 && chat > commerce) return 'chat';
  if (commerce >= 5) return 'commerce';
  return 'generic';
}

interface Draft {
  key: string;
  value: number;
  scenarios?: { low: number; base: number; high: number };
  rationale: string;
  confidence: Assumption['confidence'];
  impact: string;
  provenance: Provenance;
}

export function buildAssumptions(reqs: Requirement[], domain: Domain, overrides: Overrides = {}): Assumption[] {
  const drafts: Draft[] = [];
  const push = (d: Draft) => drafts.push(d);
  const team = reqs.find((r) => /\b(\d+)\s+engineers\b/i.test(r.statement));
  const teamSize = team ? Number(team.statement.match(/\b(\d+)\s+engineers\b/i)![1]) : 6;
  push({ key: 'teamSize', value: teamSize, rationale: team ? `Stated in ${team.id}.` : 'Not stated; a typical product squad of 6 is assumed.', confidence: team ? 'high' : 'low', impact: 'Weights development complexity and operational effort when scoring architecture alternatives.', provenance: team ? 'prd' : 'assumption' });

  const budget = findMeasure(reqs, 'money', (u) => /month/.test(u));
  if (budget) push({ key: 'monthlyBudgetUsd', value: budget.measure.value, rationale: `Stated in ${budget.req.id}.`, confidence: 'high', impact: 'Hard ceiling for the cost model; increases the weight of infrastructure cost in decisions.', provenance: 'prd' });

  const avail = findMeasure(reqs, 'availability');
  push({ key: 'availabilityTarget', value: avail?.measure.value ?? 99.9, rationale: avail ? `Stated in ${avail.req.id}.` : 'Not stated; 99.9% is a common target for business-critical SaaS.', confidence: avail ? 'high' : 'medium', impact: 'Drives redundancy, zone/region topology, alerting error budgets and on-call requirements.', provenance: avail ? 'prd' : 'assumption' });
  const rpo = findMeasure(reqs, 'rpo');
  const rto = findMeasure(reqs, 'rto');
  push({ key: 'rpoMinutes', value: rpo ? round(rpo.measure.normalized! / 60000, 2) : 15, rationale: rpo ? `Stated in ${rpo.req.id}.` : 'Not stated; 15 minutes assumed.', confidence: rpo ? 'high' : 'low', impact: 'Determines backup/replication mode (PITR, geo-replication).', provenance: rpo ? 'prd' : 'assumption' });
  push({ key: 'rtoMinutes', value: rto ? round(rto.measure.normalized! / 60000, 2) : 240, rationale: rto ? `Stated in ${rto.req.id}.` : 'Not stated; 4 hours assumed.', confidence: rto ? 'high' : 'low', impact: 'Determines warm-standby vs. rebuild-from-IaC recovery strategy.', provenance: rto ? 'prd' : 'assumption' });

  const retention = findMeasure(reqs, 'retention', (_u, raw) => !/audit/i.test(raw));
  const histRet = reqs.find((r) => r.tags.includes('history') && r.measures.some((m) => m.metric === 'retention'));
  const retReq = histRet ? { req: histRet, measure: histRet.measures.find((m) => m.metric === 'retention')! } : retention;

  if (domain === 'chat') {
    const reg = findMeasure(reqs, 'users', (u) => /registered|members|users/.test(u));
    const dauStated = findMeasure(reqs, 'users', (u) => /daily|dau|active/.test(u));
    const registered = reg?.measure.value ?? 0;
    if (registered) push({ key: 'registeredUsers', value: registered, rationale: `Stated in ${reg!.req.id}.`, confidence: 'high', impact: 'Upper bound for active users and the basis for the event-day spike scenario.', provenance: 'prd' });
    if (dauStated) {
      push({ key: 'dau', value: dauStated.measure.value, rationale: `Stated in ${dauStated.req.id}.`, confidence: 'high', impact: 'Primary workload driver.', provenance: 'prd' });
    } else {
      const nationwide = reqs.some((r) => r.measures.some((m) => m.metric === 'region' && m.unit === 'US'));
      const base = registered ? Math.round(registered * 0.3) : nationwide ? 1_000_000 : 250_000;
      push({
        key: 'dau',
        value: base,
        scenarios: registered ? { low: Math.round(registered * 0.15), base, high: Math.round(registered * 0.45) } : { low: Math.round(base * 0.4), base, high: base * 3 },
        rationale: registered
          ? `The PRD gives ${fmtNum(registered)} registered members but no DAU. Community messaging products typically see 15–45% daily engagement of registered members; the 30% midpoint is chosen because Relay replaces an existing digest that members already use, and the engagement objective (+25%) implies an active base.`
          : 'No user volume is stated; the base scenario reflects the stated geography and audience.',
        confidence: registered ? 'medium' : 'low',
        impact: 'Primary workload driver: message rate, connection count, storage growth and cost.',
        provenance: 'assumption',
      });
    }
    if (hasTag(reqs, 'spike') && registered) {
      const spike = reqs.find((r) => r.tags.includes('spike'))!;
      push({ key: 'eventDayUsers', value: registered, rationale: `${spike.id} requires the full registered base to be active during national events; this is modelled as a separate spike scenario rather than the steady state.`, confidence: 'medium', impact: 'Sizes autoscaling ceilings, connection capacity and load-test targets.', provenance: 'inferred' });
    }
    push({ key: 'msgsPerUserPerDay', value: 40, scenarios: { low: 20, base: 40, high: 80 }, rationale: 'Community and group chat users send fewer messages than personal messengers (~60–100/day); 40 reflects group-coordination usage.', confidence: 'low', impact: 'Scales write throughput, storage and queue volume linearly.', provenance: 'assumption' });
    push({ key: 'peakFactor', value: 3, scenarios: { low: 2, base: 3, high: 5 }, rationale: 'Evening peaks for consumer messaging are typically 2–4× the daily average.', confidence: 'medium', impact: 'Sizes peak throughput and autoscaling limits.', provenance: 'assumption' });
    push({ key: 'concurrencyRatio', value: 10, scenarios: { low: 5, base: 10, high: 25 }, rationale: 'Share of daily actives holding an open connection at peak; event nights use 25%.', confidence: 'low', impact: 'Sizes the WebSocket/real-time connection tier — usually the largest cost line for chat.', provenance: 'assumption' });
    push({ key: 'avgMessageBytes', value: 1024, rationale: 'Text body (~200 B) plus IDs, timestamps, receipts and index overhead.', confidence: 'medium', impact: 'Storage growth and database sizing.', provenance: 'assumption' });
    if (hasTag(reqs, 'media')) {
      push({ key: 'mediaShare', value: 1.5, scenarios: { low: 0.5, base: 1.5, high: 5 }, rationale: 'Coordination chat is text-dominant; images/documents assumed on 1.5% of messages.', confidence: 'low', impact: 'Object storage and CDN egress cost.', provenance: 'assumption' });
      push({ key: 'avgAttachmentBytes', value: 400 * 1024, rationale: 'Compressed mobile photos average ~400–800 KB; the 25 MB limit is a ceiling, not the mean.', confidence: 'medium', impact: 'Object storage and egress.', provenance: 'assumption' });
    }
    push({ key: 'avgFanout', value: 6, scenarios: { low: 3, base: 6, high: 15 }, rationale: 'Mix of 1:1 messages (fan-out 1) and group messages (groups up to 500, median far smaller).', confidence: 'low', impact: 'Delivery rate on the real-time tier and push notification volume.', provenance: 'assumption' });
    if (hasTag(reqs, 'push')) push({ key: 'offlineShare', value: 35, rationale: 'Share of recipients without an open connection who need a push notification.', confidence: 'low', impact: 'Push notification throughput and async queue volume.', provenance: 'assumption' });
  } else if (domain === 'commerce') {
    const perYear = findMeasure(reqs, 'throughput', (u) => /year/.test(u));
    const perMin = findMeasure(reqs, 'throughput', (u) => /minute|min|second|sec/.test(u));
    const growth = reqs.find((r) => /grow/i.test(r.statement) && r.measures.some((m) => m.metric === 'percentage'));
    push({ key: 'ordersPerYear', value: perYear?.measure.value ?? 1_000_000, rationale: perYear ? `Stated in ${perYear.req.id}.` : 'Not stated; 1M orders/year assumed.', confidence: perYear ? 'high' : 'low', impact: 'Storage growth and steady-state throughput.', provenance: perYear ? 'prd' : 'assumption' });
    push({ key: 'annualGrowth', value: growth ? growth.measures.find((m) => m.metric === 'percentage')!.value : 20, rationale: growth ? `Stated in ${growth.id}.` : 'Not stated; 20% assumed.', confidence: growth ? 'high' : 'low', impact: 'Three-year capacity horizon.', provenance: growth ? 'prd' : 'assumption' });
    const ppm = perMin ? perMin.measure.normalized! * 60 : 300;
    push({ key: 'peakOrdersPerMin', value: round(ppm), rationale: perMin ? `Stated in ${perMin.req.id}.` : 'Not stated; assumed.', confidence: perMin ? 'high' : 'low', impact: 'Sizes checkout compute, database write capacity and inventory-reservation contention.', provenance: perMin ? 'prd' : 'assumption' });
    push({ key: 'itemsPerOrder', value: 2.6, rationale: 'Apparel baskets typically contain 2–3 lines.', confidence: 'medium', impact: 'Inventory reservation writes per order.', provenance: 'assumption' });
    push({ key: 'readWriteRatio', value: 8, scenarios: { low: 4, base: 8, high: 20 }, rationale: 'Order-status polling by storefront, agents and 3PL lookups.', confidence: 'low', impact: 'Read capacity and whether a cache or read replica is justified.', provenance: 'assumption' });
    push({ key: 'orderRecordBytes', value: 8 * 1024, rationale: 'Order header, ~3 lines, payment intents, shipments and outbox rows incl. indexes.', confidence: 'medium', impact: 'Database storage growth.', provenance: 'assumption' });
    push({ key: 'eventsPerOrder', value: 9, rationale: 'One event per lifecycle transition (placed→…→delivered) plus payment and reservation events.', confidence: 'medium', impact: 'Event bus and consumer throughput.', provenance: 'assumption' });
  } else {
    const users = findMeasure(reqs, 'users');
    push({ key: 'dau', value: users ? Math.round(users.measure.value * (/daily|dau/.test(users.measure.unit) ? 1 : 0.25)) : 50_000, scenarios: { low: 10_000, base: 50_000, high: 250_000 }, rationale: users ? `Derived from ${users.req.id} (${users.measure.raw}).` : 'No user volume stated; a mid-size B2B/B2C workload is assumed.', confidence: users ? 'medium' : 'low', impact: 'Primary workload driver.', provenance: users ? 'inferred' : 'assumption' });
    push({ key: 'requestsPerUserPerDay', value: 60, rationale: 'Typical interactive web application.', confidence: 'low', impact: 'API throughput.', provenance: 'assumption' });
    push({ key: 'peakFactor', value: 3, rationale: 'Business-hours peak.', confidence: 'medium', impact: 'Peak throughput.', provenance: 'assumption' });
    push({ key: 'recordBytes', value: 2048, rationale: 'Average business record incl. indexes.', confidence: 'low', impact: 'Storage growth.', provenance: 'assumption' });
    push({ key: 'readWriteRatio', value: 10, rationale: 'Read-heavy interactive workload.', confidence: 'low', impact: 'Read scaling.', provenance: 'assumption' });
  }
  const retDays = retReq ? round(retReq.measure.normalized!) : domain === 'commerce' ? 365 * 7 : 365;
  push({ key: 'retentionDays', value: retDays, rationale: retReq ? `Stated in ${retReq.req.id} (${retReq.measure.raw}).` : 'Not stated; assumed.', confidence: retReq ? 'high' : 'low', impact: 'Total stored volume, archival tiering and deletion jobs.', provenance: retReq ? 'prd' : 'assumption' });

  // Apply user overrides (conversational changes) — provenance becomes "user".
  const defs = new Map(ASSUMPTION_DEFS.map((d) => [d.key, d]));
  for (const [key, ov] of Object.entries(overrides)) {
    const existing = drafts.find((d) => d.key === key);
    const value = typeof ov.value === 'number' ? ov.value : Number(ov.value);
    if (Number.isNaN(value)) continue;
    if (existing) {
      existing.value = value;
      existing.provenance = 'user';
      existing.confidence = 'high';
      existing.rationale = `Set by the user in the design conversation${ov.note ? ` (“${ov.note}”)` : ''}. Previous basis: ${existing.rationale}`;
      existing.scenarios = undefined;
    } else if (defs.has(key)) {
      push({ key, value, rationale: `Set by the user in the design conversation${ov.note ? ` (“${ov.note}”)` : ''}.`, confidence: 'high', impact: 'User-supplied planning input.', provenance: 'user' });
    }
  }

  return drafts.map((d, i) => {
    const def = defs.get(d.key)!;
    return {
      id: `ASM-${pad(i + 1)}`,
      key: d.key,
      label: def.label,
      value: d.value,
      unit: def.unit,
      scenarios: d.scenarios,
      rationale: d.rationale,
      confidence: d.confidence,
      impact: d.impact,
      dependentSections: def.dependents,
      provenance: d.provenance,
    };
  });
}

export function av(assumptions: Assumption[], key: string, fallback = 0): number {
  const a = assumptions.find((x) => x.key === key);
  return a ? Number(a.value) : fallback;
}

export function asmId(assumptions: Assumption[], key: string): string | undefined {
  return assumptions.find((x) => x.key === key)?.id;
}

/** Deterministic capacity calculations with visible formulas. */
export function computeCapacity(domain: Domain, A: Assumption[]): CapacityModel {
  const f: CapacityFigure[] = [];
  const add = (key: string, label: string, value: number, unit: string, formula: string, inputs: string[]) => f.push({ key, label, value: round(value, value < 10 ? 2 : 0), unit, formula, inputs });
  const DAY = 86400;
  if (domain === 'chat') {
    const dau = av(A, 'dau');
    const msgs = av(A, 'msgsPerUserPerDay', 40);
    const pf = av(A, 'peakFactor', 3);
    const fan = av(A, 'avgFanout', 6);
    const conc = av(A, 'concurrencyRatio', 10) / 100;
    const evUsers = av(A, 'eventDayUsers', 0);
    const perDay = dau * msgs;
    add('messagesPerDay', 'Messages per day', perDay, 'msg/day', 'DAU × messages per user', ['dau', 'msgsPerUserPerDay']);
    add('avgWriteRate', 'Average message writes', perDay / DAY, 'msg/s', 'messages per day ÷ 86,400', ['dau', 'msgsPerUserPerDay']);
    const steadyPeak = (perDay / DAY) * pf;
    add('steadyPeakWrites', 'Steady-state peak writes', steadyPeak, 'msg/s', 'average × peak factor', ['peakFactor']);
    const eventPeak = evUsers ? ((evUsers * msgs) / DAY) * pf : 0;
    if (evUsers) add('eventPeakWrites', 'Event-night peak writes', eventPeak, 'msg/s', 'event-day users × messages per user ÷ 86,400 × peak factor', ['eventDayUsers', 'msgsPerUserPerDay', 'peakFactor']);
    const designPeak = Math.max(steadyPeak, eventPeak);
    add('designPeakWrites', 'Design peak writes (max of scenarios)', designPeak, 'msg/s', 'max(steady peak, event peak)', ['dau', 'eventDayUsers']);
    add('peakDeliveries', 'Peak deliveries (fan-out)', designPeak * fan, 'deliveries/s', 'design peak writes × average fan-out', ['avgFanout']);
    const concurrent = Math.max(dau * conc, evUsers * 0.25);
    add('peakConnections', 'Peak concurrent connections', concurrent, 'connections', evUsers ? 'max(DAU × concurrency share, event-day users × 25%)' : 'DAU × concurrency share', ['dau', 'concurrencyRatio', 'eventDayUsers']);
    const off = av(A, 'offlineShare', 0) / 100;
    if (off) add('peakPush', 'Peak push notifications', designPeak * fan * off, 'push/s', 'peak deliveries × offline share', ['offlineShare']);
    const asyncRate = designPeak * ((off ? 1 : 0) + 1 + 0.01);
    add('peakAsyncEvents', 'Peak async jobs (push fan-out job, index job, moderation)', asyncRate, 'events/s', 'design peak writes × (1 push job + 1 index job + 1% moderation); per-recipient fan-out happens inside the dispatcher', ['offlineShare']);
    const bytes = av(A, 'avgMessageBytes', 1024);
    const ret = av(A, 'retentionDays', 365);
    add('storagePerDay', 'Message storage per day', perDay * bytes, 'bytes', 'messages per day × average message size', ['avgMessageBytes']);
    add('retainedMessageStorage', 'Retained message storage', perDay * bytes * ret, 'bytes', 'daily storage × retention days', ['retentionDays']);
    const ms = av(A, 'mediaShare', 0) / 100;
    if (ms) {
      const media = perDay * ms * av(A, 'avgAttachmentBytes', 400 * 1024);
      add('mediaPerDay', 'Attachment storage per day', media, 'bytes', 'messages × attachment share × average attachment size', ['mediaShare', 'avgAttachmentBytes']);
      add('retainedMediaStorage', 'Retained attachment storage', media * ret, 'bytes', 'daily attachments × retention days', ['retentionDays']);
    }
    add('peakReads', 'Peak history reads', designPeak * 2.5, 'req/s', 'design peak × 2.5 (scroll-back, reconnect sync)', ['peakFactor']);
  } else if (domain === 'commerce') {
    const opy = av(A, 'ordersPerYear');
    const g = av(A, 'annualGrowth', 20) / 100;
    const ppm = av(A, 'peakOrdersPerMin', 300);
    const lines = av(A, 'itemsPerOrder', 2.6);
    const rw = av(A, 'readWriteRatio', 8);
    const epo = av(A, 'eventsPerOrder', 9);
    const bytes = av(A, 'orderRecordBytes', 8192);
    add('avgOrdersPerSec', 'Average order rate', opy / (365 * DAY), 'orders/s', 'orders per year ÷ seconds per year', ['ordersPerYear']);
    const peakOps = ppm / 60;
    add('peakOrdersPerSec', 'Peak order rate (flash sale)', peakOps, 'orders/s', 'peak orders per minute ÷ 60', ['peakOrdersPerMin']);
    add('peakCheckoutRps', 'Peak checkout API requests', peakOps * 4, 'req/s', 'peak orders × 4 calls (reserve, intent, confirm, status)', ['peakOrdersPerMin']);
    add('peakReservationWrites', 'Peak inventory reservation writes', peakOps * lines * 2, 'writes/s', 'peak orders × lines × 2 (reserve + release/commit)', ['itemsPerOrder']);
    add('peakReadRps', 'Peak order reads', peakOps * 4 * rw, 'req/s', 'checkout requests × read/write ratio', ['readWriteRatio']);
    add('peakEventsPerSec', 'Peak domain events', peakOps * epo, 'events/s', 'peak orders × events per order', ['eventsPerOrder']);
    const y3 = opy * (1 + (1 + g) + (1 + g) ** 2);
    add('ordersThreeYears', 'Orders over 3-year horizon', y3, 'orders', 'Σ yearly orders with compound growth', ['ordersPerYear', 'annualGrowth']);
    add('storageThreeYears', 'Operational storage (3 years)', y3 * bytes, 'bytes', '3-year orders × bytes per order', ['orderRecordBytes']);
    add('auditStorage', 'Audit archive (retention horizon)', opy * epo * 1024 * (av(A, 'retentionDays', 2555) / 365), 'bytes', 'orders × events × 1 KB × retention years', ['retentionDays', 'eventsPerOrder']);
  } else {
    const dau = av(A, 'dau');
    const rpd = av(A, 'requestsPerUserPerDay', 60);
    const pf = av(A, 'peakFactor', 3);
    add('avgRps', 'Average API requests', (dau * rpd) / DAY, 'req/s', 'DAU × requests per user ÷ 86,400', ['dau', 'requestsPerUserPerDay']);
    add('peakRps', 'Peak API requests', ((dau * rpd) / DAY) * pf, 'req/s', 'average × peak factor', ['peakFactor']);
    const rw = av(A, 'readWriteRatio', 10);
    add('peakWrites', 'Peak writes', (((dau * rpd) / DAY) * pf) / (rw + 1), 'writes/s', 'peak ÷ (read/write ratio + 1)', ['readWriteRatio']);
    add('storagePerYear', 'Storage per year', ((dau * rpd) / (rw + 1)) * av(A, 'recordBytes', 2048) * 365, 'bytes', 'daily writes × record size × 365', ['recordBytes']);
  }
  return { figures: f, scenario: 'base' };
}

export function cap(model: CapacityModel, key: string): number {
  return model.figures.find((x) => x.key === key)?.value ?? 0;
}

/** Resolve a free-text assumption name ("daily active users") to its key. */
export function resolveAssumptionKey(text: string): string | null {
  for (const d of ASSUMPTION_DEFS) if (d.aliases.test(text)) return d.key;
  return null;
}
