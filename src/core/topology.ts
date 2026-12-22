import type { ApiEndpoint, ArchitectureModel, Component, ComponentKind, DataEntity, Flow, Requirement, StackSlot } from './types';
import { techName } from './catalog';
import { reqsWithTag } from './requirements';
import { slug, stems, tokenize, uniq } from './util';

/**
 * Builds the component topology, data model, API contracts and flows.
 * Capability packs activate from requirement tags (not from a hardcoded sample);
 * functional requirements not claimed by any pack are clustered into generic modules.
 */

interface Pack {
  key: string;
  name: string;
  kind: 'service' | 'worker';
  when: (has: (t: string) => boolean, m: ArchitectureModel) => boolean;
  tags: string[];
  responsibility: (m: ArchitectureModel) => string;
  uses: StackSlot[];
  entities?: (m: ArchitectureModel) => Omit<DataEntity, 'componentId'>[];
  apis?: (m: ArchitectureModel) => Omit<ApiEndpoint, 'componentId' | 'requirementIds'>[];
}

const id = (name: string, fields: DataEntity['fields'], extra: Partial<DataEntity> = {}): Omit<DataEntity, 'componentId'> => ({ id: `ENT-${slug(name)}`, name, fields, ...extra });
const api = (method: ApiEndpoint['method'], path: string, summary: string, extra: Partial<ApiEndpoint> = {}): Omit<ApiEndpoint, 'componentId' | 'requirementIds'> => ({ id: `API-${method}-${slug(path, 60)}`, method, path, summary, idempotent: method === 'GET' || method === 'PUT' || method === 'DELETE', auth: 'OIDC bearer token', ...extra });

