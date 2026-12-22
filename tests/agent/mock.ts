import type { ChatRequest, ChatResponse, LlmProvider, ToolCall } from '../../src/agent/llm';
import type { AnalysisOut, ArchitectureOut, ChangeOutlineOut } from '../../src/agent/schemas';
import { SECTION_BY_ID } from '../../src/agent/sections';

/**
 * Scripted LLM for mocked tests. It simulates the model's side of the protocol (structured outputs and tool calls)
 * with fixed, schema-valid fixtures, so the harness, validation, versioning and propagation logic can be tested
 * deterministically without network access. These are MOCKED results, never reported as live AI behaviour.
 */

export type Handler = (req: ChatRequest, n: number) => Partial<ChatResponse> | string | null;

export class ScriptedLlm implements LlmProvider {
  readonly provider: string = 'Scripted (mock)';
  readonly model: string = 'mock-model';
  readonly configured = true;
  calls: ChatRequest[] = [];
  private overrides: Handler[] = [];

  constructor(private readonly base: Handler = defaultHandler) {}

  /** Push a one-shot override; return null from it to fall through to the base handler. */
  once(h: Handler) {
    this.overrides.push(h);
  }

  async verify() {
    return { ok: true, latencyMs: 1, message: 'mock' };
  }

  async chat(req: ChatRequest): Promise<ChatResponse> {
    if (req.signal?.aborted) throw Object.assign(new Error('cancelled'), { code: 'cancelled' });
    this.calls.push(req);
    const n = this.calls.length;
    let out: Partial<ChatResponse> | string | null = null;
    // One-shot overrides stay queued until they match (return non-null or throw).
    for (let i = 0; i < this.overrides.length && out === null; i++) {
      const h = this.overrides[i];
      try {
        out = h(req, n);
      } catch (e) {
        this.overrides.splice(i, 1);
        throw e;
      }
      if (out !== null) this.overrides.splice(i, 1);
    }
    if (out === null) out = this.base(req, n);
    if (out === null) throw new Error(`ScriptedLlm: no fixture for ${req.purpose} (${req.jsonSchema?.name ?? 'tools'})`);
    const r = typeof out === 'string' ? { content: out } : out;
    return { content: r.content ?? '', toolCalls: r.toolCalls ?? [], finishReason: r.finishReason ?? (r.toolCalls?.length ? 'tool_calls' : 'stop'), usage: { promptTokens: 100, completionTokens: 50, totalTokens: 150 }, latencyMs: 5, model: this.model, cached: false };
  }
}

export const tool = (name: string, args: unknown, id = `call_${name}_${Math.random().toString(36).slice(2, 7)}`): ToolCall => ({ id, name, arguments: JSON.stringify(args) });

const lastUser = (req: ChatRequest) => [...req.messages].reverse().find((m) => m.role === 'user')?.content ?? '';
const allText = (req: ChatRequest) => req.messages.map((m) => m.content).join('\n');

// ───────────────────────── Fixtures: Orderly (AWS) ─────────────────────────

