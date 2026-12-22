import { AZURE_ICONS } from './azureIcons';
import { VENDOR_ICONS } from './vendorIcons';

/**
 * Service-icon registry. Maps a component's structured technology metadata (technology, hosting, kind) to an icon,
 * generically, for any architecture. Icons are bundled locally (no CDN):
 *  - AWS, Google Cloud and technology logos: SVG Logos (CC0-1.0), copied by scripts/build-icon-assets.mjs;
 *  - Azure service glyphs and the generic component icons: original artwork drawn for TraceForge (below).
 * Unrecognized technologies fall back to a consistent generic icon chosen by component kind.
 */

export type CloudKey = 'aws' | 'azure' | 'gcp' | 'on-prem' | 'multi' | 'other';
export interface IconComponent {
  technology?: string | null;
  hosting?: string | null;
  kind?: string | null;
  name?: string | null;
}
export interface IconDef {
  viewBox: string;
  body: string;
  /** Optional vendor logo drawn at the lower-right of the glyph (e.g. the PostgreSQL elephant on a managed database). */
  overlay?: string;
  /** Where the overlay sits: lower-right badge (default) or centred on the glyph. */
  overlayMode?: 'corner' | 'center';
}
export interface ResolvedIcon {
  key: string;
  label: string;
  /** Artwork origin: Microsoft's official Azure icons, SVG Logos (CC0) or TraceForge's own drawings. */
  source: 'microsoft' | 'svg-logos' | 'traceforge';
  /** Which rule matched: a named service/technology, or the generic fallback for the component kind. */
  match: 'service' | 'technology' | 'kind';
}

// ───────── Original glyphs (48×48) ─────────
const AZ = '#0078D4';
const AZ_L = '#50E6FF';
const AMBER = '#FFB900';
const SL = '#5B6678';
const SL_L = '#A9B3C2';
const SL_D = '#3F4857';

const cloudPath = 'M13 37h23a8 8 0 0 0 1.5-15.9A11 11 0 0 0 16.4 19.3 9 9 0 0 0 13 37z';
const cylinder = (fill: string, top: string) => `<path fill="${fill}" d="M8 11v26c0 3.3 7.2 6 16 6s16-2.7 16-6V11z"/><ellipse cx="24" cy="11" rx="16" ry="6" fill="${top}"/>`;
const cube = (top: string, left: string, right: string) => `<path fill="${top}" d="M24 4l17 8.5L24 21 7 12.5z"/><path fill="${left}" d="M7 12.5L24 21v23L7 35.5z"/><path fill="${right}" d="M41 12.5L24 21v23l17-8.5z"/>`;
const tile = (fill: string) => `<rect x="4" y="4" width="40" height="40" rx="8" fill="${fill}"/>`;
const gear = (fill: string) =>
  `<g fill="${fill}">${[0, 45, 90, 135].map((a) => `<rect x="21" y="5" width="6" height="38" rx="1.5" transform="rotate(${a} 24 24)"/>`).join('')}<circle cx="24" cy="24" r="13"/></g><circle cx="24" cy="24" r="5.5" fill="#fff"/>`;

const G = (body: string, overlay?: string, overlayMode?: IconDef['overlayMode']): IconDef => ({ viewBox: '0 0 48 48', body, overlay, overlayMode });

