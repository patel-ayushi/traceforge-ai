import React, { useCallback, useEffect, useMemo, useState } from 'react';
import { Background, Controls, MiniMap, ReactFlow, type Edge, type Node, type NodeProps, Handle, Position } from '@xyflow/react';
import '@xyflow/react/dist/style.css';
import type { GraphEdge, GraphNode } from '@core/coverage';
import { call } from './api';
import { Spinner } from './ui';

/**
 * Traceability graph with progressive disclosure: requirements are shown first; clicking a node reveals what it
 * leads to (decisions, components, obligations, then Jira work items). Columns are ordered left → right.
 */
const COL: Record<GraphNode['kind'], number> = { requirement: 0, decision: 1, component: 1, obligation: 2, item: 3 };
const X = [0, 320, 640, 960];

function TNode({ data }: NodeProps) {
  const n = data.node as GraphNode;
  return (
    <div className={`rf-node ${n.kind} ${data.focus ? 'focus' : ''}`} title={n.sub}>
      <Handle type="target" position={Position.Left} style={{ opacity: 0 }} />
      <b>{n.kind === 'item' && n.jiraKey ? n.jiraKey : n.label}{n.status && n.kind === 'obligation' ? <span className={`st-${n.status}`}> · {n.status}</span> : null}{data.more ? <span className="faint"> · +{String(data.more)}</span> : null}</b>
      <span>{n.sub}</span>
      <Handle type="source" position={Position.Right} style={{ opacity: 0 }} />
    </div>
  );
}
const nodeTypes = { t: TNode };