export function orderlyAnalysis(): AnalysisOut {
  const r = (kind: AnalysisOut['requirements'][number]['kind'], statement: string, p: string[], priority: 'must' | 'should' = 'must') => ({ kind, statement, priority, paragraphIds: p, tags: [] });
  return {
    productName: 'Orderly',
    productType: 'E-commerce order management system',
    summary: 'Order management for web, mobile and store channels with inventory reservation, Stripe payments and 3PL fulfilment.',
    businessContext: 'Northwind Outfitters needs to eliminate overselling and reduce reconciliation effort.',
    objectives: [{ text: 'Eliminate inventory overselling', paragraphIds: ['S2.P1'] }, { text: 'Reduce manual reconciliation by 80%', paragraphIds: ['S2.P2'] }],
    personas: [{ name: 'Customer service agent', needs: 'Search orders', paragraphIds: ['S3.P8'] }],
    inScope: ['Orders', 'Payments', 'Inventory reservation', 'Fulfilment', 'Returns'],
    nonGoals: [{ text: 'Product catalog management', paragraphIds: ['S10.P1'] }],
    requirements: [
      r('functional', 'Place orders from web, mobile and in-store channels', ['S3.P1']),
      r('functional', 'Reserve inventory at checkout and release unpaid reservations', ['S3.P2']),
      r('functional', 'Authorize and capture card payments through Stripe', ['S3.P3']),
      r('functional', 'Idempotent checkout requests', ['S3.P4']),
      r('functional', 'Manage the order lifecycle', ['S3.P5']),
      r('functional', 'Send fulfilment requests to the 3PL provider', ['S3.P6']),
      r('functional', 'Agents search orders by number, email and phone', ['S3.P8']),
      r('business-rule', 'Inventory must never be oversold', ['S4.P2']),
      r('nfr', 'Checkout API p95 latency under 400 ms', ['S5.P1']),
      r('nfr', 'Handle 1,200 orders per minute at peak', ['S5.P2']),
      r('nfr', '99.9% monthly availability', ['S5.P4']),
      r('nfr', 'Order and payment records strongly consistent', ['S5.P5']),
      r('security', 'Minimize PCI DSS scope with Stripe-hosted elements', ['S6.P1']),
      r('compliance', 'GDPR handling for EU customer data', ['S6.P2']),
      r('operational', 'Critical incidents page on-call through PagerDuty', ['S7.P3']),
    ],
    issues: [{ kind: 'missing-information', text: 'Average order size is not stated.', paragraphIds: ['S5.P3'] }],
    statedConstraints: [
      { category: 'cloud', value: 'AWS', paragraphIds: ['S8.P1'] },
      { category: 'language', value: 'Kotlin', paragraphIds: ['S8.P2'] },
      { category: 'iac', value: 'Terraform', paragraphIds: ['S8.P3'] },
      { category: 'observability', value: 'Grafana Cloud', paragraphIds: ['S7.P2'] },
    ],
    assumptions: [
      { key: 'orders_per_year', label: 'Orders per year', value: 4_000_000, unit: 'orders/year', low: 4_000_000, high: 5_200_000, basis: 'prd', paragraphIds: ['S5.P3'], rationale: 'Stated in the PRD.', confidence: 'high' },
      { key: 'peak_orders_per_minute', label: 'Peak orders per minute', value: 1200, unit: 'orders/min', low: 1200, high: 1500, basis: 'prd', paragraphIds: ['S5.P2'], rationale: 'Stated in the PRD.', confidence: 'high' },
      { key: 'avg_order_kb', label: 'Average stored order size', value: 6, unit: 'KB', low: 3, high: 12, basis: 'assumption', paragraphIds: [], rationale: 'Typical order with 3–5 lines, addresses and payment references.', confidence: 'medium' },
      { key: 'daily_active_users', label: 'Daily active users', value: 120_000, unit: 'users/day', low: 60_000, high: 250_000, basis: 'assumption', paragraphIds: [], rationale: 'Estimated from order volume and conversion.', confidence: 'low' },
    ],
    capacityModel: [
      { key: 'orders_per_day', label: 'Average orders per day', formula: 'orders_per_year / 365', unit: 'orders/day', explanation: 'Annual volume spread evenly.' },
      { key: 'peak_orders_per_second', label: 'Peak orders per second', formula: 'peak_orders_per_minute / 60', unit: 'orders/s', explanation: 'Flash-sale peak.' },
      { key: 'storage_per_year', label: 'Order storage per year', formula: 'orders_per_year * avg_order_kb * 1024', unit: 'bytes', explanation: 'Raw order records, excluding indexes.' },
      { key: 'requests_per_second_avg', label: 'Average API requests per second', formula: 'daily_active_users * 20 / 86400', unit: 'requests/s', explanation: 'Twenty API calls per active user per day.' },
    ],
  };
}

