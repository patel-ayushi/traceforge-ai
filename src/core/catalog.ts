import type { Cloud, StackSlot } from './types';

/**
 * Technology knowledge base used by the architecture engine.
 * Scores are 1–5 (higher is better: "cost 5" = cheapest, "ops 5" = least operational effort,
 * "dev 5" = simplest to build with). Limits are conservative planning ceilings, not vendor maxima.
 */
export interface Tech {
  id: string;
  name: string;
  slot: StackSlot;
  clouds: (Cloud | 'any')[];
  caps: string[];
  limits?: { writesPerSec?: number; storageBytes?: number; eventsPerSec?: number; connections?: number };
  scores: { scalability: number; reliability: number; security: number; dev: number; cost: number; ops: number; maintainability: number; growth: number };
  expertise?: string[]; // PRD tech mentions that indicate team familiarity / org standard
  antiExpertise?: string[]; // PRD mentions that indicate lack of familiarity
  summary: string;
  tradeoffs: string;
}

const TB = 1024 ** 4;

export const CATALOG: Tech[] = [
  // ── Compute ──
  { id: 'azure-container-apps', name: 'Azure Container Apps', slot: 'compute', clouds: ['azure'], caps: ['containers', 'autoscale', 'websocket', 'zero-downtime'], scores: { scalability: 4, reliability: 4, security: 4, dev: 4, cost: 4, ops: 5, maintainability: 4, growth: 4 }, expertise: ['dotnet', 'typescript'], summary: 'Managed container platform with KEDA-based autoscaling and revision-based traffic splitting.', tradeoffs: 'Less control than Kubernetes over scheduling, sidecars and node tuning.' },
  { id: 'aks', name: 'Azure Kubernetes Service', slot: 'compute', clouds: ['azure'], caps: ['containers', 'autoscale', 'websocket', 'kubernetes', 'zero-downtime'], scores: { scalability: 5, reliability: 4, security: 4, dev: 2, cost: 3, ops: 2, maintainability: 3, growth: 5 }, expertise: ['kubernetes'], antiExpertise: ['no-kubernetes'], summary: 'Managed Kubernetes control plane.', tradeoffs: 'Cluster upgrades, node pools, ingress, policy and add-on lifecycle become the team’s responsibility.' },
  { id: 'azure-app-service', name: 'Azure App Service', slot: 'compute', clouds: ['azure'], caps: ['autoscale', 'websocket', 'zero-downtime'], scores: { scalability: 3, reliability: 4, security: 4, dev: 5, cost: 4, ops: 5, maintainability: 4, growth: 3 }, expertise: ['dotnet'], summary: 'PaaS web hosting with deployment slots.', tradeoffs: 'Coarse plan-level scaling; weaker fit for many independently scaled workers.' },
  { id: 'azure-functions', name: 'Azure Functions', slot: 'compute', clouds: ['azure'], caps: ['serverless', 'autoscale'], scores: { scalability: 4, reliability: 4, security: 4, dev: 4, cost: 5, ops: 5, maintainability: 3, growth: 3 }, summary: 'Event-driven serverless functions.', tradeoffs: 'Cold starts and execution limits; no long-lived WebSocket connections.' },
  { id: 'aws-ecs-fargate', name: 'Amazon ECS on Fargate', slot: 'compute', clouds: ['aws'], caps: ['containers', 'autoscale', 'websocket', 'zero-downtime'], scores: { scalability: 4, reliability: 5, security: 4, dev: 4, cost: 4, ops: 5, maintainability: 4, growth: 4 }, expertise: ['java', 'kotlin', 'typescript'], summary: 'Serverless containers with service autoscaling and ALB integration.', tradeoffs: 'Fewer extension points than Kubernetes; per-task pricing at very large scale.' },
  { id: 'aws-eks', name: 'Amazon EKS', slot: 'compute', clouds: ['aws'], caps: ['containers', 'autoscale', 'websocket', 'kubernetes', 'zero-downtime'], scores: { scalability: 5, reliability: 4, security: 4, dev: 2, cost: 3, ops: 2, maintainability: 3, growth: 5 }, expertise: ['kubernetes'], antiExpertise: ['no-kubernetes'], summary: 'Managed Kubernetes.', tradeoffs: 'Significant platform engineering investment (upgrades, networking, policy, add-ons).' },
  { id: 'aws-lambda', name: 'AWS Lambda', slot: 'compute', clouds: ['aws'], caps: ['serverless', 'autoscale'], scores: { scalability: 5, reliability: 4, security: 4, dev: 4, cost: 4, ops: 5, maintainability: 3, growth: 3 }, summary: 'Event-driven functions.', tradeoffs: 'Cold-start tail latency; connection pooling to relational databases needs RDS Proxy.' },
  { id: 'gcp-cloud-run', name: 'Google Cloud Run', slot: 'compute', clouds: ['gcp'], caps: ['containers', 'autoscale', 'websocket', 'zero-downtime'], scores: { scalability: 4, reliability: 4, security: 4, dev: 5, cost: 4, ops: 5, maintainability: 4, growth: 4 }, summary: 'Serverless containers.', tradeoffs: 'Request timeouts constrain very long-lived connections.' },
  { id: 'gke', name: 'Google Kubernetes Engine', slot: 'compute', clouds: ['gcp'], caps: ['containers', 'autoscale', 'websocket', 'kubernetes', 'zero-downtime'], scores: { scalability: 5, reliability: 4, security: 4, dev: 2, cost: 3, ops: 3, maintainability: 3, growth: 5 }, expertise: ['kubernetes'], antiExpertise: ['no-kubernetes'], summary: 'Managed Kubernetes (Autopilot available).', tradeoffs: 'Kubernetes operational knowledge still required.' },

  // ── Primary database ──
  { id: 'azure-postgres-flex', name: 'Azure Database for PostgreSQL Flexible Server', slot: 'primaryDb', clouds: ['azure'], caps: ['acid', 'relational', 'pitr', 'read-replicas', 'cross-region-replica', 'ordered-partition'], limits: { writesPerSec: 8000, storageBytes: 32 * TB }, scores: { scalability: 3, reliability: 4, security: 4, dev: 5, cost: 4, ops: 4, maintainability: 5, growth: 3 }, expertise: ['postgresql'], summary: 'Managed PostgreSQL with zone-redundant HA and geo-replicas.', tradeoffs: 'Single-writer; vertical scaling ceiling for write-heavy workloads.' },
  { id: 'cosmos-db', name: 'Azure Cosmos DB (NoSQL API)', slot: 'primaryDb', clouds: ['azure'], caps: ['partitioned', 'multi-region-write', 'pitr', 'change-feed', 'ordered-partition', 'ttl', 'acid-partition'], limits: { writesPerSec: 1_000_000, storageBytes: 1000 * TB }, scores: { scalability: 5, reliability: 5, security: 4, dev: 3, cost: 2, ops: 5, maintainability: 3, growth: 5 }, summary: 'Horizontally partitioned document database with per-partition transactions, change feed and TTL.', tradeoffs: 'RU-based pricing; cross-partition queries and transactions are limited; partition key design is critical.' },
  { id: 'cosmos-postgres', name: 'Azure Cosmos DB for PostgreSQL (Citus)', slot: 'primaryDb', clouds: ['azure'], caps: ['acid', 'relational', 'distributed', 'pitr', 'ordered-partition'], limits: { writesPerSec: 150_000, storageBytes: 500 * TB }, scores: { scalability: 5, reliability: 4, security: 4, dev: 3, cost: 2, ops: 4, maintainability: 4, growth: 5 }, expertise: ['postgresql'], summary: 'Distributed PostgreSQL that shards tables across worker nodes.', tradeoffs: 'Distribution-key design and cross-shard query cost.' },
  { id: 'aws-aurora-postgres', name: 'Amazon Aurora PostgreSQL', slot: 'primaryDb', clouds: ['aws'], caps: ['acid', 'relational', 'pitr', 'read-replicas', 'cross-region-replica', 'ordered-partition'], limits: { writesPerSec: 20000, storageBytes: 128 * TB }, scores: { scalability: 4, reliability: 5, security: 4, dev: 5, cost: 3, ops: 4, maintainability: 5, growth: 4 }, expertise: ['postgresql'], summary: 'Managed PostgreSQL-compatible database with six-way replicated storage and Global Database.', tradeoffs: 'Single-writer per cluster; I/O pricing at high write volume.' },
  { id: 'aws-dynamodb', name: 'Amazon DynamoDB', slot: 'primaryDb', clouds: ['aws'], caps: ['partitioned', 'multi-region-write', 'pitr', 'change-feed', 'ordered-partition', 'ttl', 'acid-partition'], limits: { writesPerSec: 1_000_000, storageBytes: 1000 * TB }, scores: { scalability: 5, reliability: 5, security: 4, dev: 3, cost: 3, ops: 5, maintainability: 3, growth: 5 }, summary: 'Serverless key-value/document store with global tables and streams.', tradeoffs: 'Access-pattern-first modelling; transactions capped at 100 items; ad-hoc relational queries and reporting need another store.' },
  { id: 'aws-rds-postgres', name: 'Amazon RDS for PostgreSQL', slot: 'primaryDb', clouds: ['aws'], caps: ['acid', 'relational', 'pitr', 'read-replicas', 'cross-region-replica', 'ordered-partition'], limits: { writesPerSec: 10000, storageBytes: 64 * TB }, scores: { scalability: 3, reliability: 4, security: 4, dev: 5, cost: 4, ops: 4, maintainability: 5, growth: 3 }, expertise: ['postgresql'], summary: 'Managed PostgreSQL.', tradeoffs: 'Slower failover and replica lag compared with Aurora.' },
  { id: 'cockroachdb', name: 'CockroachDB (managed)', slot: 'primaryDb', clouds: ['any'], caps: ['acid', 'relational', 'distributed', 'multi-region-write', 'pitr', 'ordered-partition'], limits: { writesPerSec: 200_000, storageBytes: 1000 * TB }, scores: { scalability: 5, reliability: 5, security: 4, dev: 3, cost: 2, ops: 3, maintainability: 4, growth: 5 }, expertise: ['postgresql'], summary: 'Distributed SQL with serializable transactions and multi-region tables.', tradeoffs: 'Additional vendor; higher write latency for cross-region consensus.' },
  { id: 'gcp-cloud-sql-postgres', name: 'Cloud SQL for PostgreSQL', slot: 'primaryDb', clouds: ['gcp'], caps: ['acid', 'relational', 'pitr', 'read-replicas', 'cross-region-replica', 'ordered-partition'], limits: { writesPerSec: 8000, storageBytes: 64 * TB }, scores: { scalability: 3, reliability: 4, security: 4, dev: 5, cost: 4, ops: 4, maintainability: 5, growth: 3 }, expertise: ['postgresql'], summary: 'Managed PostgreSQL.', tradeoffs: 'Single-writer.' },
  { id: 'gcp-spanner', name: 'Cloud Spanner', slot: 'primaryDb', clouds: ['gcp'], caps: ['acid', 'relational', 'distributed', 'multi-region-write', 'pitr', 'ordered-partition'], limits: { writesPerSec: 1_000_000, storageBytes: 1000 * TB }, scores: { scalability: 5, reliability: 5, security: 4, dev: 3, cost: 2, ops: 5, maintainability: 4, growth: 5 }, summary: 'Globally distributed relational database.', tradeoffs: 'Cost floor and schema/interleaving design.' },

  // ── Cache ──
  { id: 'azure-redis', name: 'Azure Cache for Redis', slot: 'cache', clouds: ['azure'], caps: ['kv', 'pubsub', 'ttl', 'geo-replication'], scores: { scalability: 4, reliability: 4, security: 4, dev: 5, cost: 4, ops: 5, maintainability: 4, growth: 4 }, summary: 'Managed Redis.', tradeoffs: 'Memory-bound cost; data is ephemeral.' },
  { id: 'aws-elasticache', name: 'Amazon ElastiCache (Valkey/Redis)', slot: 'cache', clouds: ['aws'], caps: ['kv', 'pubsub', 'ttl', 'geo-replication'], scores: { scalability: 4, reliability: 4, security: 4, dev: 5, cost: 4, ops: 5, maintainability: 4, growth: 4 }, summary: 'Managed in-memory cache.', tradeoffs: 'Memory-bound cost.' },
  { id: 'gcp-memorystore', name: 'Memorystore for Redis', slot: 'cache', clouds: ['gcp'], caps: ['kv', 'pubsub', 'ttl'], scores: { scalability: 4, reliability: 4, security: 4, dev: 5, cost: 4, ops: 5, maintainability: 4, growth: 4 }, summary: 'Managed Redis.', tradeoffs: 'Memory-bound cost.' },

  // ── Async messaging ──
  { id: 'azure-storage-queue', name: 'Azure Storage Queue', slot: 'messaging', clouds: ['azure'], caps: ['at-least-once', 'work-queue', 'poison-queue'], limits: { eventsPerSec: 20_000 }, scores: { scalability: 3, reliability: 4, security: 4, dev: 5, cost: 5, ops: 5, maintainability: 5, growth: 3 }, summary: 'Simple, durable work queue (per storage account ~20k msg/s target).', tradeoffs: 'No pub/sub fan-out, no ordering guarantees, no replay; messages are deleted once processed.' },
  { id: 'azure-service-bus', name: 'Azure Service Bus (Premium)', slot: 'messaging', clouds: ['azure'], caps: ['at-least-once', 'work-queue', 'pubsub', 'dlq', 'poison-queue', 'fifo', 'transactions'], limits: { eventsPerSec: 40_000 }, scores: { scalability: 4, reliability: 5, security: 5, dev: 4, cost: 3, ops: 5, maintainability: 4, growth: 4 }, summary: 'Enterprise broker with topics, sessions (FIFO), dead-lettering and transactions.', tradeoffs: 'No log retention/replay; Premium tier cost floor.' },
  { id: 'azure-event-hubs', name: 'Azure Event Hubs (Kafka API)', slot: 'messaging', clouds: ['azure'], caps: ['at-least-once', 'pubsub', 'replay', 'retention', 'partition-order', 'kafka-api'], limits: { eventsPerSec: 1_000_000 }, scores: { scalability: 5, reliability: 5, security: 4, dev: 3, cost: 3, ops: 4, maintainability: 4, growth: 5 }, expertise: ['kafka'], summary: 'Partitioned event log with configurable retention, consumer-group offsets and a Kafka-compatible endpoint.', tradeoffs: 'Consumers manage checkpoints; no per-message dead-lettering (implemented in consumers).' },
  { id: 'kafka', name: 'Apache Kafka (Confluent Cloud)', slot: 'messaging', clouds: ['any'], caps: ['at-least-once', 'pubsub', 'replay', 'retention', 'partition-order', 'kafka-api', 'exactly-once-stream', 'dlq'], limits: { eventsPerSec: 2_000_000 }, scores: { scalability: 5, reliability: 5, security: 4, dev: 2, cost: 2, ops: 3, maintainability: 3, growth: 5 }, expertise: ['kafka'], summary: 'Distributed commit log with replay, partition ordering and transactional producers.', tradeoffs: 'Highest operational and cognitive overhead; separate vendor contract; cost floor for dedicated clusters.' },
  { id: 'aws-sqs', name: 'Amazon SQS', slot: 'messaging', clouds: ['aws'], caps: ['at-least-once', 'work-queue', 'dlq', 'poison-queue', 'fifo'], limits: { eventsPerSec: 100_000 }, scores: { scalability: 5, reliability: 5, security: 4, dev: 5, cost: 5, ops: 5, maintainability: 5, growth: 4 }, summary: 'Fully managed work queue with DLQ redrive.', tradeoffs: 'No pub/sub fan-out on its own; no replay.' },
  { id: 'aws-eventbridge', name: 'Amazon EventBridge + SQS', slot: 'messaging', clouds: ['aws'], caps: ['at-least-once', 'pubsub', 'work-queue', 'dlq', 'poison-queue', 'archive-replay', 'replay', 'schema-registry'], limits: { eventsPerSec: 10_000 }, scores: { scalability: 4, reliability: 5, security: 4, dev: 4, cost: 4, ops: 5, maintainability: 4, growth: 4 }, summary: 'Serverless event bus with rule-based routing to SQS consumer queues, DLQs, and archive/replay.', tradeoffs: 'Default per-account put quota needs a raise for very high rates; no strict ordering.' },
  { id: 'aws-msk', name: 'Amazon MSK (Kafka)', slot: 'messaging', clouds: ['aws'], caps: ['at-least-once', 'pubsub', 'replay', 'retention', 'partition-order', 'kafka-api', 'exactly-once-stream'], limits: { eventsPerSec: 1_000_000 }, scores: { scalability: 5, reliability: 4, security: 4, dev: 2, cost: 2, ops: 3, maintainability: 3, growth: 5 }, expertise: ['kafka'], summary: 'Managed Kafka.', tradeoffs: 'Broker sizing, partition management and client tuning remain with the team.' },
  { id: 'aws-kinesis', name: 'Amazon Kinesis Data Streams', slot: 'messaging', clouds: ['aws'], caps: ['at-least-once', 'pubsub', 'replay', 'retention', 'partition-order'], limits: { eventsPerSec: 500_000 }, scores: { scalability: 5, reliability: 5, security: 4, dev: 3, cost: 3, ops: 4, maintainability: 4, growth: 4 }, summary: 'Managed partitioned stream with retention.', tradeoffs: 'Shard management; no per-message DLQ.' },
  { id: 'gcp-pubsub', name: 'Google Pub/Sub', slot: 'messaging', clouds: ['gcp'], caps: ['at-least-once', 'pubsub', 'work-queue', 'dlq', 'replay', 'fifo'], limits: { eventsPerSec: 1_000_000 }, scores: { scalability: 5, reliability: 5, security: 4, dev: 4, cost: 4, ops: 5, maintainability: 4, growth: 5 }, summary: 'Global pub/sub with seek-based replay and dead-letter topics.', tradeoffs: 'Ordering only with ordering keys.' },

  // ── Real-time delivery ──
  { id: 'azure-web-pubsub', name: 'Azure Web PubSub', slot: 'realtime', clouds: ['azure'], caps: ['websocket', 'managed-connections', 'groups'], limits: { connections: 1_000_000 }, scores: { scalability: 4, reliability: 4, security: 4, dev: 5, cost: 2, ops: 5, maintainability: 4, growth: 4 }, summary: 'Managed WebSocket service; billed per 1,000-connection unit.', tradeoffs: 'Per-connection pricing dominates cost at millions of connections.' },
  { id: 'aws-apigw-websocket', name: 'API Gateway WebSocket APIs', slot: 'realtime', clouds: ['aws'], caps: ['websocket', 'managed-connections'], limits: { connections: 500_000 }, scores: { scalability: 4, reliability: 4, security: 4, dev: 4, cost: 2, ops: 5, maintainability: 3, growth: 3 }, summary: 'Managed WebSocket endpoints integrated with Lambda.', tradeoffs: 'Per-message and connection-minute pricing; fan-out requires per-connection posts.' },
  { id: 'ws-gateway', name: 'Self-hosted WebSocket gateway (on compute tier, Redis backplane)', slot: 'realtime', clouds: ['any'], caps: ['websocket', 'groups'], limits: { connections: 10_000_000 }, scores: { scalability: 5, reliability: 4, security: 4, dev: 3, cost: 5, ops: 3, maintainability: 3, growth: 5 }, summary: 'Stateless gateway processes holding connections, routing via Redis pub/sub.', tradeoffs: 'Team owns connection draining, backpressure and reconnect storms.' },

  // ── Search ──
  { id: 'db-native-search', name: 'Primary database indexes', slot: 'search', clouds: ['any'], caps: ['exact-lookup'], scores: { scalability: 3, reliability: 5, security: 5, dev: 5, cost: 5, ops: 5, maintainability: 5, growth: 3 }, summary: 'B-tree/GIN indexes in the primary store.', tradeoffs: 'Not suited to relevance-ranked full-text search over very large corpora.' },
  { id: 'azure-ai-search', name: 'Azure AI Search', slot: 'search', clouds: ['azure'], caps: ['fulltext', 'exact-lookup', 'filters'], scores: { scalability: 4, reliability: 4, security: 4, dev: 4, cost: 3, ops: 5, maintainability: 4, growth: 4 }, summary: 'Managed full-text search with security trimming filters.', tradeoffs: 'Index-size based partitions; eventual consistency with source.' },
  { id: 'opensearch', name: 'Managed OpenSearch', slot: 'search', clouds: ['any'], caps: ['fulltext', 'exact-lookup', 'filters'], scores: { scalability: 5, reliability: 4, security: 4, dev: 3, cost: 3, ops: 3, maintainability: 3, growth: 5 }, summary: 'Distributed search engine.', tradeoffs: 'Shard and index lifecycle management.' },

  // ── Object storage / edge ──
  { id: 'azure-blob', name: 'Azure Blob Storage', slot: 'objectStore', clouds: ['azure'], caps: ['objects', 'immutability', 'lifecycle', 'geo-redundant'], scores: { scalability: 5, reliability: 5, security: 4, dev: 5, cost: 5, ops: 5, maintainability: 5, growth: 5 }, summary: 'Object storage with lifecycle tiers and immutability policies.', tradeoffs: 'Egress cost.' },
  { id: 'aws-s3', name: 'Amazon S3', slot: 'objectStore', clouds: ['aws'], caps: ['objects', 'immutability', 'lifecycle', 'geo-redundant'], scores: { scalability: 5, reliability: 5, security: 4, dev: 5, cost: 5, ops: 5, maintainability: 5, growth: 5 }, summary: 'Object storage with Object Lock and lifecycle policies.', tradeoffs: 'Egress cost.' },
  { id: 'gcs', name: 'Google Cloud Storage', slot: 'objectStore', clouds: ['gcp'], caps: ['objects', 'immutability', 'lifecycle', 'geo-redundant'], scores: { scalability: 5, reliability: 5, security: 4, dev: 5, cost: 5, ops: 5, maintainability: 5, growth: 5 }, summary: 'Object storage.', tradeoffs: 'Egress cost.' },
  { id: 'azure-front-door', name: 'Azure Front Door + WAF', slot: 'cdn', clouds: ['azure'], caps: ['cdn', 'waf', 'global-lb'], scores: { scalability: 5, reliability: 5, security: 5, dev: 4, cost: 3, ops: 5, maintainability: 4, growth: 5 }, summary: 'Global edge, CDN, WAF and regional failover routing.', tradeoffs: 'Per-request and egress pricing.' },
  { id: 'aws-cloudfront', name: 'Amazon CloudFront + AWS WAF', slot: 'cdn', clouds: ['aws'], caps: ['cdn', 'waf', 'global-lb'], scores: { scalability: 5, reliability: 5, security: 5, dev: 4, cost: 4, ops: 5, maintainability: 4, growth: 5 }, summary: 'Edge CDN and WAF.', tradeoffs: 'Egress pricing.' },
  { id: 'gcp-cloud-cdn', name: 'Cloud Load Balancing + Cloud CDN + Armor', slot: 'cdn', clouds: ['gcp'], caps: ['cdn', 'waf', 'global-lb'], scores: { scalability: 5, reliability: 5, security: 5, dev: 4, cost: 4, ops: 5, maintainability: 4, growth: 5 }, summary: 'Global LB, CDN and WAF.', tradeoffs: 'Egress pricing.' },

  // ── Identity / secrets ──
  { id: 'existing-oidc', name: 'Existing OIDC identity provider', slot: 'identity', clouds: ['any'], caps: ['oidc'], scores: { scalability: 4, reliability: 4, security: 4, dev: 5, cost: 5, ops: 5, maintainability: 5, growth: 4 }, expertise: ['sso'], summary: 'Reuse the organisation’s identity provider via OpenID Connect.', tradeoffs: 'Availability coupled to the existing IdP.' },
  { id: 'okta', name: 'Okta (workforce SSO)', slot: 'identity', clouds: ['any'], caps: ['oidc', 'saml', 'rbac'], scores: { scalability: 4, reliability: 5, security: 5, dev: 5, cost: 4, ops: 5, maintainability: 5, growth: 4 }, expertise: ['okta'], summary: 'Corporate SSO with group-based RBAC claims.', tradeoffs: 'Licensing per user.' },
  { id: 'entra-external-id', name: 'Microsoft Entra External ID', slot: 'identity', clouds: ['azure'], caps: ['oidc'], scores: { scalability: 5, reliability: 5, security: 5, dev: 4, cost: 4, ops: 5, maintainability: 4, growth: 4 }, summary: 'Customer identity (CIAM).', tradeoffs: 'Migration of existing accounts.' },
  { id: 'aws-cognito', name: 'Amazon Cognito', slot: 'identity', clouds: ['aws'], caps: ['oidc'], scores: { scalability: 5, reliability: 4, security: 4, dev: 4, cost: 4, ops: 5, maintainability: 3, growth: 4 }, summary: 'Customer identity pools.', tradeoffs: 'Limited customisation.' },
  { id: 'azure-key-vault', name: 'Azure Key Vault', slot: 'secrets', clouds: ['azure'], caps: ['secrets', 'kms'], scores: { scalability: 4, reliability: 5, security: 5, dev: 5, cost: 5, ops: 5, maintainability: 5, growth: 4 }, summary: 'Secrets, keys and certificates with managed identity access.', tradeoffs: 'Throttling limits per vault.' },
  { id: 'aws-secrets-manager', name: 'AWS Secrets Manager + KMS', slot: 'secrets', clouds: ['aws'], caps: ['secrets', 'kms', 'rotation'], scores: { scalability: 4, reliability: 5, security: 5, dev: 5, cost: 4, ops: 5, maintainability: 5, growth: 4 }, summary: 'Secret storage with rotation and KMS envelope encryption.', tradeoffs: 'Per-secret pricing.' },
  { id: 'gcp-secret-manager', name: 'Google Secret Manager + Cloud KMS', slot: 'secrets', clouds: ['gcp'], caps: ['secrets', 'kms'], scores: { scalability: 4, reliability: 5, security: 5, dev: 5, cost: 5, ops: 5, maintainability: 5, growth: 4 }, summary: 'Secrets and keys.', tradeoffs: '—' },

  // ── Engineering platform ──
  { id: 'bitbucket', name: 'Bitbucket Cloud', slot: 'scm', clouds: ['any'], caps: ['git', 'pr-policy', 'codeowners'], scores: { scalability: 4, reliability: 4, security: 4, dev: 5, cost: 4, ops: 5, maintainability: 5, growth: 4 }, expertise: ['bitbucket'], summary: 'Git hosting integrated with Jira.', tradeoffs: '—' },
  { id: 'github', name: 'GitHub', slot: 'scm', clouds: ['any'], caps: ['git', 'pr-policy', 'codeowners'], scores: { scalability: 4, reliability: 4, security: 4, dev: 5, cost: 4, ops: 5, maintainability: 5, growth: 4 }, expertise: ['github', 'github-actions'], summary: 'Git hosting.', tradeoffs: '—' },
  { id: 'gitlab', name: 'GitLab', slot: 'scm', clouds: ['any'], caps: ['git', 'pr-policy', 'codeowners'], scores: { scalability: 4, reliability: 4, security: 4, dev: 4, cost: 4, ops: 4, maintainability: 4, growth: 4 }, expertise: ['gitlab'], summary: 'Git hosting.', tradeoffs: '—' },
  { id: 'jenkins', name: 'Jenkins', slot: 'ci', clouds: ['any'], caps: ['pipelines', 'self-hosted', 'approvals'], scores: { scalability: 4, reliability: 3, security: 3, dev: 3, cost: 4, ops: 2, maintainability: 3, growth: 4 }, expertise: ['jenkins'], summary: 'Self-hosted automation server with declarative pipelines and shared libraries.', tradeoffs: 'Controller/agent patching, plugin management and credentials hygiene are owned by the team.' },
  { id: 'github-actions', name: 'GitHub Actions', slot: 'ci', clouds: ['any'], caps: ['pipelines', 'oidc-cloud-auth', 'approvals'], scores: { scalability: 4, reliability: 4, security: 4, dev: 5, cost: 4, ops: 5, maintainability: 4, growth: 4 }, expertise: ['github-actions'], summary: 'Hosted CI/CD with environments, required reviewers and OIDC federation to clouds.', tradeoffs: 'Coupled to GitHub hosting.' },
  { id: 'bitbucket-pipelines', name: 'Bitbucket Pipelines', slot: 'ci', clouds: ['any'], caps: ['pipelines', 'oidc-cloud-auth', 'approvals'], scores: { scalability: 4, reliability: 4, security: 4, dev: 5, cost: 4, ops: 5, maintainability: 4, growth: 4 }, summary: 'Hosted CI/CD with deployment environments and Jira deployment tracking.', tradeoffs: 'Coupled to Bitbucket hosting.' },
  { id: 'gitlab-ci', name: 'GitLab CI', slot: 'ci', clouds: ['any'], caps: ['pipelines', 'approvals'], scores: { scalability: 4, reliability: 4, security: 4, dev: 4, cost: 4, ops: 4, maintainability: 4, growth: 4 }, expertise: ['gitlab'], summary: 'GitLab-native CI/CD.', tradeoffs: '—' },
  { id: 'terraform', name: 'Terraform', slot: 'iac', clouds: ['any'], caps: ['iac', 'multi-cloud', 'remote-state'], scores: { scalability: 5, reliability: 4, security: 4, dev: 4, cost: 5, ops: 4, maintainability: 5, growth: 5 }, expertise: ['terraform'], summary: 'Declarative multi-cloud IaC with remote state and modules.', tradeoffs: 'State management discipline and provider version pinning.' },
  { id: 'bicep', name: 'Bicep', slot: 'iac', clouds: ['azure'], caps: ['iac'], scores: { scalability: 4, reliability: 4, security: 4, dev: 4, cost: 5, ops: 5, maintainability: 4, growth: 3 }, expertise: ['bicep'], summary: 'Azure-native IaC.', tradeoffs: 'Azure-only; no state file for drift detection beyond what-if.' },
  { id: 'cloudformation', name: 'AWS CloudFormation / CDK', slot: 'iac', clouds: ['aws'], caps: ['iac'], scores: { scalability: 4, reliability: 4, security: 4, dev: 4, cost: 5, ops: 5, maintainability: 4, growth: 3 }, summary: 'AWS-native IaC.', tradeoffs: 'AWS-only.' },
  { id: 'datadog', name: 'Datadog', slot: 'observability', clouds: ['any'], caps: ['logs', 'metrics', 'apm', 'tracing', 'slo', 'dashboards', 'synthetics'], scores: { scalability: 5, reliability: 5, security: 4, dev: 5, cost: 2, ops: 5, maintainability: 5, growth: 5 }, expertise: ['datadog'], summary: 'Unified logs, metrics, APM, SLOs and synthetics.', tradeoffs: 'Ingest- and host-based pricing needs active cost governance.' },
  { id: 'grafana-cloud', name: 'Grafana Cloud (Loki, Mimir, Tempo)', slot: 'observability', clouds: ['any'], caps: ['logs', 'metrics', 'tracing', 'slo', 'dashboards', 'alerting'], scores: { scalability: 5, reliability: 4, security: 4, dev: 4, cost: 4, ops: 4, maintainability: 4, growth: 5 }, expertise: ['grafana'], summary: 'Managed OSS observability stack with OpenTelemetry ingestion.', tradeoffs: 'More assembly than an all-in-one APM.' },
  { id: 'azure-monitor', name: 'Azure Monitor + Application Insights', slot: 'observability', clouds: ['azure'], caps: ['logs', 'metrics', 'apm', 'tracing', 'dashboards'], scores: { scalability: 4, reliability: 4, security: 4, dev: 4, cost: 3, ops: 5, maintainability: 4, growth: 3 }, summary: 'Azure-native telemetry.', tradeoffs: 'Log Analytics ingest costs; weaker cross-cloud story.' },
  { id: 'cloudwatch', name: 'Amazon CloudWatch + X-Ray', slot: 'observability', clouds: ['aws'], caps: ['logs', 'metrics', 'tracing', 'dashboards'], scores: { scalability: 4, reliability: 4, security: 4, dev: 4, cost: 3, ops: 5, maintainability: 3, growth: 3 }, summary: 'AWS-native telemetry.', tradeoffs: 'Fragmented UX across services.' },
  { id: 'grafana', name: 'Grafana dashboards', slot: 'dashboards', clouds: ['any'], caps: ['dashboards'], scores: { scalability: 5, reliability: 4, security: 4, dev: 4, cost: 4, ops: 4, maintainability: 4, growth: 5 }, expertise: ['grafana'], summary: 'Dashboards as code.', tradeoffs: '—' },
  { id: 'datadog-dashboards', name: 'Datadog dashboards', slot: 'dashboards', clouds: ['any'], caps: ['dashboards'], scores: { scalability: 5, reliability: 5, security: 4, dev: 5, cost: 3, ops: 5, maintainability: 4, growth: 4 }, expertise: ['datadog'], summary: 'Dashboards and notebooks.', tradeoffs: '—' },
  { id: 'opentelemetry', name: 'OpenTelemetry SDK + Collector', slot: 'tracing', clouds: ['any'], caps: ['tracing', 'vendor-neutral'], scores: { scalability: 5, reliability: 4, security: 4, dev: 4, cost: 5, ops: 4, maintainability: 5, growth: 5 }, summary: 'Vendor-neutral traces, metrics and logs instrumentation.', tradeoffs: 'Collector operations.' },
  { id: 'pagerduty', name: 'PagerDuty', slot: 'incident', clouds: ['any'], caps: ['on-call', 'escalation', 'incident-response'], scores: { scalability: 5, reliability: 5, security: 4, dev: 5, cost: 3, ops: 5, maintainability: 5, growth: 5 }, expertise: ['pagerduty'], summary: 'On-call scheduling, escalation and incident response.', tradeoffs: 'Per-user licensing.' },
  { id: 'opsgenie', name: 'Jira Service Management (Opsgenie capabilities)', slot: 'incident', clouds: ['any'], caps: ['on-call', 'escalation', 'incident-response'], scores: { scalability: 4, reliability: 4, security: 4, dev: 5, cost: 4, ops: 5, maintainability: 4, growth: 4 }, expertise: ['opsgenie'], summary: 'On-call and alerting integrated with Jira Service Management.', tradeoffs: '—' },
  { id: 'servicenow', name: 'ServiceNow ITSM', slot: 'itsm', clouds: ['any'], caps: ['change-management', 'incident-records', 'cmdb'], scores: { scalability: 5, reliability: 5, security: 5, dev: 3, cost: 2, ops: 4, maintainability: 4, growth: 4 }, expertise: ['servicenow'], summary: 'Enterprise change, incident and CMDB records.', tradeoffs: 'Integration effort; process overhead.' },
  { id: 'jsm', name: 'Jira Service Management', slot: 'itsm', clouds: ['any'], caps: ['change-management', 'incident-records'], scores: { scalability: 4, reliability: 4, security: 4, dev: 5, cost: 4, ops: 5, maintainability: 5, growth: 4 }, summary: 'ITSM integrated with Jira and Bitbucket deployments.', tradeoffs: '—' },
];