export const GLYPHS: Record<string, IconDef> = {
  // Microsoft Azure services (original artwork in Azure colours)
  // Microsoft Entra ID is not in the Azure architecture icon pack (it ships in a separate Entra set): TraceForge drawing.
  'azure-entra-id': G(`<path fill="${AZ}" d="M24 4l20 26-20 14L4 30z"/><path fill="${AZ_L}" opacity=".5" d="M24 4v40L4 30z"/><circle cx="24" cy="21" r="5" fill="#fff"/><path fill="#fff" d="M15.5 33.5c1.5-4.8 4.8-7.3 8.5-7.3s7 2.5 8.5 7.3L24 39.5z"/>`),
  // Generic component icons (by kind)
  'generic-service': G(cube(SL_L, SL, SL_D)),
  'generic-worker': G(gear(SL)),
  'generic-database': G(cylinder(SL, SL_L)),
  'generic-cache': G(`${cylinder(SL, SL_L)}<path fill="${AMBER}" d="M26 19l-7 11h5l-2 9 8-12h-5l3-8z"/>`),
  'generic-queue': G(`<rect x="3" y="12" width="42" height="24" rx="5" fill="${SL}"/><rect x="8" y="17" width="9" height="14" rx="1.6" fill="#fff"/><rect x="19.5" y="17" width="9" height="14" rx="1.6" fill="${SL_L}"/><rect x="31" y="17" width="9" height="14" rx="1.6" fill="#fff"/>`),
  'generic-stream': G(`${tile(SL)}<g fill="none" stroke="#fff" stroke-width="2.6" stroke-linecap="round"><path d="M11 16c4-3 8 3 13 0s9-3 13 0"/><path stroke="${SL_L}" d="M11 24c4-3 8 3 13 0s9-3 13 0"/><path d="M11 32c4-3 8 3 13 0s9-3 13 0"/></g>`),
  'generic-storage': G(`<rect x="5" y="9" width="38" height="9" rx="2.5" fill="${SL_D}"/><rect x="8" y="18" width="32" height="22" rx="2.5" fill="${SL}"/><rect x="19" y="23" width="10" height="3.5" rx="1.5" fill="#fff"/>`),
  'generic-search': G(`<circle cx="21" cy="21" r="12" fill="none" stroke="${SL}" stroke-width="5"/><path stroke="${SL}" stroke-width="6" stroke-linecap="round" d="M30 30l11 11"/>`),
  'generic-identity': G(`<path fill="${SL}" d="M24 4l17 6v12c0 10.5-7.3 18.5-17 22C14.3 40.5 7 32.5 7 22V10z"/><circle cx="24" cy="19" r="5" fill="#fff"/><path fill="#fff" d="M15.5 33c1.5-4.6 4.8-7 8.5-7s7 2.4 8.5 7z"/>`),
  'generic-observability': G(`${tile(SL)}<path fill="none" stroke="#fff" stroke-width="3" stroke-linecap="round" stroke-linejoin="round" d="M9 26h7l4-9 6 16 4-7h9"/>`),
  'generic-secrets': G(`<circle cx="17" cy="19" r="9" fill="none" stroke="${SL}" stroke-width="5"/><path stroke="${SL}" stroke-width="5" stroke-linecap="round" d="M23.5 25.5L39 41M32 34l4-4M36 38l4-4"/>`),
  'generic-gateway': G(`<path fill="${SL}" d="M24 3l18.2 10.5v21L24 45 5.8 34.5v-21z"/><path fill="none" stroke="#fff" stroke-width="2.8" stroke-linecap="round" stroke-linejoin="round" d="M14 20h18m-4-4l4 4-4 4M34 29H16m4-4l-4 4 4 4"/>`),
  'generic-edge': G(`<circle cx="24" cy="24" r="19" fill="${SL}"/><path stroke="${SL_L}" stroke-width="2" fill="none" d="M5 24h38M24 5c-7.5 6-7.5 32 0 38M24 5c7.5 6 7.5 32 0 38"/>`),
  'client-web': G(`<rect x="3" y="8" width="42" height="32" rx="5" fill="${SL}"/><rect x="3" y="8" width="42" height="8" rx="4" fill="${SL_D}"/><g fill="#fff"><circle cx="9" cy="12" r="1.5"/><circle cx="14" cy="12" r="1.5"/><circle cx="19" cy="12" r="1.5"/></g><rect x="9" y="21" width="30" height="14" rx="2" fill="#fff" opacity=".9"/>`),
  'client-mobile': G(`<rect x="13" y="3" width="22" height="42" rx="5" fill="${SL}"/><rect x="16" y="9" width="16" height="27" rx="1.5" fill="#fff"/><circle cx="24" cy="40.5" r="2" fill="#fff"/>`),
  'client-desktop': G(`<rect x="3" y="6" width="42" height="28" rx="4" fill="${SL}"/><rect x="7" y="10" width="34" height="20" rx="1.5" fill="#fff"/><path fill="${SL_D}" d="M19 34h10l2 6H17z"/><rect x="13" y="40" width="22" height="3" rx="1.5" fill="${SL_D}"/>`),
  'generic-external': G(`<path fill="${SL}" d="${cloudPath}"/><path fill="none" stroke="#fff" stroke-width="2.8" stroke-linecap="round" stroke-linejoin="round" d="M20 33l9-9m-7 0h7v7"/>`),
  'generic-component': G(`<rect x="10" y="7" width="32" height="34" rx="4" fill="${SL}"/><rect x="5" y="14" width="11" height="7" rx="1.8" fill="${SL_D}" stroke="#fff" stroke-width="1.6"/><rect x="5" y="27" width="11" height="7" rx="1.8" fill="${SL_D}" stroke="#fff" stroke-width="1.6"/><rect x="22" y="17" width="14" height="3" rx="1.5" fill="#fff"/><rect x="22" y="24" width="10" height="3" rx="1.5" fill="#fff" opacity=".75"/>`),
};