const C = (id: string, name: string, kind: ArchitectureOut['components'][number]['kind'], technology: string, hosting: string, dependsOn: string[] = [], language: string | null = null, requirementIds: string[] = []) => ({
  id, name, kind, technology, hosting, language, responsibilities: [`${name} responsibilities`], interfaces: [`${name} API`], inputs: ['requests'], outputs: ['responses'], dataOwned: kind === 'datastore' ? ['orders', 'payments'] : [], dependsOn, scaling: 'Horizontal autoscaling on CPU and queue depth', failureBehavior: 'Retries with backoff; fails closed', operations: 'Dashboards and alerts in Grafana Cloud', requirementIds,
});

export function orderlyAwsArchitecture(): ArchitectureOut {
  return {
    systemName: 'Orderly',
    style: 'Modular services with an event backbone',
    styleRationale: 'Three bounded contexts with different scaling profiles; a 12-person team can own them.',
    platform: { provider: 'Amazon Web Services', cloudKey: 'aws', regions: ['us-east-1'], regionStrategy: 'Single region, multi-AZ' },
    components: [
      C('storefront', 'Storefront and apps', 'client', 'Web, mobile and POS clients', 'Customer devices', ['edge']),
      C('edge', 'Edge and WAF', 'edge', 'Amazon CloudFront with AWS WAF', 'AWS', ['api']),
      C('api', 'API gateway', 'gateway', 'Amazon API Gateway', 'AWS', ['order-svc', 'payment-svc']),
      C('order-svc', 'Order service', 'service', 'Spring Boot', 'Amazon ECS on Fargate', ['order-db', 'events', 'cache'], 'Kotlin', ['FR-001', 'FR-004', 'FR-005']),
      C('payment-svc', 'Payment service', 'service', 'Spring Boot', 'Amazon ECS on Fargate', ['order-db', 'stripe', 'events'], 'Kotlin', ['FR-003', 'SEC-001']),
      C('inventory-svc', 'Inventory reservation service', 'service', 'Spring Boot', 'Amazon ECS on Fargate', ['order-db', 'cache'], 'Kotlin', ['FR-002', 'BR-001']),
      C('fulfilment-worker', 'Fulfilment worker', 'worker', 'Spring Boot consumer', 'Amazon ECS on Fargate', ['events', 'threepl'], 'Kotlin', ['FR-006']),
      C('order-db', 'Order database', 'datastore', 'Amazon RDS for PostgreSQL (Multi-AZ)', 'AWS', [], null, ['NFR-004']),
      C('events', 'Event bus', 'queue', 'Amazon SQS with SNS fan-out', 'AWS'),
      C('cache', 'Reservation cache', 'cache', 'Amazon ElastiCache for Redis', 'AWS'),
      C('search', 'Order search', 'search', 'Amazon OpenSearch Service', 'AWS', [], null, ['FR-007']),
      C('stripe', 'Stripe', 'external', 'Stripe Payments API', 'Stripe'),
      C('threepl', 'ShipFast 3PL', 'external', 'ShipFast REST API', 'ShipFast'),
      C('observability', 'Observability', 'observability', 'Grafana Cloud with OpenTelemetry', 'Grafana Cloud'),
    ],
    relationships: [
      { from: 'storefront', to: 'edge', label: 'HTTPS', mode: 'sync' },
      { from: 'edge', to: 'api', label: 'HTTPS', mode: 'sync' },
      { from: 'api', to: 'order-svc', label: 'REST', mode: 'sync' },
      { from: 'order-svc', to: 'inventory-svc', label: 'reserve stock', mode: 'sync' },
      { from: 'order-svc', to: 'payment-svc', label: 'authorize', mode: 'sync' },
      { from: 'payment-svc', to: 'stripe', label: 'charges', mode: 'sync' },
      { from: 'order-svc', to: 'events', label: 'order events', mode: 'async' },
      { from: 'events', to: 'fulfilment-worker', label: 'paid orders', mode: 'async' },
      { from: 'fulfilment-worker', to: 'threepl', label: 'fulfilment request', mode: 'sync' },
      { from: 'order-svc', to: 'order-db', label: 'SQL', mode: 'sync' },
    ],
    entities: [
      { name: 'Order', storeId: 'order-db', fields: [{ name: 'order_id', type: 'uuid', key: 'pk' }, { name: 'status', type: 'text', key: 'none' }], relations: [{ to: 'OrderLine', cardinality: 'one-to-many' }], partitionKey: null, indexes: ['status, created_at'] },
      { name: 'OrderLine', storeId: 'order-db', fields: [{ name: 'line_id', type: 'uuid', key: 'pk' }, { name: 'order_id', type: 'uuid', key: 'fk' }], relations: [], partitionKey: null, indexes: [] },
    ],
    workflows: [
      { id: 'checkout', name: 'Checkout', description: 'Reserve, authorize, place order', requirementIds: ['FR-001', 'FR-002', 'FR-003'], steps: [{ from: 'api', to: 'order-svc', action: 'POST /orders' }, { from: 'order-svc', to: 'inventory-svc', action: 'reserve' }, { from: 'order-svc', to: 'payment-svc', action: 'authorize' }, { from: 'payment-svc', to: 'stripe', action: 'create payment intent' }] },
    ],
    deployment: { environments: ['dev', 'staging', 'prod'], notes: ['Terraform-managed AWS accounts per environment.'] },
  };
}

