import type { Architecture, Component, Diagram } from './schemas';

/**
 * Diagrams are generated deterministically from the structured architecture model, so names and relationships are
 * always consistent with the current version. Labels are escaped and every edge is checked against declared nodes.
 */

const nid = (id: string) => `n_${id.replace(/[^A-Za-z0-9_]/g, '_')}`;
/** Mermaid-safe label text (quotes, brackets, pipes and semicolons removed or encoded). */
export function label(s: string, max = 60): string {
  const t = s.replace(/["`]/g, "'").replace(/[[\]{}()<>|;#]/g, ' ').replace(/\s+/g, ' ').trim();
  return t.length > max ? `${t.slice(0, max - 1)}…` : t;
}
const erName = (s: string) => s.replace(/[^A-Za-z0-9_]/g, '_').replace(/^_+|_+$/g, '').slice(0, 40) || 'ENTITY';
const erType = (s: string) => s.replace(/[^A-Za-z0-9_]/g, '_').replace(/^_+|_+$/g, '').slice(0, 24) || 'string';

const SHAPE: Partial<Record<Component['kind'], [string, string]>> = {
  datastore: ['[(', ')]'],
  cache: ['[(', ')]'],
  storage: ['[(', ')]'],
  search: ['[(', ')]'],
  queue: ['[/', '/]'],
  stream: ['[/', '/]'],
  client: ['([', '])'],
  external: ['{{', '}}'],
};

function node(c: Component): string {
  const [o, e] = SHAPE[c.kind] ?? ['[', ']'];
  return `${nid(c.id)}${o}"${label(c.name, 40)}<br/>${label(c.technology, 40)}"${e}`;
}

const LAYERS: [string, Component['kind'][]][] = [
  ['Clients and edge', ['client', 'edge', 'gateway']],
  ['Application services', ['service', 'worker']],
  ['Messaging', ['queue', 'stream']],
  ['Data', ['datastore', 'cache', 'storage', 'search']],
  ['Platform services', ['identity', 'secrets', 'observability', 'other']],
  ['External systems', ['external']],
];

function hld(a: Architecture): string {
  const lines = ['flowchart LR'];
  for (const [name, kinds] of LAYERS) {
    const cs = a.components.filter((c) => kinds.includes(c.kind));
    if (!cs.length) continue;
    lines.push(`  subgraph ${nid(name)}["${label(name)}"]`);
    for (const c of cs) lines.push(`    ${node(c)}`);
    lines.push('  end');
  }
  const seen = new Set<string>();
  for (const r of a.relationships) {
    const k = `${r.from}>${r.to}`;
    if (seen.has(k)) continue;
    seen.add(k);
    lines.push(`  ${nid(r.from)} ${r.mode === 'async' ? '-.->' : '-->'} ${nid(r.to)}`);
  }
  return lines.join('\n');
}

function interactions(a: Architecture): string {
  const lines = ['flowchart TB'];
  for (const c of a.components) lines.push(`  ${node(c)}`);
  for (const r of a.relationships) lines.push(`  ${nid(r.from)} ${r.mode === 'async' ? '-.->' : '-->'}|"${label(r.label, 40)}"| ${nid(r.to)}`);
  return lines.join('\n');
}

function sequence(a: Architecture, wfIndex: number): string {
  const wf = a.workflows[wfIndex];
  const byId = new Map(a.components.map((c) => [c.id, c]));
  const lines = ['sequenceDiagram', '  autonumber'];
  const parts: string[] = [];
  for (const s of wf.steps) for (const p of [s.from, s.to]) if (!parts.includes(p)) parts.push(p);
  for (const p of parts) lines.push(`  participant ${nid(p)} as ${label(byId.get(p)?.name ?? p, 32)}`);
  for (const s of wf.steps) lines.push(`  ${nid(s.from)}->>${nid(s.to)}: ${label(s.action, 70)}`);
  return lines.join('\n');
}

function dataFlow(a: Architecture): string {
  const byId = new Map(a.components.map((c) => [c.id, c]));
  const lines = ['flowchart LR'];
  const used = new Set<string>();
  const edges: string[] = [];
  const seen = new Set<string>();
  for (const wf of a.workflows)
    for (const s of wf.steps) {
      if (s.from === s.to) continue;
      const k = `${s.from}>${s.to}`;
      if (seen.has(k)) continue;
      seen.add(k);
      used.add(s.from);
      used.add(s.to);
      edges.push(`  ${nid(s.from)} -->|"${label(s.action, 34)}"| ${nid(s.to)}`);
    }
  for (const id of used) {
    const c = byId.get(id);
    if (c) lines.push(`  ${node(c)}`);
  }
  return [...lines, ...edges].join('\n');
}

function deployment(a: Architecture): string {
  const lines = ['flowchart TB'];
  const regions = a.platform.regions.length ? a.platform.regions : ['Primary region'];
  const hosted = a.components.filter((c) => c.kind !== 'client' && c.kind !== 'external');
  const groups = new Map<string, Component[]>();
  for (const c of hosted) {
    const h = label(c.hosting || 'Managed service', 40);
    groups.set(h, [...(groups.get(h) ?? []), c]);
  }
  lines.push(`  subgraph ${nid('cloud')}["${label(a.platform.provider)}"]`);
  lines.push(`    subgraph ${nid('region_primary')}["${label(regions[0])} (primary)"]`);
  let gi = 0;
  for (const [h, cs] of groups) {
    lines.push(`      subgraph ${nid(`grp_${gi++}`)}["${h}"]`);
    for (const c of cs) lines.push(`        ${nid(c.id)}["${label(c.name, 36)}"]`);
    lines.push('      end');
  }
  lines.push('    end');
  regions.slice(1).forEach((r, i) => lines.push(`    ${nid(`region_${i + 2}`)}["${label(r)} (secondary / DR)"]`));
  lines.push('  end');
  const clients = a.components.filter((c) => c.kind === 'client');
  const externals = a.components.filter((c) => c.kind === 'external');
  for (const c of clients) lines.push(`  ${nid(c.id)}(["${label(c.name, 36)}"])`);
  for (const c of externals) lines.push(`  ${nid(c.id)}{{"${label(c.name, 36)}"}}`);
  const entry = hosted.find((c) => c.kind === 'edge') ?? hosted.find((c) => c.kind === 'gateway') ?? hosted[0];
  if (entry) for (const c of clients) lines.push(`  ${nid(c.id)} --> ${nid(entry.id)}`);
  regions.slice(1).forEach((_, i) => lines.push(`  ${nid('region_primary')} -.->|"replication / failover"| ${nid(`region_${i + 2}`)}`));
  for (const c of externals) {
    const caller = a.relationships.find((r) => r.to === c.id)?.from;
    if (caller && hosted.some((h) => h.id === caller)) lines.push(`  ${nid(caller)} --> ${nid(c.id)}`);
  }
  return lines.join('\n');
}

function erd(a: Architecture): string {
  const lines = ['erDiagram'];
  const names = new Set(a.entities.map((e) => erName(e.name)));
  for (const e of a.entities) {
    lines.push(`  ${erName(e.name)} {`);
    for (const f of e.fields.slice(0, 12)) lines.push(`    ${erType(f.type)} ${erName(f.name)}${f.key === 'pk' ? ' PK' : f.key === 'fk' ? ' FK' : ''}`);
    lines.push('  }');
  }
  const CARD: Record<string, string> = { 'one-to-one': '||--||', 'one-to-many': '||--o{', 'many-to-many': '}o--o{' };
  for (const e of a.entities)
    for (const r of e.relations) {
      const to = erName(r.to);
      if (names.has(to)) lines.push(`  ${erName(e.name)} ${CARD[r.cardinality]} ${to} : "${label(r.cardinality, 20)}"`);
    }
  return lines.join('\n');
}

function failure(a: Architecture): string {
  const stores = a.components.filter((c) => ['datastore', 'queue', 'stream', 'cache', 'storage'].includes(c.kind)).slice(0, 4);
  const lines = ['flowchart LR', `  detect["Detect: health checks and alerts"]`, `  assess{"Scope of failure?"}`, `  detect --> assess`];
  stores.forEach((c, i) => {
    lines.push(`  f${i}["${label(c.name, 30)} degraded"]`);
    lines.push(`  r${i}["${label(c.failureBehavior || 'Fail over to replica', 60)}"]`);
    lines.push(`  assess -->|"component"| f${i} --> r${i}`);
  });
  if (a.platform.regions.length > 1) {
    lines.push(`  region["Regional outage"]`, `  fo["Fail over to ${label(a.platform.regions[1], 30)}"]`, `  assess -->|"region"| region --> fo`);
  }
  lines.push(`  verify["Verify recovery and close incident"]`);
  stores.forEach((_, i) => lines.push(`  r${i} --> verify`));
  if (a.platform.regions.length > 1) lines.push('  fo --> verify');
  return lines.join('\n');
}

/** Structural validation: every edge endpoint and participant must be declared; IDs must be mermaid-safe. */
export function checkDiagram(d: { kind: Diagram['kind']; mermaid: string }): string[] {
  const problems: string[] = [];
  const text = d.mermaid;
  if (d.kind === 'flowchart') {
    const declared = new Set<string>();
    for (const m of text.matchAll(/^\s*(?:subgraph\s+)?([A-Za-z0-9_]+)\s*(?:\[|\(|\{|\[\(|\[\/)/gm)) declared.add(m[1]);
    for (const m of text.matchAll(/([A-Za-z0-9_]+)\s*(?:-->|-\.->|---)\s*(?:\|"[^"]*"\|\s*)?([A-Za-z0-9_]+)/g)) {
      if (!declared.has(m[1])) problems.push(`Edge source ${m[1]} is not declared.`);
      if (!declared.has(m[2])) problems.push(`Edge target ${m[2]} is not declared.`);
    }
    if ((text.match(/\bsubgraph\b/g) ?? []).length !== (text.match(/^\s*end\s*$/gm) ?? []).length) problems.push('Unbalanced subgraph/end.');
  } else if (d.kind === 'sequence') {
    const parts = new Set([...text.matchAll(/participant\s+([A-Za-z0-9_]+)/g)].map((m) => m[1]));
    for (const m of text.matchAll(/^\s*([A-Za-z0-9_]+)->>([A-Za-z0-9_]+):/gm)) {
      if (!parts.has(m[1]) || !parts.has(m[2])) problems.push(`Message ${m[1]} → ${m[2]} uses an undeclared participant.`);
    }
  } else if (d.kind === 'er') {
    if (!/\{\s*\n/.test(text) && text.split('\n').length > 1) problems.push('ER diagram has no entities.');
  }
  return [...new Set(problems)];
}

export function buildDiagrams(a: Architecture): Diagram[] {
  const ds: Omit<Diagram, 'problems'>[] = [];
  const ids = new Set(a.components.map((c) => c.id));
  const arch = { ...a, relationships: a.relationships.filter((r) => ids.has(r.from) && ids.has(r.to)), workflows: a.workflows.map((w) => ({ ...w, steps: w.steps.filter((s) => ids.has(s.from) && ids.has(s.to)) })) };
  if (arch.components.length) {
    ds.push({ id: 'dg-hld', title: 'High-level architecture', kind: 'flowchart', mermaid: hld(arch) });
    ds.push({ id: 'dg-interactions', title: 'Component interactions', kind: 'flowchart', mermaid: interactions(arch) });
    ds.push({ id: 'dg-deployment', title: 'Deployment architecture', kind: 'flowchart', mermaid: deployment(arch) });
  }
  if (arch.workflows.some((w) => w.steps.length)) ds.push({ id: 'dg-dataflow', title: 'End-to-end data flow', kind: 'flowchart', mermaid: dataFlow(arch) });
  arch.workflows.slice(0, 4).forEach((w, i) => {
    if (w.steps.length) ds.push({ id: `dg-seq-${w.id.replace(/[^a-z0-9-]/gi, '')}`, title: `Sequence: ${w.name}`, kind: 'sequence', mermaid: sequence(arch, i) });
  });
  if (arch.entities.length) ds.push({ id: 'dg-erd', title: 'Entity relationships', kind: 'er', mermaid: erd(arch) });
  if (arch.components.some((c) => ['datastore', 'queue', 'stream', 'cache', 'storage'].includes(c.kind))) ds.push({ id: 'dg-failure', title: 'Failure detection and recovery', kind: 'flowchart', mermaid: failure(arch) });
  return ds.map((d) => ({ ...d, problems: checkDiagram(d) }));
}