const LABELS: Record<string, string> = {
  'azure-functions': 'Azure Functions', 'azure-container-apps': 'Azure Container Apps', 'azure-api-management': 'Azure API Management',
  'azure-event-grid': 'Azure Event Grid', 'azure-event-hubs': 'Azure Event Hubs', 'azure-service-bus': 'Azure Service Bus',
  'azure-blob-storage': 'Azure Blob Storage', 'azure-postgresql': 'Azure Database for PostgreSQL', 'azure-mysql': 'Azure Database for MySQL',
  'azure-sql': 'Azure SQL Database', 'azure-cosmos-db': 'Azure Cosmos DB', 'azure-cache-redis': 'Azure Cache for Redis', 'azure-key-vault': 'Azure Key Vault',
  'azure-monitor': 'Azure Monitor', 'azure-entra-id': 'Microsoft Entra ID', 'azure-front-door': 'Azure Front Door / CDN', 'azure-app-gateway': 'Azure Application Gateway',
  'azure-app-service': 'Azure App Service', 'azure-static-web-apps': 'Azure Static Web Apps', 'azure-container-registry': 'Azure Container Registry',
  'azure-logic-apps': 'Azure Logic Apps', 'microsoft-azure': 'Microsoft Azure', kubernetes: 'Kubernetes',
  'azure-aks': 'Azure Kubernetes Service', 'azure-container-instances': 'Azure Container Instances', 'azure-storage-queue': 'Azure Queue Storage',
  'azure-table-storage': 'Azure Table Storage', 'azure-managed-redis': 'Azure Managed Redis', 'azure-app-insights': 'Application Insights',
  'azure-log-analytics': 'Log Analytics', 'azure-managed-identity': 'Managed identities', 'azure-vm': 'Azure Virtual Machines',
  'azure-vmss': 'Virtual Machine Scale Sets', 'azure-spring-apps': 'Azure Spring Apps', 'azure-waf': 'Azure Web Application Firewall',
  'azure-firewall': 'Azure Firewall', 'azure-load-balancer': 'Azure Load Balancer', 'azure-dns': 'Azure DNS', 'azure-traffic-manager': 'Azure Traffic Manager',
  'azure-vnet': 'Azure Virtual Network', 'azure-signalr': 'Azure SignalR Service', 'azure-notification-hubs': 'Azure Notification Hubs',
  'azure-communication-services': 'Azure Communication Services', 'azure-openai': 'Azure OpenAI', 'azure-ai-search': 'Azure AI Search',
  'azure-data-factory': 'Azure Data Factory', 'azure-databricks': 'Azure Databricks', 'azure-synapse': 'Azure Synapse Analytics',
  'azure-stream-analytics': 'Azure Stream Analytics', 'azure-data-explorer': 'Azure Data Explorer', 'azure-iot-hub': 'Azure IoT Hub', 'azure-devops': 'Azure DevOps',
  'generic-service': 'Service', 'generic-worker': 'Worker', 'generic-database': 'Database', 'generic-cache': 'Cache', 'generic-queue': 'Queue',
  'generic-stream': 'Event stream', 'generic-storage': 'Object storage', 'generic-search': 'Search', 'generic-identity': 'Identity',
  'generic-observability': 'Observability', 'generic-secrets': 'Secrets', 'generic-gateway': 'API gateway', 'generic-edge': 'Edge / CDN',
  'client-web': 'Web client', 'client-mobile': 'Mobile client', 'client-desktop': 'Desktop client', 'generic-external': 'External system',
  'generic-component': 'Component',
};