const PACKS: Pack[] = [
  // ── Messaging domain ──
  { key: 'conversations', name: 'Conversations & Membership', kind: 'service', tags: ['group-chat'], uses: ['primaryDb'], when: (h) => h('messaging') && h('group-chat'),
    responsibility: () => 'Creates direct and group conversations, enforces membership, roles (coordinator), mute/remove and verified-member rules.',
    entities: () => [
      id('Conversation', [{ name: 'conversation_id', type: 'uuid', key: 'pk' }, { name: 'type', type: 'enum(direct,group)' }, { name: 'title', type: 'text' }, { name: 'created_by', type: 'uuid', key: 'fk', ref: 'Member' }, { name: 'retention_policy', type: 'enum(standard,extended)' }, { name: 'created_at', type: 'timestamptz' }]),
      id('Membership', [{ name: 'conversation_id', type: 'uuid', key: 'pk,fk', ref: 'Conversation' }, { name: 'member_id', type: 'uuid', key: 'pk,fk', ref: 'Member' }, { name: 'role', type: 'enum(member,coordinator)' }, { name: 'muted_until', type: 'timestamptz' }, { name: 'removed_at', type: 'timestamptz' }, { name: 'last_read_seq', type: 'bigint' }]),
    ],
    apis: () => [api('POST', '/v1/conversations', 'Create direct or group conversation (verified members only for groups)', { idempotent: true, request: '{ type, title?, memberIds[], clientRequestId }', response: '201 { conversationId }' }), api('POST', '/v1/conversations/{id}/members', 'Add members (coordinator)', { request: '{ memberIds[] }' }), api('DELETE', '/v1/conversations/{id}/members/{memberId}', 'Remove member — revokes delivery immediately'), api('POST', '/v1/conversations/{id}/members/{memberId}/mute', 'Mute participant until timestamp', { request: '{ until }' })],
  },
  { key: 'messages', name: 'Messaging', kind: 'service', tags: ['messaging', 'durability', 'ordering', 'edit-delete', 'receipts', 'history'], uses: ['primaryDb', 'messaging', 'realtime'], when: (h) => h('messaging') && (h('realtime') || h('history')),
    responsibility: (m) => `Accepts messages, assigns a per-conversation sequence number, persists durably before acknowledging, publishes delivery events${m.capabilities.includes('message-replay') ? ', appends to the replayable event log' : ''}, and manages edits, deletes and receipts.`,
    entities: (m) => [
      id('Message', [{ name: 'conversation_id', type: 'uuid', key: 'pk', ref: 'Conversation' }, { name: 'seq', type: 'bigint', key: 'pk', note: 'monotonic per conversation' }, { name: 'message_id', type: 'uuid', note: 'client-generated, de-duplication key' }, { name: 'sender_id', type: 'uuid', key: 'fk', ref: 'Member' }, { name: 'body', type: 'text (≤ 4 KB)' }, { name: 'attachment_ids', type: 'uuid[]' }, { name: 'edited_at', type: 'timestamptz' }, { name: 'deleted_at', type: 'timestamptz' }, { name: 'created_at', type: 'timestamptz' }, { name: 'ttl', type: 'int', note: 'retention-driven expiry' }], { partitionKey: 'conversation_id', retention: `${m.assumptions.find((a) => a.key === 'retentionDays')?.value ?? 365} days`, indexes: ['(conversation_id, seq) unique', '(message_id) unique', '(sender_id, created_at)'] }),
      id('Receipt', [{ name: 'conversation_id', type: 'uuid', key: 'pk', ref: 'Conversation' }, { name: 'member_id', type: 'uuid', key: 'pk', ref: 'Member' }, { name: 'delivered_seq', type: 'bigint' }, { name: 'read_seq', type: 'bigint' }, { name: 'updated_at', type: 'timestamptz' }], { partitionKey: 'conversation_id' }),
      ...(m.capabilities.includes('message-replay') ? [id('ConversationEvent', [{ name: 'conversation_id', type: 'uuid', key: 'pk' }, { name: 'offset', type: 'bigint', key: 'pk' }, { name: 'event_type', type: 'enum(created,edited,deleted,member_removed)' }, { name: 'message_id', type: 'uuid' }, { name: 'payload', type: 'jsonb' }, { name: 'occurred_at', type: 'timestamptz' }], { partitionKey: 'conversation_id', retention: 'aligned with message retention', indexes: ['(conversation_id, offset)'] })] : []),
    ],
    apis: (m) => [
      api('POST', '/v1/conversations/{id}/messages', 'Send message; returns ack only after durable write', { idempotent: true, request: '{ messageId (client UUID), body, attachmentIds[] }', response: '201 { seq, createdAt } — repeat sends with same messageId return the original seq' }),
      api('GET', '/v1/conversations/{id}/messages', 'Page history by sequence', { request: '?beforeSeq=&limit=50', response: '200 { messages[], nextBeforeSeq }' }),
      api('PATCH', '/v1/conversations/{id}/messages/{messageId}', 'Edit within 15 minutes of send', { request: '{ body }' }),
      api('DELETE', '/v1/conversations/{id}/messages/{messageId}', 'Delete own message; propagates to clients and search ≤ 60 s'),
      api('POST', '/v1/conversations/{id}/receipts', 'Report delivered/read sequence', { idempotent: true, request: '{ deliveredSeq?, readSeq? }' }),
      ...(m.capabilities.includes('message-replay') ? [api('GET', '/v1/conversations/{id}/events', 'Replay conversation events from an offset', { request: '?fromOffset=&limit=500', response: '200 { events[], nextOffset }' })] : []),
    ],
  },
  { key: 'realtime', name: 'Real-time Delivery Gateway', kind: 'service', tags: ['realtime', 'presence', 'receipts'], uses: ['realtime', 'cache'], when: (_h, m) => !!m.stack.realtime,
    responsibility: (m) => `Authenticates WebSocket sessions, subscribes connections to conversation groups, fans out deliveries${m.stack.cache ? ', and publishes typing/presence via the cache backplane' : ''}.`,
    apis: () => [api('WS', '/v1/realtime', 'WebSocket: message.created, message.edited, message.deleted, typing, presence, receipt events', { idempotent: false, request: 'token query/header; client sends {type:"typing"|"ack"}', response: 'server events with conversationId + seq for gap detection' })],
  },
  { key: 'presence', name: 'Presence & Typing', kind: 'service', tags: ['presence'], uses: ['cache'], when: (h) => h('presence'),
    responsibility: () => 'Maintains online presence (heartbeat TTL) and typing indicators in the cache; never persisted to the database.',
    apis: () => [api('GET', '/v1/presence', 'Batch presence lookup for conversation participants', { request: '?memberIds=', response: '200 { memberId: online|away|offline }' })],
  },
  { key: 'media', name: 'Media & Attachments', kind: 'service', tags: ['media'], uses: ['objectStore', 'cdn'], when: (h) => h('media'),
    responsibility: () => 'Issues short-lived upload URLs, validates type/size (≤ 25 MB), triggers malware scanning, and serves downloads through the CDN with signed URLs.',
    entities: () => [id('Attachment', [{ name: 'attachment_id', type: 'uuid', key: 'pk' }, { name: 'owner_id', type: 'uuid', key: 'fk', ref: 'Member' }, { name: 'content_type', type: 'text' }, { name: 'size_bytes', type: 'bigint' }, { name: 'scan_status', type: 'enum(pending,clean,blocked)' }, { name: 'object_key', type: 'text' }, { name: 'created_at', type: 'timestamptz' }])],
    apis: () => [api('POST', '/v1/attachments', 'Request upload URL (size/type validated)', { idempotent: true, request: '{ contentType, sizeBytes, clientRequestId }', response: '201 { attachmentId, uploadUrl, expiresAt }' }), api('GET', '/v1/attachments/{id}', 'Signed download URL after scan = clean')],
  },
  { key: 'notifications', name: 'Push Notification Dispatcher', kind: 'worker', tags: ['push', 'notifications'], uses: ['messaging'], when: (h) => h('push'),
    responsibility: () => 'Consumes delivery events for offline recipients, applies mute/mention rules, de-duplicates, and sends via APNs/FCM with retry and token cleanup.',
    entities: () => [id('DeviceToken', [{ name: 'token_id', type: 'uuid', key: 'pk' }, { name: 'member_id', type: 'uuid', key: 'fk', ref: 'Member' }, { name: 'platform', type: 'enum(ios,android)' }, { name: 'token', type: 'text (encrypted)' }, { name: 'last_seen_at', type: 'timestamptz' }])],
    apis: () => [api('PUT', '/v1/devices/{tokenId}', 'Register or refresh a push token', { request: '{ platform, token }' })],
  },
  { key: 'search-indexer', name: 'Search Indexer & Query', kind: 'worker', tags: ['search'], uses: ['search', 'messaging'], when: (h, m) => h('search') && !!m.stack.search && m.stack.search !== 'db-native-search',
    responsibility: () => 'Indexes created/edited/deleted content asynchronously (deletes ≤ 60 s), and serves permission-trimmed queries.',
    apis: () => [api('GET', '/v1/search', 'Keyword/participant search trimmed to the caller’s current memberships', { request: '?q=&participant=&conversationId=', response: '200 { hits[], cursor }' })],
  },
  { key: 'moderation', name: 'Trust & Safety Moderation', kind: 'service', tags: ['moderation', 'rate-limit', 'audit'], uses: ['primaryDb', 'messaging'], when: (h) => h('moderation'),
    responsibility: () => 'Accepts reports, queues them for review, applies moderator actions, enforces per-member rate limits, and writes the moderation audit log.',
    entities: () => [id('Report', [{ name: 'report_id', type: 'uuid', key: 'pk' }, { name: 'message_ref', type: 'text' }, { name: 'reporter_id', type: 'uuid', key: 'fk', ref: 'Member' }, { name: 'reason', type: 'text' }, { name: 'status', type: 'enum(open,actioned,dismissed)' }, { name: 'created_at', type: 'timestamptz' }]), id('ModerationAudit', [{ name: 'audit_id', type: 'uuid', key: 'pk' }, { name: 'moderator_id', type: 'uuid' }, { name: 'action', type: 'text' }, { name: 'target', type: 'text' }, { name: 'occurred_at', type: 'timestamptz' }], { retention: '1 year' })],
    apis: () => [api('POST', '/v1/reports', 'Report a message', { idempotent: true, request: '{ conversationId, seq, reason }' }), api('POST', '/v1/moderation/reports/{id}/actions', 'Moderator action (remove, warn, suspend)', { auth: 'OIDC + moderator role' })],
  },
  { key: 'retention', name: 'Retention & Purge Job', kind: 'worker', tags: ['history', 'gdpr'], uses: ['primaryDb', 'objectStore', 'search'], when: (h) => (h('history') && h('messaging')) || h('gdpr'),
    responsibility: () => 'Deletes data past its retention period (and erasure requests) across database, object storage and search index, with verifiable deletion logs.',
  },
  // ── Commerce domain ──
  { key: 'checkout', name: 'Checkout', kind: 'service', tags: ['idempotency', 'orders'], uses: ['primaryDb'], when: (h) => h('orders') && (h('payments') || h('idempotency')),
    responsibility: () => 'Validates baskets, reserves inventory and creates payment intents inside one idempotent operation keyed by the client’s Idempotency-Key.',
    entities: () => [id('IdempotencyKey', [{ name: 'key', type: 'text', key: 'pk' }, { name: 'request_hash', type: 'text' }, { name: 'response', type: 'jsonb' }, { name: 'created_at', type: 'timestamptz' }], { retention: '7 days' })],
    apis: () => [api('POST', '/v1/checkout', 'Place order: reserve inventory + create payment intent', { idempotent: true, request: 'Idempotency-Key header; { channel, lines[{sku, qty}], customerRef, shippingAddress }', response: '201 { orderId, paymentClientSecret, reservationExpiresAt }' })],
  },
  { key: 'orders', name: 'Order Lifecycle', kind: 'service', tags: ['orders', 'fulfilment'], uses: ['primaryDb', 'messaging'], when: (h) => h('orders'),
    responsibility: () => 'Owns the order state machine (placed → paid → allocated → shipped → delivered / cancelled / returned) and guards illegal transitions.',
    entities: () => [
      id('Order', [{ name: 'order_id', type: 'uuid', key: 'pk' }, { name: 'order_number', type: 'text unique' }, { name: 'channel', type: 'enum(web,app,pos)' }, { name: 'customer_email', type: 'citext (PII)' }, { name: 'customer_phone', type: 'text (PII)' }, { name: 'status', type: 'enum' }, { name: 'total_minor', type: 'bigint' }, { name: 'currency', type: 'char(3)' }, { name: 'version', type: 'int', note: 'optimistic lock' }, { name: 'created_at', type: 'timestamptz' }], { indexes: ['(order_number) unique', '(customer_email)', '(customer_phone)', '(status, created_at)'] }),
      id('OrderLine', [{ name: 'order_id', type: 'uuid', key: 'pk,fk', ref: 'Order' }, { name: 'line_no', type: 'int', key: 'pk' }, { name: 'sku', type: 'text' }, { name: 'qty', type: 'int' }, { name: 'unit_price_minor', type: 'bigint' }]),
      id('OrderStatusHistory', [{ name: 'order_id', type: 'uuid', key: 'fk', ref: 'Order' }, { name: 'from_status', type: 'enum' }, { name: 'to_status', type: 'enum' }, { name: 'actor', type: 'text' }, { name: 'occurred_at', type: 'timestamptz' }]),
    ],
    apis: () => [api('GET', '/v1/orders/{orderId}', 'Get order with lines, payments and shipments'), api('POST', '/v1/orders/{orderId}/cancel', 'Cancel if not shipped; releases reservations and voids/refunds payment', { idempotent: true })],
  },
  { key: 'inventory', name: 'Inventory Reservation', kind: 'service', tags: ['inventory'], uses: ['primaryDb'], when: (h) => h('inventory'),
    responsibility: () => 'Atomically reserves stock with row-level locking (no overselling), expires unpaid reservations after 15 minutes, and commits on payment capture.',
    entities: () => [id('InventoryItem', [{ name: 'sku', type: 'text', key: 'pk' }, { name: 'location_id', type: 'text', key: 'pk' }, { name: 'on_hand', type: 'int' }, { name: 'reserved', type: 'int', note: 'CHECK (reserved <= on_hand)' }, { name: 'version', type: 'int' }]), id('Reservation', [{ name: 'reservation_id', type: 'uuid', key: 'pk' }, { name: 'order_id', type: 'uuid', key: 'fk', ref: 'Order' }, { name: 'sku', type: 'text' }, { name: 'qty', type: 'int' }, { name: 'status', type: 'enum(held,committed,released)' }, { name: 'expires_at', type: 'timestamptz' }], { indexes: ['(status, expires_at)'] })],
  },
  { key: 'payments', name: 'Payments', kind: 'service', tags: ['payments', 'pci', 'reconciliation'], uses: ['primaryDb', 'secrets'], when: (h) => h('payments'),
    responsibility: () => 'Integrates Stripe payment intents (authorize, capture, refund) using hosted elements and tokens only; verifies webhook signatures; refunds never exceed captured amounts.',
    entities: () => [id('Payment', [{ name: 'payment_id', type: 'uuid', key: 'pk' }, { name: 'order_id', type: 'uuid', key: 'fk', ref: 'Order' }, { name: 'provider_intent_id', type: 'text unique' }, { name: 'status', type: 'enum(authorized,captured,refunded,failed)' }, { name: 'captured_minor', type: 'bigint' }, { name: 'refunded_minor', type: 'bigint', note: 'CHECK (refunded_minor <= captured_minor)' }])],
    apis: () => [api('POST', '/v1/webhooks/stripe', 'Stripe webhook (signature-verified, de-duplicated by event id)', { idempotent: true, auth: 'Stripe signature' })],
  },
  { key: 'fulfilment', name: 'Fulfilment Integration', kind: 'service', tags: ['fulfilment', 'webhooks'], uses: ['messaging', 'primaryDb'], when: (h) => h('fulfilment'),
    responsibility: () => 'Sends fulfilment requests to the 3PL after capture, processes shipment webhooks (partial shipments), and retries with dead-lettering.',
    entities: () => [id('Shipment', [{ name: 'shipment_id', type: 'uuid', key: 'pk' }, { name: 'order_id', type: 'uuid', key: 'fk', ref: 'Order' }, { name: 'carrier_ref', type: 'text' }, { name: 'status', type: 'enum' }, { name: 'line_refs', type: 'int[]' }, { name: 'shipped_at', type: 'timestamptz' }])],
    apis: () => [api('POST', '/v1/webhooks/3pl/shipments', '3PL shipment status webhook (HMAC verified)', { idempotent: true, auth: 'HMAC signature' })],
  },
  { key: 'returns', name: 'Returns & Refunds', kind: 'service', tags: ['returns'], uses: ['primaryDb'], when: (h) => h('returns') && h('orders'),
    responsibility: () => 'Validates return eligibility (30 days from delivery), records approvals and triggers bounded refunds.',
    entities: () => [id('ReturnRequest', [{ name: 'return_id', type: 'uuid', key: 'pk' }, { name: 'order_id', type: 'uuid', key: 'fk', ref: 'Order' }, { name: 'lines', type: 'jsonb' }, { name: 'status', type: 'enum(requested,approved,rejected,refunded)' }, { name: 'requested_at', type: 'timestamptz' }])],
    apis: () => [api('POST', '/v1/orders/{orderId}/returns', 'Request return within 30 days of delivery', { idempotent: true, request: '{ lines[], reason, clientRequestId }' })],
  },
  { key: 'order-search', name: 'Order Search (agents)', kind: 'service', tags: ['search'], uses: ['primaryDb'], when: (h, m) => h('search') && h('orders') && m.stack.search === 'db-native-search',
    responsibility: () => 'Exact lookup by order number, email or phone using indexed columns, with agent RBAC and PII masking.',
    apis: () => [api('GET', '/v1/agent/orders', 'Search orders by number/email/phone', { request: '?orderNumber=|email=|phone=', auth: 'Okta + agent role' })],
  },
  { key: 'outbox', name: 'Event Outbox Relay', kind: 'worker', tags: ['events', 'analytics'], uses: ['primaryDb', 'messaging'], when: (h) => h('events'),
    responsibility: () => 'Publishes domain events from the transactional outbox to the event bus exactly when the business transaction commits (no dual writes).',
    entities: () => [id('OutboxEvent', [{ name: 'event_id', type: 'uuid', key: 'pk' }, { name: 'aggregate_id', type: 'uuid' }, { name: 'type', type: 'text' }, { name: 'payload', type: 'jsonb' }, { name: 'published_at', type: 'timestamptz' }], { indexes: ['(published_at) WHERE published_at IS NULL'] })],
  },
  { key: 'reconciliation', name: 'Payment Reconciliation Job', kind: 'worker', tags: ['reconciliation'], uses: ['primaryDb', 'objectStore'], when: (h) => h('reconciliation'),
    responsibility: () => 'Daily job matching provider settlement/capture reports to orders; publishes exceptions and the finance report.',
  },
  { key: 'audit', name: 'Audit Log', kind: 'service', tags: ['audit'], uses: ['objectStore'], when: (h) => h('audit') && h('orders'),
    responsibility: (m) => `Hash-chained append-only audit records archived to immutable storage (${techName(m.stack.objectStore)}) for the mandated retention period.`,
    entities: () => [id('AuditRecord', [{ name: 'audit_id', type: 'uuid', key: 'pk' }, { name: 'aggregate', type: 'text' }, { name: 'action', type: 'text' }, { name: 'actor', type: 'text' }, { name: 'prev_hash', type: 'char(64)' }, { name: 'hash', type: 'char(64)' }, { name: 'occurred_at', type: 'timestamptz' }], { retention: '7 years (WORM)' })],
  },
];