export const TECH = new Map(CATALOG.map((t) => [t.id, t]));

export function techName(id: string | null | undefined): string {
  if (!id) return '—';
  return TECH.get(id)?.name ?? id;
}

/** Map free-text technology names from conversation to catalog IDs. */
export const TECH_ALIASES: [RegExp, string][] = [
  [/\b(azure )?storage queues?\b/i, 'azure-storage-queue'],
  [/\bservice bus\b/i, 'azure-service-bus'],
  [/\bevent ?hubs?\b/i, 'azure-event-hubs'],
  [/\b(msk|managed kafka on aws)\b/i, 'aws-msk'],
  [/\b(apache )?kafka\b|\bconfluent\b/i, 'kafka'],
  [/\bsqs\b/i, 'aws-sqs'],
  [/\beventbridge\b/i, 'aws-eventbridge'],
  [/\bkinesis\b/i, 'aws-kinesis'],
  [/\bpub\/?sub\b(?! ?web)/i, 'gcp-pubsub'],
  [/\b(aks|azure kubernetes)\b/i, 'aks'],
  [/\b(eks|amazon kubernetes)\b/i, 'aws-eks'],
  [/\bgke\b/i, 'gke'],
  [/\bcontainer apps\b/i, 'azure-container-apps'],
  [/\bapp service\b/i, 'azure-app-service'],
  [/\b(azure )?functions\b/i, 'azure-functions'],
  [/\b(ecs|fargate)\b/i, 'aws-ecs-fargate'],
  [/\blambda\b/i, 'aws-lambda'],
  [/\bcloud run\b/i, 'gcp-cloud-run'],
  [/\bcosmos ?db for postgres|citus\b/i, 'cosmos-postgres'],
  [/\bcosmos ?db\b|\bcosmos\b/i, 'cosmos-db'],
  [/\baurora\b/i, 'aws-aurora-postgres'],
  [/\bdynamo ?db\b/i, 'aws-dynamodb'],
  [/\bcockroach(db)?\b/i, 'cockroachdb'],
  [/\bspanner\b/i, 'gcp-spanner'],
  [/\b(rds)\b/i, 'aws-rds-postgres'],
  [/\b(postgres(ql)?)\b/i, '@postgres'],
  [/\b(redis|valkey|elasticache)\b/i, '@cache'],
  [/\bweb ?pubsub\b|\bsignalr\b/i, 'azure-web-pubsub'],
  [/\b(api gateway websocket)\b/i, 'aws-apigw-websocket'],
  [/\b(self[- ]hosted|own) (websocket )?gateway\b/i, 'ws-gateway'],
  [/\b(ai search|cognitive search)\b/i, 'azure-ai-search'],
  [/\b(open ?search|elastic ?search)\b/i, 'opensearch'],
  [/\bjenkins\b/i, 'jenkins'],
  [/\bgithub actions\b/i, 'github-actions'],
  [/\bbitbucket pipelines\b/i, 'bitbucket-pipelines'],
  [/\bgitlab ci\b/i, 'gitlab-ci'],
  [/\bbitbucket\b/i, 'bitbucket'],
  [/\bgithub\b/i, 'github'],
  [/\bgitlab\b/i, 'gitlab'],
  [/\bterraform\b/i, 'terraform'],
  [/\bbicep\b/i, 'bicep'],
  [/\b(cloudformation|cdk)\b/i, 'cloudformation'],
  [/\bdatadog dashboards?\b/i, 'datadog-dashboards'],
  [/\bdatadog\b/i, 'datadog'],
  [/\bgrafana dashboards?\b/i, 'grafana'],
  [/\bgrafana( cloud)?\b/i, 'grafana-cloud'],
  [/\b(azure monitor|app(lication)? insights)\b/i, 'azure-monitor'],
  [/\bcloudwatch\b/i, 'cloudwatch'],
  [/\bpagerduty\b/i, 'pagerduty'],
  [/\bopsgenie\b/i, 'opsgenie'],
  [/\bservicenow\b/i, 'servicenow'],
  [/\bjira service management\b|\bjsm\b/i, 'jsm'],
  [/\bopentelemetry|otel\b/i, 'opentelemetry'],
];