// ───────── Matching rules ─────────
type Tier = 'azure' | 'aws' | 'gcp' | 'tech';
interface Rule {
  icon: string;
  re: RegExp;
  tier: Tier;
  /** The name is generic outside its cloud (e.g. "API Gateway"): only match when the platform or text names that cloud. */
  contextual?: boolean;
}
const R = (tier: Tier, icon: string, re: RegExp, contextual?: boolean): Rule => ({ tier, icon, re, contextual });

const RULES: Rule[] = [
  // Azure
  R('azure', 'azure-functions', /\bazure functions?\b|\bfunction apps?\b|\bdurable functions\b/i),
  R('azure', 'azure-container-apps', /\b(azure )?container apps\b/i),
  R('azure', 'azure-container-instances', /\bcontainer instances?\b/i),
  R('azure', 'azure-container-instances', /\bACI\b/),
  R('azure', 'azure-api-management', /\b(azure )?api management\b|\bapim\b/i),
  R('azure', 'azure-event-grid', /\bevent grid\b/i),
  R('azure', 'azure-event-hubs', /\bevent hubs?\b/i),
  R('azure', 'azure-service-bus', /\bservice bus\b/i),
  R('azure', 'azure-storage-queue', /\bqueue storage\b|\bazure storage queues?\b/i),
  R('azure', 'azure-table-storage', /\btable storage\b/i),
  R('azure', 'azure-blob-storage', /\bblob storage\b|\bazure (storage|blob)\b|\bADLS\b|\bdata lake storage\b/i),
  R('azure', 'azure-postgresql', /\bazure (database for )?postgre(s|sql)\b|\bazure db for postgre/i),
  R('azure', 'azure-mysql', /\bazure (database for )?mysql\b/i),
  R('azure', 'azure-sql', /\bazure sql\b|\bsql database\b/i),
  R('azure', 'azure-cosmos-db', /\bcosmos ?db\b/i),
  R('azure', 'azure-managed-redis', /\bazure managed redis\b/i),
  R('azure', 'azure-cache-redis', /\bazure cache for redis\b/i),
  R('azure', 'azure-key-vault', /\bkey vault\b/i),
  R('azure', 'azure-app-insights', /\bapplication insights\b|\bapp insights\b/i),
  R('azure', 'azure-log-analytics', /\blog analytics\b/i),
  R('azure', 'azure-monitor', /\bazure monitor\b/i),
  R('azure', 'azure-managed-identity', /\bmanaged identit(y|ies)\b/i),
  R('azure', 'azure-entra-id', /\b(microsoft )?entra\b|\bazure (ad|active directory)\b|\bAAD B2C\b|\bazure ad b2c\b/i),
  R('azure', 'azure-aks', /\bAKS\b/),
  R('azure', 'azure-aks', /\bazure kubernetes service\b/i),
  R('azure', 'azure-vmss', /\b(vm|virtual machine) scale sets?\b|\bVMSS\b/i),
  R('azure', 'azure-vm', /\bazure (virtual machines?|vms?)\b/i),
  R('azure', 'azure-vm', /\bvirtual machines?\b/i, true),
  R('azure', 'azure-spring-apps', /\bspring apps\b/i),
  R('azure', 'azure-front-door', /\bfront door\b|\bazure cdn\b/i),
  R('azure', 'azure-app-gateway', /\bapplication gateway\b|\bapp gateway\b/i),
  R('azure', 'azure-waf', /\bweb application firewall\b/i, true),
  R('azure', 'azure-waf', /\bWAF\b/, true),
  R('azure', 'azure-firewall', /\bazure firewall\b/i),
  R('azure', 'azure-load-balancer', /\bload balancer\b/i, true),
  R('azure', 'azure-dns', /\bazure dns\b/i),
  R('azure', 'azure-traffic-manager', /\btraffic manager\b/i),
  R('azure', 'azure-vnet', /\bvirtual network\b|\bvnet\b/i, true),
  R('azure', 'azure-static-web-apps', /\bstatic web apps?\b/i),
  R('azure', 'azure-app-service', /\bapp service\b|\bweb apps? for containers\b/i),
  R('azure', 'azure-container-registry', /\bcontainer registry\b/i),
  R('azure', 'azure-container-registry', /\bACR\b/),
  R('azure', 'azure-logic-apps', /\blogic apps?\b/i),
  R('azure', 'azure-signalr', /\bsignalr\b/i),
  R('azure', 'azure-notification-hubs', /\bnotification hubs?\b/i),
  R('azure', 'azure-communication-services', /\bcommunication services\b/i),
  R('azure', 'azure-openai', /\bazure openai\b/i),
  R('azure', 'azure-ai-search', /\b(azure )?(ai|cognitive) search\b/i),
  R('azure', 'azure-data-factory', /\bdata factory\b/i),
  R('azure', 'azure-databricks', /\bdatabricks\b/i, true),
  R('azure', 'azure-synapse', /\bsynapse\b/i),
  R('azure', 'azure-stream-analytics', /\bstream analytics\b/i),
  R('azure', 'azure-data-explorer', /\bdata explorer\b|\bkusto\b/i),
  R('azure', 'azure-iot-hub', /\biot hub\b/i),
  R('azure', 'azure-devops', /\bazure devops\b|\bazure pipelines\b/i),
  R('azure', 'microsoft-azure', /\b(microsoft )?azure\b/i),
  // AWS
  R('aws', 'aws-lambda', /\blambda\b/i),
  R('aws', 'aws-s3', /\bS3\b/),
  R('aws', 'aws-s3', /\bsimple storage service\b/i),
  R('aws', 'aws-sqs', /\bSQS\b|\bsimple queue service\b/i),
  R('aws', 'aws-sns', /\bSNS\b|\bsimple notification service\b/i),
  R('aws', 'aws-ec2', /\bEC2\b/),
  R('aws', 'aws-fargate', /\bfargate\b/i),
  R('aws', 'aws-ecs', /\bECS\b|\belastic container service\b/i),
  R('aws', 'aws-eks', /\bEKS\b|\belastic kubernetes service\b/i),
  R('aws', 'aws-aurora', /\baurora\b/i),
  R('aws', 'aws-rds', /\bRDS\b/),
  R('aws', 'aws-rds', /\brelational database service\b/i),
  R('aws', 'aws-dynamodb', /\bdynamo ?db\b/i),
  R('aws', 'aws-api-gateway', /\bAPI Gateway\b/, true),
  R('aws', 'aws-eventbridge', /\bevent ?bridge\b/i),
  R('aws', 'aws-cloudwatch', /\bcloud ?watch\b/i),
  R('aws', 'aws-cloudfront', /\bcloud ?front\b/i),
  R('aws', 'aws-cognito', /\bcognito\b/i),
  R('aws', 'aws-elasticache', /\belasti ?cache\b|\bmemorydb\b/i),
  R('aws', 'aws-kinesis', /\bkinesis\b/i),
  R('aws', 'aws-msk', /\bMSK\b|\bmanaged streaming for (apache )?kafka\b/i),
  R('aws', 'aws-secrets-manager', /\bsecrets manager\b/i),
  R('aws', 'aws-kms', /\bKMS\b/),
  R('aws', 'aws-step-functions', /\bstep functions\b/i),
  R('aws', 'aws-route53', /\broute ?53\b/i),
  R('aws', 'aws-elb', /\b(ALB|NLB|ELB)\b/),
  R('aws', 'aws-elb', /\b(application|network|elastic) load balanc/i, true),
  R('aws', 'aws-open-search', /\bopensearch\b/i),
  R('aws', 'aws-waf', /\bWAF\b/, true),
  R('aws', 'aws-iam', /\bIAM\b/, true),
  R('aws', 'aws-xray', /\bx-ray\b/i),
  R('aws', 'aws-redshift', /\bredshift\b/i),
  R('aws', 'aws-mq', /\bamazon mq\b/i),
  R('aws', 'aws-ses', /\bSES\b/),
  R('aws', 'aws-ses', /\bsimple email service\b/i),
  R('aws', 'aws-glue', /\bglue\b/i, true),
  R('aws', 'aws-athena', /\bathena\b/i),
  R('aws', 'aws-documentdb', /\bdocument ?db\b/i),
  R('aws', 'aws-elastic-beanstalk', /\belastic beanstalk\b/i),
  R('aws', 'aws-appsync', /\bappsync\b/i),
  R('aws', 'aws-amplify', /\bamplify\b/i),
  R('aws', 'aws', /\bAWS\b|\bamazon web services\b/),
  // Google Cloud
  R('gcp', 'google-cloud-run', /\bcloud run\b/i),
  R('gcp', 'google-cloud-functions', /\bcloud functions\b/i),
  R('gcp', 'kubernetes', /\bGKE\b|\bgoogle kubernetes engine\b/i),
  R('gcp', 'google-cloud', /\bgoogle cloud\b|\bGCP\b|\bpub\/?sub\b|\bcloud sql\b|\bbigquery\b|\bfirestore\b|\bspanner\b|\bcloud storage\b|\bGCS\b|\bmemorystore\b/i),
  // Technologies
  R('tech', 'postgresql', /\bpostgre(s|sql)\b/i),
  R('tech', 'mysql-icon', /\bmysql\b|\bmariadb\b/i),
  R('tech', 'mongodb-icon', /\bmongo ?db\b/i),
  R('tech', 'cassandra', /\bcassandra\b|\bscylla/i),
  R('tech', 'redis', /\bredis\b|\bvalkey\b/i),
  R('tech', 'kafka-icon', /\bkafka\b|\bconfluent\b/i),
  R('tech', 'rabbitmq-icon', /\brabbit ?mq\b/i),
  R('tech', 'elasticsearch', /\belastic ?search\b|\belastic stack\b|\bELK\b/i),
  R('tech', 'snowflake-icon', /\bsnowflake\b/i),
  R('tech', 'stripe', /\bstripe\b/i),
  R('tech', 'kubernetes', /\bkubernetes\b|\bk8s\b|\bhelm\b|\bopenshift\b/i),
  R('tech', 'docker-icon', /\bdocker\b|\bcontainers?\b/i),
  R('tech', 'terraform-icon', /\bterraform\b|\bopentofu\b/i),
  R('tech', 'datadog-icon', /\bdatadog\b/i),
  R('tech', 'grafana', /\bgrafana\b/i),
  R('tech', 'prometheus', /\bprometheus\b/i),
  R('tech', 'opentelemetry-icon', /\bopen ?telemetry\b|\bOTel\b/i),
  R('tech', 'sentry-icon', /\bsentry\b/i),
  R('tech', 'jenkins', /\bjenkins\b/i),
  R('tech', 'bitbucket', /\bbitbucket\b/i),
  R('tech', 'github-actions', /\bgithub actions\b/i),
  R('tech', 'github-icon', /\bgithub\b/i),
  R('tech', 'gitlab-icon', /\bgitlab\b/i),
  R('tech', 'vault-icon', /\bhashicorp vault\b|\bvault\b/i),
  R('tech', 'okta-icon', /\bokta\b/i),
  R('tech', 'auth0-icon', /\bauth0\b/i),
  R('tech', 'cloudflare-icon', /\bcloudflare\b/i),
  R('tech', 'nginx', /\bnginx\b/i),
  R('tech', 'react', /\breact\b|\bnext\.?js\b/i),
  R('tech', 'spring-icon', /\bspring( boot)?\b/i),
  R('tech', 'nodejs-icon', /\bnode(\.?js)?\b|\bnestjs\b|\bexpress\b/i),
  R('tech', 'python', /\bpython\b|\bdjango\b|\bfastapi\b|\bflask\b/i),
  R('tech', 'kotlin-icon', /\bkotlin\b/i),
  R('tech', 'java', /\bjava\b/i),
];