const AZ: Record<string, [string, string]> = {
  edge: ['Azure Front Door with WAF policy', 'Azure'],
  api: ['Azure API Management', 'Azure'],
  'order-svc': ['Spring Boot', 'Azure Container Apps'],
  'payment-svc': ['Spring Boot', 'Azure Container Apps'],
  'inventory-svc': ['Spring Boot', 'Azure Container Apps'],
  'fulfilment-worker': ['Spring Boot consumer', 'Azure Container Apps'],
  'order-db': ['Azure Database for PostgreSQL Flexible Server (zone-redundant HA)', 'Azure'],
  events: ['Azure Service Bus (topics and subscriptions)', 'Azure'],
  cache: ['Azure Cache for Redis', 'Azure'],
  search: ['Azure AI Search', 'Azure'],
};

/** Architect's change outline for "move everything to Azure". `leaveBehind` simulates a model that forgets one component. */
export function azureOutline(base: ArchitectureOut, leaveBehind?: string): ChangeOutlineOut {
  return {
    understood: 'Migrate the entire design from AWS to Microsoft Azure because the organization standardizes on Azure.',
    feasible: true,
    conflict: null,
    platform: { provider: 'Microsoft Azure', cloudKey: 'azure', regions: ['East US 2'], regionStrategy: 'Single region, zone-redundant' },
    style: null,
    removeComponentIds: [],
    componentChanges: base.components.filter((c) => AZ[c.id] && c.id !== leaveBehind).map((c) => ({ id: c.id, technology: AZ[c.id][0], hosting: AZ[c.id][1], language: c.language, details: null, reason: 'Azure equivalent with the same capability.' })),
    newComponents: [],
    deployment: { environments: ['dev', 'staging', 'prod'], notes: ['Terraform-managed Azure subscriptions per environment.'] },
    modelChange: null,
    decisionChanges: [
      { id: 'ADR-001', title: 'Cloud platform', newChoice: 'Microsoft Azure', reason: 'Organizational standard.' },
      { id: 'ADR-002', title: 'Compute platform', newChoice: 'Azure Container Apps', reason: 'Managed containers without cluster operations.' },
      { id: 'ADR-003', title: 'Order database', newChoice: 'Azure Database for PostgreSQL Flexible Server', reason: 'Keeps PostgreSQL semantics and strong consistency.' },
    ],
    retireDecisionIds: [],
    retiredTerms: ['Amazon CloudFront', 'AWS WAF', 'Amazon API Gateway', 'Amazon ECS', 'Fargate', 'Amazon RDS', 'SQS', 'SNS', 'ElastiCache', 'OpenSearch Service'],
    affectedSectionIds: ['executive-summary', 'high-level-architecture', 'cloud-infrastructure', 'messaging'],
  };
}