export function TraceGraph({ runId, onSelectItem }: { runId: string; onSelectItem?: (id: string) => void }) {
  const [g, setG] = useState<{ nodes: GraphNode[]; edges: GraphEdge[] } | null>(null);
  const [open, setOpen] = useState<Set<string>>(new Set());
  const [focus, setFocus] = useState<string | null>(null);
  const [q, setQ] = useState('');
  const [onlyGaps, setOnlyGaps] = useState(false);

  useEffect(() => {
    call<{ nodes: GraphNode[]; edges: GraphEdge[] }>('graph', { runId }).then(setG);
  }, [runId]);

  const out = useMemo(() => {
    const m = new Map<string, GraphEdge[]>();
    g?.edges.forEach((e) => (m.get(e.from) ?? m.set(e.from, []).get(e.from)!).push(e));
    return m;
  }, [g]);

  const visible = useMemo(() => {
    if (!g) return { nodes: [] as GraphNode[], edges: [] as GraphEdge[] };
    const byId = new Map(g.nodes.map((n) => [n.id, n]));
    const vis = new Set<string>();
    const gapObl = new Set(g.nodes.filter((n) => n.kind === 'obligation' && n.status !== 'full' && n.status !== 'not-applicable').map((n) => n.id));
    const roots = g.nodes.filter((n) => n.kind === 'requirement' && (!q || `${n.label} ${n.sub}`.toLowerCase().includes(q.toLowerCase())));
    if (onlyGaps) {
      gapObl.forEach((id) => vis.add(id));
      g.edges.filter((e) => gapObl.has(e.to) || gapObl.has(e.from)).forEach((e) => { vis.add(e.from); vis.add(e.to); });
    } else roots.forEach((r) => vis.add(r.id));
    // expand opened nodes recursively
    const stack = [...open].filter((id) => vis.has(id));
    while (stack.length) {
      const id = stack.pop()!;
      for (const e of out.get(id) ?? []) {
        if (!vis.has(e.to)) {
          vis.add(e.to);
          if (open.has(e.to)) stack.push(e.to);
        }
      }
    }
    const nodes = [...vis].map((id) => byId.get(id)!).filter(Boolean);
    const edges = g.edges.filter((e) => vis.has(e.from) && vis.has(e.to) && (open.has(e.from) || onlyGaps));
    return { nodes, edges };
  }, [g, open, q, out, onlyGaps]);

  const rf = useMemo(() => {
    const counters = [0, 0, 0, 0];
    const nodes: Node[] = visible.nodes
      .sort((a, b) => COL[a.kind] - COL[b.kind] || a.id.localeCompare(b.id, undefined, { numeric: true }))
      .map((n) => {
        const c = COL[n.kind];
        const y = counters[c]++ * 58;
        const more = (out.get(n.id) ?? []).filter((e) => !open.has(n.id)).length;
        return { id: n.id, type: 't', position: { x: X[c], y }, data: { node: n, focus: focus === n.id, more: more || undefined } };
      });
    const edges: Edge[] = visible.edges.map((e) => ({
      id: `${e.from}>${e.to}`, source: e.from, target: e.to, animated: e.kind === 'partial',
      style: { stroke: e.kind === 'partial' ? 'var(--warn)' : e.kind === 'covered-by' ? 'var(--ok)' : 'var(--border-strong)', strokeWidth: 1.4 },
    }));
    return { nodes, edges };
  }, [visible, focus, out, open]);

  const onNodeClick = useCallback((_: unknown, n: Node) => {
    const gn = (n.data as { node: GraphNode }).node;
    setFocus(n.id);
    if (gn.kind === 'item') onSelectItem?.(gn.id);
    setOpen((o) => {
      const next = new Set(o);
      if (next.has(n.id)) next.delete(n.id);
      else next.add(n.id);
      return next;
    });
  }, [onSelectItem]);

  if (!g) return <div className="empty"><Spinner /> Building the traceability graph…</div>;
  const counts = g.nodes.reduce<Record<string, number>>((a, n) => ((a[n.kind] = (a[n.kind] ?? 0) + 1), a), {});
  return (
    <div className="col grow" style={{ minHeight: 0, gap: 0 }}>
      <div className="row wrap" style={{ padding: '8px 14px', borderBottom: '1px solid var(--border)', background: 'var(--surface)' }}>
        <input className="input" style={{ width: 240 }} placeholder="Filter requirements (e.g. FR-011)" value={q} onChange={(e) => setQ(e.target.value)} />
        <button className="btn sm" onClick={() => setOpen(new Set(g.nodes.filter((n) => n.kind === 'requirement').map((n) => n.id)))}>Expand requirements</button>
        <button className="btn sm" onClick={() => setOpen(new Set(g.nodes.filter((n) => n.kind !== 'item').map((n) => n.id)))}>Expand all</button>
        <button className="btn sm" onClick={() => setOpen(new Set())}>Collapse</button>
        <label className="row small"><input type="checkbox" checked={onlyGaps} onChange={(e) => setOnlyGaps(e.target.checked)} /> Only gaps</label>
        <span className="spacer" />
        <div className="legend">
          <span><i style={{ background: 'var(--ok)' }} />Requirements {counts.requirement}</span>
          <span><i style={{ background: '#a855f7' }} />Decisions {counts.decision}</span>
          <span><i style={{ background: 'var(--cyan)' }} />Components {counts.component}</span>
          <span><i style={{ background: 'var(--warn)' }} />Obligations {counts.obligation ?? 0}</span>
          <span><i style={{ background: 'var(--accent)' }} />Work items {counts.item ?? 0}</span>
        </div>
      </div>
      <div className="graph-wrap">
        <ReactFlow nodes={rf.nodes} edges={rf.edges} nodeTypes={nodeTypes} onNodeClick={onNodeClick} defaultViewport={{ x: 24, y: 16, zoom: 0.85 }} minZoom={0.15} maxZoom={1.6} nodesDraggable={false} proOptions={{ hideAttribution: true }}>
          <Background gap={20} color="var(--border)" />
          <MiniMap pannable zoomable maskColor="color-mix(in srgb, var(--bg) 70%, transparent)" style={{ background: 'var(--surface-2)' }} nodeColor={(n) => ({ requirement: '#138a5a', decision: '#a855f7', component: '#19b5d8', obligation: '#b26b00', item: '#2f5bff' } as Record<string, string>)[((n.data as { node: GraphNode }).node).kind]} />
          <Controls showInteractive={false} />
        </ReactFlow>
        <div className="faint tiny" style={{ position: 'absolute', left: 64, bottom: 10, pointerEvents: 'none' }}>Click a node to reveal what it leads to · requirements → decisions & components → obligations → Jira work items</div>
      </div>
    </div>
  );
}