const CLIENT_RULES: [RegExp, string][] = [
  [/\b(android|ios|iphone|mobile|swift|flutter|react native)\b/i, 'client-mobile'],
  [/\b(desktop|pos|point[- ]of[- ]sale|kiosk|electron|windows app|mac app)\b/i, 'client-desktop'],
];

const KIND_FALLBACK: Record<string, string> = {
  client: 'client-web', edge: 'generic-edge', gateway: 'generic-gateway', service: 'generic-service', worker: 'generic-worker',
  datastore: 'generic-database', cache: 'generic-cache', queue: 'generic-queue', stream: 'generic-stream', storage: 'generic-storage',
  search: 'generic-search', identity: 'generic-identity', observability: 'generic-observability', secrets: 'generic-secrets',
  external: 'generic-external', other: 'generic-component',
};

const PROVIDER_WORD: Record<'azure' | 'aws' | 'gcp', RegExp> = { azure: /\bazure\b|\bmicrosoft\b/i, aws: /\baws\b|\bamazon\b/i, gcp: /\bgoogle\b|\bgcp\b/i };

function bestMatch(text: string, cloud: CloudKey | undefined): Rule | null {
  if (!text.trim()) return null;
  const rank = (t: Tier) => (t === 'tech' ? 2 : t === cloud ? 0 : 1);
  let best: { rule: Rule; tier: number; idx: number } | null = null;
  for (const rule of RULES) {
    const m = rule.re.exec(text);
    if (!m) continue;
    if (rule.contextual && rule.tier !== 'tech' && cloud !== rule.tier && !PROVIDER_WORD[rule.tier].test(text)) continue;
    // A bare cloud name ("Azure", "AWS") only identifies the platform; prefer any specific product in the text.
    const generic = rule.icon === 'microsoft-azure' || rule.icon === 'aws' || rule.icon === 'google-cloud';
    const cand = { rule, tier: rank(rule.tier) + (generic ? 2.5 : 0), idx: m.index };
    if (!best || cand.tier < best.tier || (cand.tier === best.tier && cand.idx < best.idx)) best = cand;
  }
  return best?.rule ?? null;
}