/** Simulated detail step: returns patches for listed components (Azure equivalents where known). */
function patchesFor(req: ChatRequest) {
  const text = lastUser(req);
  const block = text.split('COMPONENTS TO UPDATE (JSON):')[1] ?? '';
  const comps = block.split('\n').filter((l) => l.trim().startsWith('{')).map((l) => JSON.parse(l));
  return {
    components: comps.map((c: { id: string }) => {
      const extra = new RegExp(`${c.id}: ([^\\n]+)`).exec(text.split('PROBLEMS TO FIX:')[1] ?? '')?.[1] ?? '';
      return { ...NULLS, id: c.id, technology: AZ[c.id] && /Platform: Microsoft Azure|PLATFORM: Microsoft Azure/.test(text) ? AZ[c.id][0] : null, hosting: AZ[c.id] && /PLATFORM: Microsoft Azure/.test(text) ? AZ[c.id][1] : null, scaling: /autoscal/i.test(extra) ? 'KEDA-style autoscaling on queue depth' : null };
    }),
  };
}

const NULLS = { name: null, kind: null, technology: null, hosting: null, language: null, responsibilities: null, interfaces: null, inputs: null, outputs: null, dataOwned: null, dependsOn: null, scaling: null, failureBehavior: null, operations: null, requirementIds: null };

function decisionsFor(cloud: 'aws' | 'azure') {
  const az = cloud === 'azure';
  const d = (id: string | null, category: string, title: string, chosen: string, alt: string, comps: string[]) => ({ id, category, title, problem: `Choose ${title.toLowerCase()}.`, requirementIds: ['NFR-003'], componentIds: comps, chosen, alternatives: [{ option: alt, assessment: 'Viable but weaker fit for the constraints.' }], rationale: `${chosen} meets the requirements with the least operational effort.`, tradeoffs: ['Some vendor coupling'], risks: ['Team ramp-up'], revisitWhen: ['Order volume grows 10×'] });
  return {
    decisions: [
      d('ADR-001', 'cloud', 'Cloud platform', az ? 'Microsoft Azure' : 'Amazon Web Services', az ? 'AWS' : 'Microsoft Azure', []),
      d('ADR-002', 'compute', 'Compute platform', az ? 'Azure Container Apps' : 'Amazon ECS on Fargate', 'Kubernetes', ['order-svc', 'payment-svc']),
      d('ADR-003', 'database', 'Order database', az ? 'Azure Database for PostgreSQL Flexible Server' : 'Amazon RDS for PostgreSQL', 'Document database', ['order-db']),
      d('ADR-004', 'messaging', 'Event backbone', az ? 'Azure Service Bus' : 'Amazon SQS with SNS', 'Kafka', ['events']),
    ],
  };
}

function sectionsFor(req: ChatRequest) {
  const text = lastUser(req);
  const ids = [...text.matchAll(/- id "([a-z-]+)"/g)].map((m) => m[1]);
  const azure = /Platform: Microsoft Azure/.test(text);
  const tech = azure ? 'Azure Container Apps, Azure Database for PostgreSQL and Azure Service Bus' : 'Amazon ECS on Fargate, Amazon RDS for PostgreSQL and Amazon SQS';
  return {
    sections: ids.map((id) => ({
      id,
      applicable: true,
      notApplicableReason: null,
      blocks: [
        { type: 'p' as const, text: `${SECTION_BY_ID.get(id)?.title}: Orderly runs on ${tech}, sized for the assumption-derived peak of 20 orders/s.`, items: null, columns: null, rows: null, tone: null },
        { type: 'list' as const, text: null, items: ['Meets NFR-001 latency target', 'Strong consistency for orders'], columns: null, rows: null, tone: null },
      ],
    })),
  };
}

