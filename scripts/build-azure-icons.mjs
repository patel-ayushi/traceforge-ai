#!/usr/bin/env node
/**
 * Regenerates src/diagram/azureIcons.ts from Microsoft's official Azure architecture icon pack.
 *
 *   1. Read and accept the icon terms at https://learn.microsoft.com/azure/architecture/icons/ and download the SVG zip.
 *   2. Unzip it somewhere outside the repo.
 *   3. node scripts/build-azure-icons.mjs <path-to>/Azure_Public_Service_Icons/Icons
 *
 * Only the icons listed below are copied. Their artwork is kept exactly as published: the outer <svg> and the <title>
 * are dropped, nothing is recoloured, cropped or reshaped (the terms forbid it). Icons are scaled uniformly when drawn.
 */
import fs from 'node:fs';
import path from 'node:path';

/** Registry key → file in the pack (relative to its Icons folder). */
const AZURE = {
  'azure-functions': 'compute/10029-icon-service-Function-Apps.svg',
  'azure-container-apps': 'other/02989-icon-service-Container-Apps-Environments.svg',
  'azure-api-management': 'integration/10042-icon-service-API-Management-Services.svg',
  'azure-event-grid': 'integration/10206-icon-service-Event-Grid-Topics.svg',
  'azure-event-hubs': 'analytics/00039-icon-service-Event-Hubs.svg',
  'azure-service-bus': 'integration/10836-icon-service-Azure-Service-Bus.svg',
  'azure-blob-storage': 'storage/10086-icon-service-Storage-Accounts.svg',
  'azure-storage-queue': 'general/10840-icon-service-Storage-Queue.svg',
  'azure-table-storage': 'general/10841-icon-service-Table.svg',
  'azure-postgresql': 'databases/10131-icon-service-Azure-Database-PostgreSQL-Server.svg',
  'azure-mysql': 'databases/10122-icon-service-Azure-Database-MySQL-Server.svg',
  'azure-sql': 'databases/10130-icon-service-SQL-Database.svg',
  'azure-cosmos-db': 'databases/10121-icon-service-Azure-Cosmos-DB.svg',
  'azure-cache-redis': 'databases/10137-icon-service-Cache-Redis.svg',
  'azure-managed-redis': 'databases/03675-icon-service-Azure-Managed-Redis.svg',
  'azure-key-vault': 'security/10245-icon-service-Key-Vaults.svg',
  'azure-monitor': 'monitor/00001-icon-service-Monitor.svg',
  'azure-app-insights': 'devops/00012-icon-service-Application-Insights.svg',
  'azure-log-analytics': 'analytics/00009-icon-service-Log-Analytics-Workspaces.svg',
  'azure-aks': 'compute/10023-icon-service-Kubernetes-Services.svg',
  'azure-container-instances': 'compute/10104-icon-service-Container-Instances.svg',
  'azure-vm': 'compute/10021-icon-service-Virtual-Machine.svg',
  'azure-vmss': 'compute/10034-icon-service-VM-Scale-Sets.svg',
  'azure-spring-apps': 'compute/10370-icon-service-Azure-Spring-Apps.svg',
  'azure-front-door': 'networking/10073-icon-service-Front-Door-and-CDN-Profiles.svg',
  'azure-app-gateway': 'networking/10076-icon-service-Application-Gateways.svg',
  'azure-load-balancer': 'networking/10062-icon-service-Load-Balancers.svg',
  'azure-firewall': 'networking/10084-icon-service-Firewalls.svg',
  'azure-waf': 'networking/10362-icon-service-Web-Application-Firewall-Policies(WAF).svg',
  'azure-dns': 'networking/10064-icon-service-DNS-Zones.svg',
  'azure-traffic-manager': 'networking/10065-icon-service-Traffic-Manager-Profiles.svg',
  'azure-vnet': 'networking/10061-icon-service-Virtual-Networks.svg',
  'azure-static-web-apps': 'web/01007-icon-service-Static-Apps.svg',
  'azure-app-service': 'app services/10035-icon-service-App-Services.svg',
  'azure-container-registry': 'containers/10105-icon-service-Container-Registries.svg',
  'azure-logic-apps': 'integration/02631-icon-service-Logic-Apps.svg',
  'azure-signalr': 'web/10052-icon-service-SignalR.svg',
  'azure-notification-hubs': 'app services/10045-icon-service-Notification-Hubs.svg',
  'azure-communication-services': 'other/00968-icon-service-Azure-Communication-Services.svg',
  'azure-openai': 'ai + machine learning/03438-icon-service-Azure-OpenAI.svg',
  'azure-ai-search': 'ai + machine learning/10044-icon-service-Cognitive-Search.svg',
  'azure-data-factory': 'analytics/10126-icon-service-Data-Factories.svg',
  'azure-databricks': 'analytics/10787-icon-service-Azure-Databricks.svg',
  'azure-synapse': 'analytics/00606-icon-service-Azure-Synapse-Analytics.svg',
  'azure-stream-analytics': 'analytics/00042-icon-service-Stream-Analytics-Jobs.svg',
  'azure-data-explorer': 'analytics/10145-icon-service-Azure-Data-Explorer-Clusters.svg',
  'azure-iot-hub': 'iot/10182-icon-service-IoT-Hub.svg',
  'azure-devops': 'devops/10261-icon-service-Azure-DevOps.svg',
  'azure-managed-identity': 'identity/10227-icon-service-Entra-Managed-Identities.svg',
};

const UNSAFE = /<script|<foreignObject|\son[a-z]+\s*=|(?:xlink:)?href\s*=\s*["'](?!#)|url\(\s*["']?(?!#)/i;

const dir = process.argv[2];
if (!dir) {
  console.error('usage: node scripts/build-azure-icons.mjs <path-to>/Azure_Public_Service_Icons/Icons');
  process.exit(1);
}
const out = {};
for (const [key, rel] of Object.entries(AZURE)) {
  const src = fs.readFileSync(path.join(dir, rel), 'utf8');
  const m = src.match(/<svg\b([^>]*)>([\s\S]*)<\/svg>\s*$/);
  if (!m) throw new Error(`not an svg: ${rel}`);
  const viewBox = m[1].match(/\bviewBox="([^"]+)"/)?.[1];
  if (!viewBox) throw new Error(`no viewBox: ${rel}`);
  const body = m[2].replace(/<title>[\s\S]*?<\/title>/g, '').replace(/<!--[\s\S]*?-->/g, '').replace(/>\s+</g, '><').trim();
  if (UNSAFE.test(body)) throw new Error(`unsafe markup in icon: ${rel}`);
  out[key] = { viewBox, body, file: path.basename(rel) };
}
const header = `/* eslint-disable */
// GENERATED by scripts/build-azure-icons.mjs — do not edit by hand.
// Source: Microsoft Azure architecture icons (Azure_Public_Service_Icons_V25), https://learn.microsoft.com/azure/architecture/icons/
// Microsoft permits the use of these icons in architectural diagrams, training materials, or documentation; they may be
// copied, distributed and displayed only for that permitted use. Microsoft reserves all other rights. The artwork is
// unmodified (no cropping, flipping, rotating, distortion or recolouring). See src/diagram/ICONS.md.
`;
const file = path.resolve('src/diagram/azureIcons.ts');
fs.writeFileSync(file, `${header}\nexport const AZURE_ICONS: Record<string, { viewBox: string; body: string; file: string }> = ${JSON.stringify(out, null, 0).replace(/\},"/g, '},\n  "')};\n`);
console.log(`wrote ${Object.keys(out).length} icons → ${path.relative(process.cwd(), file)}`);