/** Resolves the icon for a component. Pure and deterministic: the same metadata always yields the same icon. */
export function resolveIcon(c: IconComponent, cloud?: CloudKey): ResolvedIcon {
  const tech = c.technology ?? '';
  const host = c.hosting ?? '';
  if (c.kind === 'client') {
    for (const [re, icon] of CLIENT_RULES) if (re.test(tech) || re.test(c.name ?? '')) return mk(icon, 'kind');
  }
  // Technology first, then hosting; a weak (generic cloud-name or language) match on technology yields to a specific hosting service.
  const t = bestMatch(tech, cloud);
  const h = bestMatch(host, cloud);
  const weak = (r: Rule | null) => !r || ['microsoft-azure', 'aws', 'google-cloud', 'kotlin-icon', 'java', 'python', 'nodejs-icon', 'spring-icon', 'docker-icon'].includes(r.icon);
  const pick = !weak(t) ? t : h && !weak(h) ? h : t ?? h;
  if (pick && !(c.kind === 'client' && pick.tier !== 'tech')) return mk(pick.icon, pick.tier === 'tech' ? 'technology' : 'service');
  return mk(KIND_FALLBACK[c.kind ?? 'other'] ?? 'generic-component', 'kind');
}

function mk(key: string, match: ResolvedIcon['match']): ResolvedIcon {
  return { key, label: LABELS[key] ?? key.replace(/^aws-/, 'AWS ').replace(/-icon$/, '').replace(/-/g, ' '), source: key in AZURE_ICONS ? 'microsoft' : key in GLYPHS ? 'traceforge' : 'svg-logos', match };
}

