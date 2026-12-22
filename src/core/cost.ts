import type { CapacityModel, CostLine, Domain, RegionMode, StackSlot } from './types';
import { cap } from './assumptions';
import { techName } from './catalog';

/**
 * Indicative monthly cost model. Unit prices are explicit planning assumptions
 * (order-of-magnitude, based on public list-price ranges) — they are shown to the user
 * and must be validated with the provider's pricing calculator before commitment.
 */
export const UNIT_PRICES = {
  vcpuMonth: { low: 28, high: 45, label: 'Container vCPU-month incl. memory' },
  managedWsPer1kConnections: { low: 45, high: 60, label: 'Managed WebSocket unit (1,000 concurrent connections)' },
  selfHostedWsConnectionsPerVcpu: 8000,
  dbWritePerSecMonth: { low: 0.9, high: 1.6, label: 'Relational DB capacity per sustained write/s' },
  distributedDbWritePerSecMonth: { low: 1.8, high: 3.2, label: 'Partitioned/distributed DB throughput per write/s' },
  storageGbMonth: { low: 0.1, high: 0.25, label: 'Database storage GB-month' },
  objectGbMonth: { low: 0.018, high: 0.025, label: 'Object storage GB-month (hot/cool mix)' },
  cacheGbMonth: { low: 12, high: 20, label: 'Managed cache GB-month' },
  queueMillionOps: { low: 0.04, high: 0.5, label: 'Queue/event operations per million' },
  observabilityHostMonth: { low: 18, high: 35, label: 'Observability per host/container-equivalent month' },
};

const GB = 1024 ** 3;
const MONTH_S = 2_592_000;