export function resolveTech(text: string, cloud: Cloud): { id: string; slot: StackSlot }[] {
  const out: { id: string; slot: StackSlot }[] = [];
  let rest = text;
  for (const [re, id] of TECH_ALIASES) {
    if (!re.test(rest)) continue;
    rest = rest.replace(re, ' ');
    let resolved = id;
    if (id === '@postgres') resolved = cloud === 'azure' ? 'azure-postgres-flex' : cloud === 'aws' ? 'aws-aurora-postgres' : 'gcp-cloud-sql-postgres';
    if (id === '@cache') resolved = cloud === 'azure' ? 'azure-redis' : cloud === 'aws' ? 'aws-elasticache' : 'gcp-memorystore';
    const t = TECH.get(resolved);
    if (t) out.push({ id: t.id, slot: t.slot });
  }
  return out;
}

export function availableOn(t: Tech, cloud: Cloud): boolean {
  return t.clouds.includes('any') || t.clouds.includes(cloud);
}

export const SLOT_LABEL: Record<StackSlot, string> = {
  compute: 'Compute platform',
  primaryDb: 'Primary database',
  cache: 'Cache / ephemeral state',
  messaging: 'Asynchronous messaging',
  realtime: 'Real-time delivery',
  search: 'Search',
  objectStore: 'Object storage',
  cdn: 'Edge, CDN & WAF',
  identity: 'Identity',
  secrets: 'Secrets & keys',
  scm: 'Source control',
  ci: 'CI/CD',
  iac: 'Infrastructure as code',
  observability: 'Observability platform',
  dashboards: 'Dashboards',
  tracing: 'Tracing instrumentation',
  incident: 'Incident management',
  itsm: 'ITSM / change management',
};