export function iconDef(key: string): IconDef | null {
  // Official Microsoft artwork wins over TraceForge's own Azure drawings, which remain only where the pack has no icon.
  const az = AZURE_ICONS[key];
  return (az && { viewBox: az.viewBox, body: az.body }) ?? GLYPHS[key] ?? VENDOR_ICONS[key] ?? null;
}

const PAINT_ATTRS = ['fill', 'stroke', 'stroke-width', 'stroke-linecap', 'stroke-linejoin', 'stroke-miterlimit', 'opacity', 'fill-opacity', 'stroke-opacity', 'fill-rule', 'clip-rule'];
const SHAPES = new Set(['path', 'rect', 'circle', 'ellipse', 'polygon', 'polyline', 'line']);
/**
 * Diagram renderers (Mermaid) style nodes with selectors such as `.node path { fill: …; stroke: … }`, which beat SVG
 * presentation attributes. Paint attributes are therefore moved into inline styles, and shapes without their own paint
 * inherit it explicitly, so icons keep their colours inside any diagram stylesheet.
 */
export function inlinePaint(body: string): string {
  return body.replace(/<(path|rect|circle|ellipse|polygon|polyline|line|g)\b([^>]*?)(\/?)>/g, (_m, tag: string, attrs: string, selfClose: string) => {
    const style: string[] = [];
    let rest = attrs.replace(/\s([a-z-]+)="([^"]*)"/g, (a, name: string, value: string) => {
      if (PAINT_ATTRS.includes(name)) {
        style.push(`${name}:${value}`);
        return '';
      }
      return a;
    });
    if (SHAPES.has(tag)) {
      if (!style.some((x) => x.startsWith('fill:'))) style.push('fill:inherit');
      if (!style.some((x) => x.startsWith('stroke:'))) style.push('stroke:inherit');
      if (!style.some((x) => x.startsWith('stroke-width:'))) style.push('stroke-width:inherit');
    }
    const existing = /\sstyle="([^"]*)"/.exec(rest);
    if (existing) rest = rest.replace(existing[0], '');
    const all = [...style, ...(existing ? [existing[1]] : [])].join(';');
    return `<${tag}${rest}${all ? ` style="${all}"` : ''}${selfClose}>`;
  });
}

