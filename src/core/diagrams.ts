import type { ArchitectureModel, DataEntity, Flow } from './types';
import { techName } from './catalog';

const safe = (s: string) => s.replace(/["`<>{}|]/g, '').replace(/\s+/g, ' ').trim();
const nid = (id: string) => id.replace(/[^A-Za-z0-9_]/g, '_');

export function hldMermaid(m: ArchitectureModel): string {
  const lines = ['flowchart LR'];
  const groups: Record<string, string[]> = { Clients: [], Edge: [], Application: [], Data: [], External: [] };
  for (const c of m.components) {
    const L = `"${safe(c.name)}"`;
    const i = nid(c.id);
    const node = '    ' + (c.kind === 'datastore' || c.kind === 'cache' ? `${i}[(${L})]` : c.kind === 'queue' || c.kind === 'stream' ? `${i}[/${L}/]` : c.kind === 'external' ? `${i}{{${L}}}` : c.kind === 'client' ? `${i}([${L}])` : `${i}[${L}]`);
    const g = c.kind === 'client' ? 'Clients' : c.kind === 'edge' ? 'Edge' : c.kind === 'external' ? 'External' : ['datastore', 'cache', 'queue', 'stream', 'platform'].includes(c.kind) ? 'Data' : 'Application';
    groups[g].push(node);
  }
  for (const [g, nodes] of Object.entries(groups)) {
    if (!nodes.length) continue;
    lines.push(`  subgraph ${g}${g === 'Application' ? `["Application — ${safe(techName(m.stack.compute))}"]` : ''}`);
    lines.push(...nodes);
    lines.push('  end');
  }
  for (const c of m.components) for (const d of c.dependsOn) lines.push(`  ${nid(c.id)} --> ${nid(d)}`);
  return lines.join('\n');
}

export function erdMermaid(entities: DataEntity[]): string {
  const lines = ['erDiagram'];
  const names = new Set(entities.map((e) => e.name));
  for (const e of entities) {
    lines.push(`  ${nid(e.name)} {`);
    for (const f of e.fields.slice(0, 9)) {
      const type = f.type.split(/[\s(]/)[0].replace(/[^A-Za-z0-9_]/g, '') || 'text';
      lines.push(`    ${type} ${nid(f.name)}${f.key ? ` ${f.key.includes('pk') && f.key.includes('fk') ? 'PK, FK' : f.key.toUpperCase()}` : ''}`);
    }
    lines.push('  }');
  }
  for (const e of entities) {
    for (const f of e.fields) {
      if (f.ref && names.has(f.ref) && f.ref !== e.name) lines.push(`  ${nid(f.ref)} ||--o{ ${nid(e.name)} : "${safe(f.name)}"`);
    }
  }
  return lines.join('\n');
}

export function sequenceMermaid(flow: Flow): string {
  const lines = ['sequenceDiagram', '  autonumber'];
  const parts: string[] = [];
  for (const s of flow.steps) for (const p of [s.from, s.to]) if (!parts.includes(p)) parts.push(p);
  for (const p of parts) lines.push(`  participant ${nid(p)} as ${safe(p)}`);
  for (const s of flow.steps) lines.push(`  ${nid(s.from)}->>${nid(s.to)}: ${safe(s.label)}`);
  return lines.join('\n');
}

export function deploymentMermaid(m: ArchitectureModel): string {
  const lines = ['flowchart TB', `  edge["${safe(techName(m.stack.cdn))}"]`];
  m.regions.forEach((r, i) => {
    const role = i === 0 ? 'primary' : m.regionMode === 'active-active' ? 'active' : 'standby';
    lines.push(`  subgraph R${i}["${safe(r)} (${role})"]`);
    lines.push(`    subgraph VNET${i}["Private network"]`);
    lines.push(`      app${i}["${safe(techName(m.stack.compute))}\\nAPI + workers"]`);
    if (m.stack.realtime) lines.push(`      rt${i}["${safe(techName(m.stack.realtime))}"]`);
    lines.push(`      db${i}[("${safe(techName(m.stack.primaryDb))}")]`);
    if (m.stack.messaging) lines.push(`      mq${i}[/"${safe(techName(m.stack.messaging))}"/]`);
    lines.push('    end');
    lines.push('  end');
    lines.push(`  edge --> app${i}`);
    lines.push(`  app${i} --> db${i}`);
    if (m.stack.messaging) lines.push(`  app${i} --> mq${i}`);
    if (m.stack.realtime) lines.push(`  edge --> rt${i}`);
  });
  if (m.regions.length > 1) lines.push(`  db0 -. async replication .-> db1`);
  return lines.join('\n');
}

export function cicdMermaid(m: ArchitectureModel): string {
  const ci = safe(techName(m.stack.ci));
  const strategy = m.capabilities.includes('regional-failover') || m.slo.availability >= 99.95 ? 'Canary 5% → 25% → 100%' : 'Blue/green swap';
  return [
    'flowchart LR',
    `  pr["Pull request\\n${safe(techName(m.stack.scm))}"] --> build["${ci}: build + unit tests"]`,
    '  build --> scan["SAST, SCA, secrets, IaC scan"]',
    '  scan --> art["Signed image + SBOM"]',
    '  art --> dev["Deploy dev"] --> it["Integration + contract tests"]',
    `  it --> stg["Deploy staging + migrations"] --> perf["Smoke + perf gate"]`,
    m.stack.itsm ? `  perf --> chg["${safe(techName(m.stack.itsm))} change approval"] --> prod["Production: ${strategy}"]` : `  perf --> approve["Manual approval"] --> prod["Production: ${strategy}"]`,
    '  prod --> verify["SLO-based verification\\nauto-rollback"]',
  ].join('\n');
}