export function estimateCost(domain: Domain, stack: Record<StackSlot, string | null>, capacity: CapacityModel, regionMode: RegionMode): { lines: CostLine[]; total: { low: number; high: number } } {
  const lines: CostLine[] = [];
  const add = (item: string, slot: StackSlot, low: number, high: number, basis: string) => {
    lines.push({ item, tech: techName(stack[slot]), monthlyUsd: { low: Math.round(low), high: Math.round(high) }, basis });
  };
  const regionMult = regionMode === 'single' ? 1 : regionMode === 'active-passive' ? 1.45 : 1.95;

  // Monthly cost uses steady-state peaks; rare event spikes are absorbed by autoscaling (noted per line).
  const peakWrites = domain === 'chat' ? cap(capacity, 'steadyPeakWrites') : domain === 'commerce' ? cap(capacity, 'peakReservationWrites') + cap(capacity, 'peakCheckoutRps') : cap(capacity, 'peakWrites');
  const peakRps = domain === 'chat' ? cap(capacity, 'steadyPeakWrites') * 3.5 : domain === 'commerce' ? cap(capacity, 'peakCheckoutRps') + cap(capacity, 'peakReadRps') : cap(capacity, 'peakRps');

  // Compute: ~400 req/s per vCPU for typical JSON APIs at the stated latency targets; min 6 vCPU for HA.
  const vcpu = Math.max(8, Math.ceil(peakRps / 400) * 1.3);
  add('Application compute (API + workers)', 'compute', vcpu * UNIT_PRICES.vcpuMonth.low * 0.6, vcpu * UNIT_PRICES.vcpuMonth.high, `${Math.ceil(vcpu)} vCPU at peak (≈400 req/s per vCPU), average utilisation ~60%`);

  if (stack.realtime) {
    const conns = domain === 'chat' ? cap(capacity, 'peakConnections') * (cap(capacity, 'eventPeakWrites') ? cap(capacity, 'steadyPeakWrites') / Math.max(1, cap(capacity, 'designPeakWrites')) : 1) : cap(capacity, 'peakConnections');
    if (stack.realtime === 'ws-gateway') {
      const v = Math.max(4, Math.ceil(conns / UNIT_PRICES.selfHostedWsConnectionsPerVcpu));
      add('Real-time gateway', 'realtime', v * UNIT_PRICES.vcpuMonth.low * 0.7, v * UNIT_PRICES.vcpuMonth.high, `${v} vCPU for ${Math.round(conns).toLocaleString('en-US')} peak connections (≈${UNIT_PRICES.selfHostedWsConnectionsPerVcpu.toLocaleString('en-US')}/vCPU)`);
    } else {
      const units = Math.ceil(conns / 1000);
      add('Managed real-time connections', 'realtime', units * UNIT_PRICES.managedWsPer1kConnections.low, units * UNIT_PRICES.managedWsPer1kConnections.high, `${units.toLocaleString('en-US')} units × 1,000 connections, provisioned for peak`);
    }
  }

  if (stack.primaryDb) {
    const distributed = /cosmos-db|dynamodb|cockroach|spanner|cosmos-postgres/.test(stack.primaryDb);
    const p = distributed ? UNIT_PRICES.distributedDbWritePerSecMonth : UNIT_PRICES.dbWritePerSecMonth;
    const storageBytes = domain === 'chat' ? cap(capacity, 'retainedMessageStorage') : domain === 'commerce' ? cap(capacity, 'storageThreeYears') : cap(capacity, 'storagePerYear');
    // Storage grows linearly; month-12 footprint is used as a planning point.
    const yearOneGb = (storageBytes / GB) * (domain === 'chat' ? Math.min(1, 365 / Math.max(365, 730)) : 1 / 3);
    const base = Math.max(400, peakWrites * 0.6) * (p.low + p.high) / 2;
    add('Primary database (compute/throughput)', 'primaryDb', Math.max(350, peakWrites * 0.5 * p.low), Math.max(900, peakWrites * 0.8 * p.high), `${Math.round(peakWrites).toLocaleString('en-US')} peak writes/s, HA replicas; planning midpoint ${Math.round(base).toLocaleString('en-US')}`);
    add('Primary database storage (month 12)', 'primaryDb', yearOneGb * UNIT_PRICES.storageGbMonth.low, yearOneGb * UNIT_PRICES.storageGbMonth.high, `${Math.round(yearOneGb).toLocaleString('en-US')} GB at month 12, growing linearly`);
  }
  if (stack.cache) add('Cache', 'cache', 26 * UNIT_PRICES.cacheGbMonth.low, 52 * UNIT_PRICES.cacheGbMonth.high, 'Presence, rate-limit counters and pub/sub backplane (26–52 GB, replicated)');
  if (stack.messaging) {
    const avgEv = domain === 'chat' ? cap(capacity, 'avgWriteRate') * 2 : domain === 'commerce' ? cap(capacity, 'avgOrdersPerSec') * 9 : peakWrites / 3;
    const mOps = (avgEv * MONTH_S) / 1e6 * 3; // average rate × 3 ops (send, receive, delete)
    const floor = /event-hubs|kafka|msk|kinesis/.test(stack.messaging) ? 700 : /service-bus/.test(stack.messaging) ? 680 : 20;
    add('Messaging', 'messaging', floor + mOps * UNIT_PRICES.queueMillionOps.low, floor * 1.6 + mOps * UNIT_PRICES.queueMillionOps.high, `${Math.round(mOps).toLocaleString('en-US')}M operations/month; tier floor $${floor}`);
  }
  if (stack.search) {
    if (stack.search !== 'db-native-search') add('Search cluster', 'search', 900, 3200, 'Index replicas sized for hot (90-day) partitions with older data in cold tier');
  }
  if (stack.objectStore) {
    const media = cap(capacity, 'retainedMediaStorage') || cap(capacity, 'auditStorage');
    const gb = media / GB / (domain === 'chat' ? 2 : 1);
    add('Object storage', 'objectStore', 20 + gb * UNIT_PRICES.objectGbMonth.low, 40 + gb * UNIT_PRICES.objectGbMonth.high, `${Math.round(gb).toLocaleString('en-US')} GB at month 12`);
  }
  add('Networking (NAT, private endpoints, load balancers)', 'compute', 300, 900, 'Per region: NAT/egress gateways, private endpoints for data services, internal load balancers');
  if (stack.cdn) add('Edge, CDN & WAF', 'cdn', 350, domain === 'chat' ? 2400 : 900, 'Base fee + WAF policy + egress for media/API');
  if (stack.observability) {
    const hosts = Math.max(10, Math.ceil(vcpu / 2) + 6);
    add('Observability', 'observability', hosts * UNIT_PRICES.observabilityHostMonth.low, hosts * UNIT_PRICES.observabilityHostMonth.high + 600, `${hosts} host-equivalents + log ingest with 15-day hot retention`);
  }

  // DR / additional region multiplier applies to runtime infrastructure lines only.
  if (regionMult > 1) {
    const runtime = lines.filter((l) => !/Observability|Edge/.test(l.item));
    const low = runtime.reduce((a, l) => a + l.monthlyUsd.low, 0) * (regionMult - 1);
    const high = runtime.reduce((a, l) => a + l.monthlyUsd.high, 0) * (regionMult - 1);
    lines.push({ item: regionMode === 'active-passive' ? 'Secondary region (warm standby)' : 'Additional active region', tech: 'Replicated stack', monthlyUsd: { low: Math.round(low), high: Math.round(high) }, basis: `${Math.round((regionMult - 1) * 100)}% of runtime infrastructure` });
  }
  const total = lines.reduce((a, l) => ({ low: a.low + l.monthlyUsd.low, high: a.high + l.monthlyUsd.high }), { low: 0, high: 0 });
  return { lines, total };
}

/** Rough per-slot standalone monthly cost used to score alternatives against a budget. */
export function realtimeCostEstimate(techId: string, connections: number): number {
  if (techId === 'ws-gateway') return Math.max(4, Math.ceil(connections / UNIT_PRICES.selfHostedWsConnectionsPerVcpu)) * 40;
  return Math.ceil(connections / 1000) * 52;
}