let uid = 0;
/**
 * Standalone SVG markup for an icon placed at (x, y) with the given size. Gradient/clip ids are made unique per
 * insertion so several copies (and several diagrams) can share one document without id collisions.
 */
export function iconSvg(key: string, x: number, y: number, size: number): string {
  const def = iconDef(key) ?? GLYPHS['generic-component'];
  const suffix = `_tf${(++uid).toString(36)}`;
  const uniq = (body: string) => inlinePaint(body).replace(/\bid="([^"]+)"/g, `id="$1${suffix}"`).replace(/url\(#([^)]+)\)/g, `url(#$1${suffix})`).replace(/href="#([^"]+)"/g, `href="#$1${suffix}"`);
  const base = 'style="fill:#000;stroke:none;stroke-width:1"';
  let inner = `<svg x="${x}" y="${y}" width="${size}" height="${size}" viewBox="${def.viewBox}" preserveAspectRatio="xMidYMid meet" overflow="visible" ${base}>${uniq(def.body)}</svg>`;
  if (def.overlay) {
    const o = iconDef(def.overlay);
    if (o) {
      const center = def.overlayMode === 'center';
      const s = size * (center ? 0.56 : 0.58);
      const ox = center ? x + (size - s) / 2 : x + size - s + size * 0.06;
      const oy = center ? y + (size - s) / 2 : y + size - s + size * 0.06;
      inner += `<svg x="${ox}" y="${oy}" width="${s}" height="${s}" viewBox="${o.viewBox}" preserveAspectRatio="xMidYMid meet" ${base}>${uniq(o.body)}</svg>`;
    }
  }
  return inner;
}

/** Every icon key the registry can produce, for documentation and tests. */
export function registryKeys(): string[] {
  return [...new Set([...RULES.map((r) => r.icon), ...CLIENT_RULES.map((r) => r[1]), ...Object.values(KIND_FALLBACK)])];
}
export const iconLabel = (key: string) => mk(key, 'service').label;