export function buildTopology(m: ArchitectureModel, reqs: Requirement[]): { components: Component[]; entities: DataEntity[]; apis: ApiEndpoint[]; flows: Flow[] } {
  const active = reqs.filter((r) => !r.tags.includes('exclusion'));
  const has = (t: string) => active.some((r) => r.tags.includes(t));
  const components: Component[] = [];
  const entities: DataEntity[] = [];
  const apis: ApiEndpoint[] = [];
  const add = (c: Component) => components.push(c);
  const dec = (slot: string) => m.decisions.find((d) => d.slot === slot)?.id;
  const reqFor = (tags: string[]) => reqsWithTag(active, ...tags);

  const isCommerce = m.domain === 'commerce';
  add({ id: 'CMP-clients', name: isCommerce ? 'Storefront, mobile app & POS' : m.domain === 'chat' ? 'Member apps (iOS, Android, Web)' : 'Client applications', kind: 'client', responsibility: 'User-facing clients (out of scope for backend build unless stated).', tech: 'client', requirementIds: active.filter((r) => r.kind === 'functional').slice(0, 3).map((r) => r.id), decisionIds: [], dependsOn: ['CMP-edge'] });
  add({ id: 'CMP-edge', name: 'Edge, CDN & WAF', kind: 'edge', responsibility: 'TLS termination, WAF rules, rate limiting at the edge, CDN for static/media and regional failover routing.', tech: m.stack.cdn || 'edge', requirementIds: reqFor(['encryption', 'rate-limit', 'multi-region']), decisionIds: [dec('cdn')!].filter(Boolean), dependsOn: ['CMP-api'] });
  const apiName = m.style === 'microservices' ? 'API gateway' : m.style === 'serverless' ? 'API (function endpoints)' : 'Core API (modular monolith)';
  add({ id: 'CMP-api', name: apiName, kind: 'gateway', responsibility: m.style === 'microservices' ? 'Routes requests to services, validates tokens, applies quotas.' : 'Single deployable hosting the domain modules below, with enforced module boundaries.', tech: m.stack.compute || 'compute', requirementIds: active.filter((r) => r.measures.some((x) => x.metric === 'latency')).map((r) => r.id), decisionIds: [dec('compute'), dec('style')].filter(Boolean) as string[], dependsOn: [], scaling: 'Horizontal autoscaling on CPU and request concurrency' });

  const claimed = new Set<string>();
  for (const p of PACKS) {
    if (!p.when(has, m)) continue;
    const cid = `CMP-${p.key}`;
    const reqIds = reqFor(p.tags).filter((rid) => {
      const r = active.find((x) => x.id === rid)!;
      return r.kind !== 'preference' && r.kind !== 'objective';
    });
    reqIds.forEach((r) => claimed.add(r));
    const deps = p.uses.filter((s) => m.stack[s]).map((s) => `CMP-${s}`);
    add({ id: cid, name: p.kind === 'service' && m.style === 'modular-monolith' ? `${p.name} module` : p.name, kind: p.kind === 'worker' ? 'worker' : 'service', responsibility: p.responsibility(m), tech: p.key === 'realtime' ? m.stack.realtime! : m.stack.compute || 'compute', requirementIds: reqIds, decisionIds: uniq([dec('style'), ...p.uses.map((s) => dec(s))].filter(Boolean) as string[]), dependsOn: deps, scaling: p.kind === 'worker' ? 'Queue-depth based autoscaling' : undefined });
    const comp = components[components.length - 1];
    if (comp.kind === 'service' && p.key !== 'realtime') components.find((c) => c.id === 'CMP-api')!.dependsOn.push(cid);
    if (p.key === 'realtime') components.find((c) => c.id === 'CMP-edge')!.dependsOn.push(cid);
    for (const e of p.entities?.(m) ?? []) {
      entities.push({ ...e, componentId: cid });
      comp.owns = [...(comp.owns || []), e.id];
    }
    for (const a of p.apis?.(m) ?? []) apis.push({ ...a, componentId: cid, requirementIds: reqIds.slice(0, 4) });
  }

  // Generic clustering for functional requirements not claimed by a pack.
  const unclaimed = active.filter((r) => r.kind === 'functional' && !claimed.has(r.id));
  const clusters = new Map<string, Requirement[]>();
  for (const r of unclaimed) {
    const toks = tokenize(r.title).filter((t) => t.length > 3 && !/^(able|create|manage|send|receive|view|list|allow|update|delete)$/.test(t));
    const key = toks[0] || 'core';
    const existing = [...clusters.keys()].find((k) => stems(k).has([...stems(key)][0]));
    clusters.set(existing || key, [...(clusters.get(existing || key) || []), r]);
  }
  for (const [key, rs] of clusters) {
    const name = key.charAt(0).toUpperCase() + key.slice(1);
    const cid = `CMP-${slug(key)}`;
    if (components.some((c) => c.id === cid)) continue;
    add({ id: cid, name: m.style === 'modular-monolith' ? `${name} module` : `${name} service`, kind: 'service', responsibility: `Implements: ${rs.map((r) => r.title.toLowerCase()).join('; ')}.`, tech: m.stack.compute || 'compute', requirementIds: rs.map((r) => r.id), decisionIds: [dec('style')].filter(Boolean) as string[], dependsOn: ['CMP-primaryDb'] });
    components.find((c) => c.id === 'CMP-api')!.dependsOn.push(cid);
    entities.push({ id: `ENT-${slug(key)}`, name, componentId: cid, fields: [{ name: `${slug(key).replace(/-/g, '_')}_id`, type: 'uuid', key: 'pk' }, { name: 'status', type: 'text' }, { name: 'created_at', type: 'timestamptz' }, { name: 'updated_at', type: 'timestamptz' }] });
    apis.push({ id: `API-POST-${slug(key)}`, method: 'POST', path: `/v1/${slug(key)}s`, componentId: cid, summary: `Create ${key}`, requirementIds: rs.map((r) => r.id).slice(0, 4), idempotent: true, auth: 'OIDC bearer token' });
    apis.push({ id: `API-GET-${slug(key)}`, method: 'GET', path: `/v1/${slug(key)}s/{id}`, componentId: cid, summary: `Get ${key}`, requirementIds: rs.map((r) => r.id).slice(0, 4), idempotent: true, auth: 'OIDC bearer token' });
  }

  // Shared member/customer entity
  if (m.domain === 'chat') entities.unshift({ id: 'ENT-member', name: 'Member', componentId: 'CMP-conversations', fields: [{ name: 'member_id', type: 'uuid', key: 'pk', note: 'IdP subject' }, { name: 'display_name', type: 'text' }, { name: 'verified', type: 'boolean' }, { name: 'created_at', type: 'timestamptz' }] });

  // Infrastructure components (one per chosen runtime slot)
  const infra: [StackSlot, ComponentKind, string, string[]][] = [
    ['primaryDb', 'datastore', 'Primary database', ['durability', 'ordering', 'history', 'orders', 'inventory', 'payments', 'audit']],
    ['cache', 'cache', 'Cache / presence store', ['presence', 'rate-limit']],
    ['messaging', isCommerce ? 'stream' : 'queue', 'Async messaging', ['push', 'events', 'retry', 'replay', 'moderation', 'webhooks']],
    ['search', 'datastore', 'Search index', ['search']],
    ['objectStore', 'datastore', 'Object storage', ['media', 'audit', 'reconciliation']],
    ['identity', 'external', 'Identity provider', ['sso', 'rbac']],
    ['secrets', 'platform', 'Secrets & keys', ['encryption', 'pci']],
  ];
  for (const [slot, kind, label, tags] of infra) {
    if (!m.stack[slot]) continue;
    if (slot === 'search' && m.stack.search === 'db-native-search') continue;
    const consistencyReqs = slot === 'primaryDb' ? active.filter((r) => /strongly consistent|never be lost/i.test(r.statement)).map((r) => r.id) : [];
    add({ id: `CMP-${slot}`, name: `${label}: ${techName(m.stack[slot])}`, kind, responsibility: label, tech: m.stack[slot]!, requirementIds: uniq([...reqFor(tags), ...consistencyReqs]), decisionIds: [dec(slot)].filter(Boolean) as string[], dependsOn: [] });
  }
  for (const c of components) c.dependsOn = uniq(c.dependsOn).filter((d) => components.some((x) => x.id === d) || d.startsWith('CMP-'));
  for (const c of components) c.dependsOn = c.dependsOn.filter((d) => components.some((x) => x.id === d));

  // External systems named in dependency requirements
  for (const r of active.filter((x) => x.kind === 'dependency')) {
    const name = r.title.split(/[,(]| for | and /)[0].replace(/^existing /i, '').trim();
    if (/identity provider/i.test(name) && m.stack.identity) continue;
    const cid = `CMP-ext-${slug(name, 24)}`;
    if (components.some((c) => c.id === cid)) continue;
    add({ id: cid, name, kind: 'external', responsibility: r.statement, tech: 'external', requirementIds: [r.id], decisionIds: [], dependsOn: [] });
    const consumer = components.find((c) => c.kind !== 'external' && c.requirementIds.some((rid) => active.find((x) => x.id === rid)?.tags.some((t) => r.tags.includes(t))));
    if (consumer) consumer.dependsOn.push(cid);
  }
  if (m.stack.itsm) add({ id: 'CMP-itsm', name: `Change management: ${techName(m.stack.itsm)}`, kind: 'external', responsibility: 'Change records gate production deployments.', tech: m.stack.itsm, requirementIds: reqFor(['change-management']), decisionIds: [dec('itsm')!].filter(Boolean), dependsOn: [] });
  for (const c of components) {
    if (c.kind === 'service' || c.kind === 'worker' || c.kind === 'gateway') c.dependsOn = uniq([...c.dependsOn, ...(m.stack.identity && c.kind === 'gateway' ? ['CMP-identity'] : [])]).filter((d) => components.some((x) => x.id === d));
  }

  const flows = buildFlows(m, components, active);
  return { components, entities, apis, flows };
}

function buildFlows(m: ArchitectureModel, cs: Component[], reqs: Requirement[]): Flow[] {
  const has = (cid: string) => cs.some((c) => c.id === cid);
  const flows: Flow[] = [];
  const R = (...t: string[]) => reqsWithTag(reqs, ...t);
  if (has('CMP-messages')) {
    const steps = [
      { from: 'Client', to: 'Edge', label: 'POST message (messageId)' },
      { from: 'Edge', to: 'API', label: 'route, authN' },
      { from: 'API', to: 'Database', label: 'insert (conversation_id, next seq) — idempotent on messageId' },
      { from: 'Database', to: 'API', label: 'committed' },
      { from: 'API', to: 'Client', label: '201 ack {seq}' },
      ...(has('CMP-realtime') ? [{ from: 'API', to: 'Realtime', label: 'publish to conversation group' }, { from: 'Realtime', to: 'Recipients', label: 'message.created {seq}' }] : []),
      ...(m.stack.messaging ? [{ from: 'API', to: 'Queue', label: 'enqueue side effects (push, index, moderation)' }] : []),
      ...(m.capabilities.includes('message-replay') ? [{ from: 'API', to: 'Event log', label: 'append ConversationEvent (offset)' }] : []),
    ];
    flows.push({ id: 'FLOW-send-message', name: 'Send and deliver a message', steps, requirementIds: R('durability', 'ordering', 'realtime').slice(0, 6) });
  }
  if (has('CMP-notifications')) flows.push({ id: 'FLOW-offline-push', name: 'Offline push notification', steps: [{ from: 'Queue', to: 'Dispatcher', label: 'delivery event (recipient offline)' }, { from: 'Dispatcher', to: 'Cache', label: 'check presence & mute' }, { from: 'Dispatcher', to: 'APNs/FCM', label: 'send push (collapse key = conversation)' }, { from: 'APNs/FCM', to: 'Dispatcher', label: 'invalid token → remove' }], requirementIds: R('push') });
  if (m.capabilities.includes('message-replay')) flows.push({ id: 'FLOW-replay', name: 'Replay conversation events', steps: [{ from: 'Client/Consumer', to: 'API', label: 'GET /events?fromOffset=n' }, { from: 'API', to: 'Event log', label: 'read retained partition from offset' }, { from: 'Event log', to: 'API', label: 'ordered events' }, { from: 'API', to: 'Client/Consumer', label: 'events[] + nextOffset' }], requirementIds: R('replay') });
  if (has('CMP-checkout')) flows.push({ id: 'FLOW-checkout', name: 'Idempotent checkout', steps: [{ from: 'Client', to: 'API', label: 'POST /checkout + Idempotency-Key' }, { from: 'API', to: 'Database', label: 'lookup idempotency key' }, { from: 'API', to: 'Database', label: 'BEGIN; SELECT … FOR UPDATE inventory; insert order, reservation, outbox; COMMIT' }, { from: 'API', to: 'Stripe', label: 'create PaymentIntent (idempotency key = order id)' }, { from: 'API', to: 'Client', label: '201 { orderId, clientSecret }' }, { from: 'Stripe', to: 'API', label: 'webhook payment_intent.succeeded' }, { from: 'API', to: 'Database', label: 'mark paid, commit reservation, outbox OrderPaid' }], requirementIds: R('idempotency', 'inventory', 'payments').slice(0, 6) });
  if (has('CMP-fulfilment')) flows.push({ id: 'FLOW-fulfilment', name: 'Fulfilment and shipment updates', steps: [{ from: 'Outbox relay', to: 'Event bus', label: 'OrderPaid' }, { from: 'Event bus', to: 'Fulfilment', label: 'consume (retry, DLQ)' }, { from: 'Fulfilment', to: '3PL', label: 'create fulfilment request' }, { from: '3PL', to: 'API', label: 'shipment webhook (HMAC)' }, { from: 'API', to: 'Database', label: 'record shipment lines; transition status' }], requirementIds: R('fulfilment', 'webhooks') });
  if (has('CMP-returns')) flows.push({ id: 'FLOW-return', name: 'Return and refund', steps: [{ from: 'Agent/Customer', to: 'API', label: 'POST return (≤ 30 days)' }, { from: 'API', to: 'Database', label: 'validate eligibility, record' }, { from: 'API', to: 'Stripe', label: 'refund ≤ captured − refunded' }, { from: 'Stripe', to: 'API', label: 'refund webhook' }], requirementIds: R('returns') });
  if (!flows.length) flows.push({ id: 'FLOW-request', name: 'Primary request path', steps: [{ from: 'Client', to: 'Edge', label: 'HTTPS' }, { from: 'Edge', to: 'API', label: 'route' }, { from: 'API', to: 'Database', label: 'read/write' }, { from: 'API', to: 'Client', label: 'response' }], requirementIds: reqs.filter((r) => r.kind === 'functional').slice(0, 3).map((r) => r.id) });
  if (m.regionMode !== 'single') flows.push({ id: 'FLOW-failover', name: 'Regional failover', steps: [{ from: 'Monitoring', to: 'On-call', label: 'region health SLO burn alert' }, { from: 'On-call', to: 'Database', label: 'promote secondary (runbook)' }, { from: 'On-call', to: 'Edge', label: 'shift traffic to secondary origin' }, { from: 'Edge', to: 'Secondary region', label: 'serve traffic' }], requirementIds: R('multi-region') });
  return flows;
}