/** Default model behaviour for the Orderly scenario. */
export const defaultHandler: Handler = (req) => {
  const name = req.jsonSchema?.name;
  const text = lastUser(req);
  if (name === 'prd_analysis') return JSON.stringify(orderlyAnalysis());
  if (name === 'architecture_components') {
    const { relationships, entities, workflows, ...core } = orderlyAwsArchitecture();
    return JSON.stringify(core);
  }
  if (name === 'architecture_model') {
    const { relationships, entities, workflows } = orderlyAwsArchitecture();
    return JSON.stringify({ relationships, entities, workflows });
  }
  if (name === 'decisions') {
    if (text.includes('ADRS TO WRITE')) {
      const ids = [...text.matchAll(/EXISTING (ADR-\d{3})/g)].map((m) => m[1]);
      const all = decisionsFor(/Platform: Microsoft Azure/.test(text) ? 'azure' : 'aws').decisions;
      return JSON.stringify({ decisions: all.filter((d) => ids.includes(d.id!)) });
    }
    return JSON.stringify(decisionsFor('aws'));
  }
  if (name === 'design_sections') return JSON.stringify(sectionsFor(req));
  if (name === 'change_outline') return /azure/i.test(text) ? JSON.stringify(azureOutline(orderlyAwsArchitecture())) : null;
  if (name === 'component_patches') return JSON.stringify(patchesFor(req));
  if (name === 'deployment') return JSON.stringify({ environments: ['dev', 'staging', 'prod'], notes: ['Zone-redundant Azure Database for PostgreSQL in prod.', 'All services behind Azure Front Door and API Management.'] });
  if (req.tools || req.role === 'studio-agent') return studioHandler(req);
  return null;
};

/** Simulated studio-agent decisions (stand-in for the model's tool choice; the harness never keyword-routes). */
function studioHandler(req: ChatRequest): Partial<ChatResponse> {
  const msg = lastUser(req);
  // Read-only turns carry no tools: the simulated model answers in plain markdown (proposals in a <proposal> block).
  if (!req.tools) {
    if (/why aws|why not azure/i.test(msg)) return { content: 'AWS was chosen because the PRD states Northwind runs on AWS (S8.P1). Azure or GCP would work technically but add migration effort.' };
    if (/kubernetes/i.test(msg)) return { content: 'Not for this workload: Container Apps covers the scaling needs without cluster operations.\n\nWould you like me to add queue-depth autoscaling?\n<proposal>\n- Add KEDA-based autoscaling rules :: Add queue-depth autoscaling for the fulfilment worker.\n</proposal>' };
    return { content: 'Here is my answer.' };
  }
  const sawTool = req.messages.some((m) => m.role === 'tool');
  if (/why aws|why not azure/i.test(msg)) {
    if (!sawTool) return { toolCalls: [tool('get_decision_history', { decision_id: 'ADR-001' })] };
    return { toolCalls: [tool('respond', { answer_markdown: 'AWS was chosen because the PRD states Northwind runs on AWS (S8.P1). Azure or GCP would work technically but add migration effort.', recommendation: null })] };
  }
  if (/company uses azure/i.test(msg))
    return { toolCalls: [tool('propose_architecture_changes', { instruction: 'Migrate the entire design from AWS to Microsoft Azure.', assumption_updates: [], constraint_updates: [{ category: 'cloud', value: 'Azure', action: 'set' }], explain: true })] };
  if (/kubernetes/i.test(msg)) return { toolCalls: [tool('respond', { answer_markdown: 'Not for this workload: Container Apps covers the scaling needs without cluster operations.', recommendation: { summary: 'Add KEDA-based autoscaling rules', instruction: 'Add queue-depth autoscaling for the fulfilment worker.' } })] };
  if (/implement your recommendation/i.test(msg)) {
    const rec = /instruction: (.+)$/m.exec(allText(req))?.[1] ?? 'Apply the pending recommendation.';
    return { toolCalls: [tool('propose_architecture_changes', { instruction: rec, assumption_updates: [], constraint_updates: [], explain: false })] };
  }
  return { toolCalls: [tool('respond', { answer_markdown: 'Here is my answer.', recommendation: null })] };
}
