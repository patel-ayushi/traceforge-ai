import { describe, expect, it } from 'vitest';
import { buildDiagrams } from '../src/agent/diagrams';
import type { Architecture, Component } from '../src/agent/schemas';
import { decorateMermaid, iconArt } from '../src/diagram/decorate';
import { iconDef, iconSvg, inlinePaint, registryKeys, resolveIcon } from '../src/diagram/serviceIcons';

const comp = (id: string, kind: Component['kind'], technology: string, hosting = '', name = id): Component => ({
  id, name, kind, technology, hosting, language: null, responsibilities: [], interfaces: [], inputs: [], outputs: [], dataOwned: [], dependsOn: [],
  scaling: '', failureBehavior: '', operations: '', requirementIds: [],
});

describe('service icon registry', () => {
  it('maps the Azure services named in the brief', () => {
    const cases: [string, string][] = [
      ['Azure Functions', 'azure-functions'], ['Azure Container Apps', 'azure-container-apps'], ['Azure API Management', 'azure-api-management'],
      ['Azure Event Grid', 'azure-event-grid'], ['Azure Service Bus', 'azure-service-bus'], ['Azure Blob Storage', 'azure-blob-storage'],
      ['Azure Database for PostgreSQL – Flexible Server', 'azure-postgresql'], ['Azure Key Vault', 'azure-key-vault'], ['Azure Monitor', 'azure-monitor'],
      ['Microsoft Entra ID', 'azure-entra-id'], ['Azure Kubernetes Service (AKS)', 'azure-aks'], ['Azure Cache for Redis', 'azure-cache-redis'],
    ];
    for (const [tech, key] of cases) expect(resolveIcon({ technology: tech, kind: 'service' }, 'azure').key, tech).toBe(key);
  });

  it('maps the AWS services named in the brief', () => {
    const cases: [string, string][] = [
      ['AWS Lambda', 'aws-lambda'], ['Amazon S3', 'aws-s3'], ['Amazon SQS', 'aws-sqs'], ['Amazon SNS', 'aws-sns'], ['EC2 Auto Scaling group', 'aws-ec2'],
      ['Amazon ECS', 'aws-ecs'], ['Amazon EKS', 'aws-eks'], ['Amazon RDS for PostgreSQL', 'aws-rds'], ['Amazon DynamoDB', 'aws-dynamodb'],
      ['Amazon API Gateway', 'aws-api-gateway'], ['Amazon EventBridge', 'aws-eventbridge'], ['Amazon CloudWatch', 'aws-cloudwatch'],
    ];
    for (const [tech, key] of cases) expect(resolveIcon({ technology: tech, kind: 'service' }, 'aws').key, tech).toBe(key);
  });

  it('maps general technologies', () => {
    const cases: [string, string][] = [
      ['PostgreSQL 16', 'postgresql'], ['Redis 7', 'redis'], ['Apache Kafka', 'kafka-icon'], ['Kubernetes', 'kubernetes'], ['Docker Compose', 'docker-icon'],
      ['Terraform', 'terraform-icon'], ['Datadog APM', 'datadog-icon'], ['Grafana', 'grafana'], ['Jenkins pipelines', 'jenkins'], ['Bitbucket Pipelines', 'bitbucket'],
    ];
    for (const [tech, key] of cases) expect(resolveIcon({ technology: tech, kind: 'other' }, 'on-prem').key, tech).toBe(key);
  });

  it('prefers the platform cloud and the specific product, generically', () => {
    // A migrated component that still mentions the old service resolves to the platform cloud's service.
    expect(resolveIcon({ technology: 'Azure Functions (Kotlin) – replace Lambda', kind: 'worker' }, 'azure').key).toBe('azure-functions');
    // The earliest-named product wins among equals; a bare cloud name yields to a product.
    expect(resolveIcon({ technology: 'Azure API Management + Azure Functions', kind: 'gateway' }, 'azure').key).toBe('azure-api-management');
    expect(resolveIcon({ technology: 'Azure Monitor + Grafana Cloud', kind: 'observability' }, 'azure').key).toBe('azure-monitor');
    expect(resolveIcon({ technology: 'Managed Redis', hosting: 'Azure', kind: 'cache' }, 'azure').key).toBe('redis');
    // Hosting fills in when the technology is only a framework.
    expect(resolveIcon({ technology: 'Spring Boot', hosting: 'Azure Container Apps', kind: 'service' }, 'azure').key).toBe('azure-container-apps');
    // "API Gateway" is generic outside AWS.
    expect(resolveIcon({ technology: 'Kong API Gateway', kind: 'gateway' }, 'azure').key).toBe('generic-gateway');
  });

  it('chooses client and fallback icons by kind', () => {
    expect(resolveIcon({ technology: 'Kotlin Android / Swift iOS', kind: 'client' }, 'azure').key).toBe('client-mobile');
    expect(resolveIcon({ technology: 'Kotlin desktop app', kind: 'client' }, 'azure').key).toBe('client-desktop');
    expect(resolveIcon({ technology: 'React SPA', kind: 'client' }, 'azure').key).toBe('react');
    expect(resolveIcon({ technology: 'RESTful 3PL service', hosting: 'ShipFast Cloud', kind: 'external' }, 'azure')).toMatchObject({ key: 'generic-external', match: 'kind' });
    expect(resolveIcon({ technology: 'Proprietary engine', kind: 'other' }).key).toBe('generic-component');
  });

  it('has artwork for every icon it can return', () => {
    for (const k of registryKeys()) expect(iconDef(k), k).not.toBeNull();
  });

  it('keeps icon colours inside diagram stylesheets and makes ids unique per insertion', () => {
    const painted = inlinePaint('<g fill="#fff"><path d="M0 0"/><rect fill="#0078D4" stroke="#000"/></g>');
    expect(painted).not.toMatch(/\s(fill|stroke)="/);
    expect(painted).toContain('style="fill:#0078D4;stroke:#000');
    const a = iconSvg('aws-lambda', 0, 0, 10);
    const b = iconSvg('aws-lambda', 0, 0, 10);
    const ids = (s: string) => [...s.matchAll(/id="([^"]+)"/g)].map((m) => m[1]);
    expect(ids(a).length).toBeGreaterThan(0);
    expect(ids(a).some((x) => ids(b).includes(x))).toBe(false);
    expect(iconArt('generic-service')).not.toMatch(/<script|on\w+=|href="http/i);
  });
});

describe('diagram decoration (presentation only)', () => {
  const arch = {
    systemName: 'Shop', style: 'modular monolith', styleRationale: '', platform: { provider: 'Microsoft Azure', cloudKey: 'azure', regions: ['East US'], regionStrategy: 'single-region' },
    components: [
      comp('web-client', 'client', 'React SPA', 'Azure Static Web Apps', 'Web Client'),
      comp('orders', 'service', 'Spring Boot on Azure Container Apps', 'Azure Container Apps', 'Order Service'),
      comp('db', 'datastore', 'Azure Database for PostgreSQL', 'Azure', 'Orders Database'),
      comp('bus', 'queue', 'Azure Service Bus', 'Azure', 'Order Events'),
    ],
    relationships: [{ from: 'web-client', to: 'orders', label: 'HTTPS', mode: 'sync' }, { from: 'orders', to: 'db', label: 'SQL', mode: 'sync' }, { from: 'orders', to: 'bus', label: 'publish', mode: 'async' }],
    workflows: [{ id: 'wf', name: 'Order', description: '', requirementIds: [], steps: [{ from: 'web-client', to: 'orders', action: 'place order' }, { from: 'orders', to: 'db', action: 'insert' }] }],
    entities: [{ name: 'Order', storeId: 'db', fields: [{ name: 'id', type: 'uuid', key: 'pk' }], relations: [], partitionKey: null, indexes: [] }],
  } as unknown as Architecture;
  const diagrams = buildDiagrams(arch);

  it('reserves icon rows in component nodes and maps every component node to an icon', () => {
    const hld = diagrams.find((d) => d.id === 'dg-hld')!;
    const d = decorateMermaid(hld.mermaid, arch.components, 'azure');
    expect(Object.keys(d.icons).sort()).toEqual(['n_bus', 'n_db', 'n_orders', 'n_web_client']);
    expect(d.icons.n_orders).toMatchObject({ key: 'azure-container-apps', name: 'Order Service' });
    expect(d.icons.n_db.key).toBe('azure-postgresql');
    expect(d.code).toContain('n_orders["\u2800<br/>\u2800<br/>Order Service<br/>');
    // Edges and subgraphs are untouched, and the input is not modified.
    const edges = (c: string) => c.split('\n').filter((l) => /-->|-\.->/.test(l));
    expect(edges(d.code)).toEqual(edges(hld.mermaid));
    expect(hld.mermaid).not.toContain('\u2800');
    // Idempotent.
    expect(decorateMermaid(d.code, arch.components, 'azure').code).toBe(d.code);
  });

  it('adds the technology as a secondary label where a node shows only a name', () => {
    const dep = diagrams.find((d) => d.id === 'dg-deployment')!;
    const d = decorateMermaid(dep.mermaid, arch.components, 'azure');
    expect(d.code).toContain('Orders Database<br/>Azure Database for PostgreSQL');
  });

  it('leaves sequence, ER and non-component diagrams unchanged', () => {
    for (const dg of diagrams.filter((x) => x.kind !== 'flowchart' || x.id === 'dg-failure')) {
      const d = decorateMermaid(dg.mermaid, arch.components, 'azure');
      expect(d.code, dg.id).toBe(dg.mermaid);
      expect(Object.keys(d.icons), dg.id).toEqual([]);
    }
  });
});

describe('service icon registry — capitalised product names', () => {
  it('matches spelled-out names regardless of case', () => {
    expect(resolveIcon({ technology: 'Azure Container Registry', kind: 'other' }, 'azure').key).toBe('azure-container-registry');
    expect(resolveIcon({ technology: 'Amazon Simple Storage Service', kind: 'storage' }, 'aws').key).toBe('aws-s3');
    expect(resolveIcon({ technology: 'Amazon Relational Database Service', kind: 'datastore' }, 'aws').key).toBe('aws-rds');
    expect(resolveIcon({ technology: 'Application Load Balancer', kind: 'edge' }, 'aws').key).toBe('aws-elb');
    expect(resolveIcon({ technology: 'Application Load Balancer', kind: 'edge' }, 'gcp').key).toBe('generic-edge');
  });
});

describe('bundled icon artwork', () => {
  it('contains no active or external content', async () => {
    const { VENDOR_ICONS } = await import('../src/diagram/vendorIcons');
    const unsafe = /<script|<foreignObject|\son[a-z]+\s*=|(?:xlink:)?href\s*=\s*["'](?!#)|url\(\s*["']?(?!#)/i;
    for (const [k, v] of Object.entries(VENDOR_ICONS)) expect(unsafe.test(v.body), k).toBe(false);
    for (const k of registryKeys()) expect(unsafe.test(iconSvg(k, 0, 0, 10)), k).toBe(false);
  });
});

describe('official Microsoft Azure icons', () => {
  it('uses unmodified Microsoft artwork for Azure services and keeps a drawing only where the pack has none', async () => {
    const { AZURE_ICONS } = await import('../src/diagram/azureIcons');
    for (const key of ['azure-functions', 'azure-container-apps', 'azure-api-management', 'azure-event-grid', 'azure-postgresql', 'azure-monitor', 'azure-key-vault', 'azure-aks']) {
      const def = iconDef(key)!;
      expect(def.body, key).toBe(AZURE_ICONS[key].body);
      expect(def.overlay, key).toBeUndefined(); // nothing is drawn on top of Microsoft icons
    }
    expect(resolveIcon({ technology: 'Azure Event Grid', kind: 'queue' }, 'azure').source).toBe('microsoft');
    expect(resolveIcon({ technology: 'Microsoft Entra ID', kind: 'identity' }, 'azure').source).toBe('traceforge');
  });

  it('maps the additional Azure services', () => {
    const cases: [string, string][] = [
      ['Application Insights', 'azure-app-insights'], ['Log Analytics workspace', 'azure-log-analytics'], ['Azure Managed Redis', 'azure-managed-redis'],
      ['Azure Container Instances', 'azure-container-instances'], ['Azure Queue Storage', 'azure-storage-queue'], ['Azure SignalR Service', 'azure-signalr'],
      ['Azure OpenAI (GPT-4o)', 'azure-openai'], ['Azure AI Search', 'azure-ai-search'], ['Azure Data Factory', 'azure-data-factory'],
      ['Azure Synapse Analytics', 'azure-synapse'], ['Azure Firewall', 'azure-firewall'], ['Azure Traffic Manager', 'azure-traffic-manager'],
      ['VM Scale Sets', 'azure-vmss'], ['Azure Spring Apps', 'azure-spring-apps'], ['Azure IoT Hub', 'azure-iot-hub'], ['Azure DevOps Pipelines', 'azure-devops'],
    ];
    for (const [tech, key] of cases) expect(resolveIcon({ technology: tech, kind: 'service' }, 'azure').key, tech).toBe(key);
    // Generic names resolve to the Azure service only on an Azure design.
    expect(resolveIcon({ technology: 'Load balancer', kind: 'edge' }, 'azure').key).toBe('azure-load-balancer');
    expect(resolveIcon({ technology: 'Load balancer', kind: 'edge' }, 'gcp').key).toBe('generic-edge');
    expect(resolveIcon({ technology: 'Databricks', kind: 'other' }, 'aws').key).not.toBe('azure-databricks');
  });
});
