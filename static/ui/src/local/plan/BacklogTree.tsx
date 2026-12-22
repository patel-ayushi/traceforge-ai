import React, { useEffect, useMemo, useRef } from 'react';
import type { PlanDoc, WorkItem } from '@agent/plan/types';
import { IconChevronRight } from '../../icons';
import { TYPE_LABEL, WorkItemIcon } from './WorkItemIcon';

/**
 * Visual backlog: a hierarchical tree (chevron, type icon, reference, title — nothing else), with connector lines,
 * search filtering, keyboard navigation (WAI-ARIA tree pattern) and change highlighting. Only rows under expanded
 * parents are rendered, and offscreen rows skip layout and paint (content-visibility), so large backlogs stay fast.
 */

export interface Row { item: WorkItem; depth: number; lines: boolean[]; last: boolean; hasKids: boolean; expanded: boolean }

export function indexDoc(doc: PlanDoc) {
  const byRef = new Map<string, WorkItem>();
  const parent = new Map<string, string | null>();
  const walk = (i: WorkItem, p: string | null) => { byRef.set(i.ref, i); parent.set(i.ref, p); i.children.forEach((c) => walk(c, i.ref)); };
  walk(doc.initiative, null);
  const ancestors = (ref: string) => { const out: string[] = []; let p = parent.get(ref) ?? null; while (p) { out.push(p); p = parent.get(p) ?? null; } return out; };
  return { byRef, parent, ancestors };
}

export function BacklogTree({ doc, expanded, toggle, setExpandedMany, selected, onSelect, onRefClick, query, added, modified, scrollReq, jira, onJira }: {
  doc: PlanDoc;
  expanded: Set<string>;
  toggle: (ref: string, open?: boolean) => void;
  setExpandedMany: (refs: string[]) => void;
  selected: string | null;
  onSelect: (ref: string) => void;
  onRefClick: (ref: string) => void;
  query: string;
  added: Set<string>;
  modified: Set<string>;
  scrollReq: { ref: string; n: number } | null;
  jira?: Map<string, { key: string; url: string }>;
  onJira?: (url: string) => void;
}) {
  const box = useRef<HTMLDivElement>(null);
  const q = query.trim().toLowerCase().replace(/^@/, '');
  const idx = useMemo(() => indexDoc(doc), [doc]);

  // With a search, show matching items and their ancestors (ancestors forced open).
  const visibleSet = useMemo(() => {
    if (!q) return null;
    const s = new Set<string>();
    for (const [ref, i] of idx.byRef) if (ref.toLowerCase().includes(q) || i.title.toLowerCase().includes(q)) { s.add(ref); idx.ancestors(ref).forEach((a) => s.add(a)); }
    return s;
  }, [q, idx]);

  const rows = useMemo(() => {
    const out: Row[] = [];
    const walk = (i: WorkItem, depth: number, lines: boolean[], last: boolean) => {
      const kids = visibleSet ? i.children.filter((c) => visibleSet.has(c.ref)) : i.children;
      const open = visibleSet ? kids.length > 0 : expanded.has(i.ref);
      out.push({ item: i, depth, lines, last, hasKids: i.children.length > 0, expanded: open });
      if (open) kids.forEach((c, k) => walk(c, depth + 1, depth === 0 ? [] : [...lines, !last], k === kids.length - 1));
    };
    if (!visibleSet || visibleSet.has(doc.initiative.ref)) walk(doc.initiative, 0, [], true);
    return out;
  }, [doc, expanded, visibleSet]);

  useEffect(() => {
    if (!scrollReq) return;
    const id = window.setTimeout(() => {
      const el = box.current?.querySelector<HTMLElement>(`[data-ref="${scrollReq.ref}"]`);
      el?.scrollIntoView({ block: 'center', behavior: 'smooth' });
      el?.focus({ preventScroll: true });
    }, 30);
    return () => window.clearTimeout(id);
  }, [scrollReq]);

  const onKey = (e: React.KeyboardEvent) => {
    const i = rows.findIndex((r) => r.item.ref === selected);
    const cur = rows[i];
    const go = (k: number) => {
      const r = rows[Math.max(0, Math.min(rows.length - 1, k))];
      if (!r) return;
      onSelect(r.item.ref);
      box.current?.querySelector<HTMLElement>(`[data-ref="${r.item.ref}"]`)?.focus();
    };
    if (e.key === 'ArrowDown') { e.preventDefault(); go(i + 1); }
    else if (e.key === 'ArrowUp') { e.preventDefault(); go(i < 0 ? 0 : i - 1); }
    else if (e.key === 'Home') { e.preventDefault(); go(0); }
    else if (e.key === 'End') { e.preventDefault(); go(rows.length - 1); }
    else if (e.key === 'ArrowRight' && cur) { e.preventDefault(); if (cur.hasKids && !cur.expanded) toggle(cur.item.ref, true); else if (cur.expanded) go(i + 1); }
    else if (e.key === 'ArrowLeft' && cur) { e.preventDefault(); if (cur.expanded && !visibleSet) toggle(cur.item.ref, false); else { const p = idx.parent.get(cur.item.ref); if (p) go(rows.findIndex((r) => r.item.ref === p)); } }
    else if ((e.key === 'Enter' || e.key === ' ') && cur) { e.preventDefault(); if (e.key === 'Enter') onRefClick(cur.item.ref); else if (cur.hasKids) toggle(cur.item.ref); }
    else if (e.key === '*' && cur) { e.preventDefault(); const p = idx.parent.get(cur.item.ref); const sibs = p ? idx.byRef.get(p)!.children : [doc.initiative]; setExpandedMany(sibs.filter((s) => s.children.length).map((s) => s.ref)); }
  };

  if (!rows.length) return <div className="tree-empty muted">No work items match “{query}”.</div>;
  const mark = (t: string) => {
    if (!q) return t;
    const k = t.toLowerCase().indexOf(q);
    return k < 0 ? t : <>{t.slice(0, k)}<mark>{t.slice(k, k + q.length)}</mark>{t.slice(k + q.length)}</>;
  };

  return (
    <div className="tree" role="tree" aria-label="Engineering backlog" ref={box} onKeyDown={onKey}>
      {rows.map((r) => {
        const i = r.item;
        const sel = i.ref === selected;
        const state = added.has(i.ref) ? 'added' : modified.has(i.ref) ? 'modified' : '';
        return (
          <div
            key={i.uuid}
            data-ref={i.ref}
            className={`tree-row ${sel ? 'selected' : ''} ${state}`}
            role="treeitem"
            aria-level={r.depth + 1}
            aria-expanded={r.hasKids ? r.expanded : undefined}
            aria-selected={sel}
            tabIndex={sel || (!selected && r.depth === 0) ? 0 : -1}
            onClick={() => onSelect(i.ref)}
            onDoubleClick={() => r.hasKids && !visibleSet && toggle(i.ref)}
          >
            {r.depth > 0 && (
              <span className="tree-guides" aria-hidden>
                {r.lines.map((on, k) => <span key={k} className={`g ${on ? 'v' : ''}`} />)}
                <span className={`g elbow ${r.last ? 'last' : ''}`} />
              </span>
            )}
            {r.hasKids ? (
              <button type="button" className={`tree-chev ${r.expanded ? 'open' : ''}`} tabIndex={-1} aria-label={r.expanded ? `Collapse ${i.ref}` : `Expand ${i.ref}`} disabled={!!visibleSet} onClick={(e) => { e.stopPropagation(); toggle(i.ref); }}><IconChevronRight size={14} /></button>
            ) : <span className="tree-chev none" aria-hidden />}
            <WorkItemIcon type={i.type} />
            <span className="sr-only">{TYPE_LABEL[i.type]}</span>
            <button type="button" className="tree-ref" tabIndex={-1} onClick={(e) => { e.stopPropagation(); onSelect(i.ref); onRefClick(i.ref); }} data-tip={`Reference @${i.ref} in the chat`}>{mark(i.ref)}</button>
            <span className="tree-title">{mark(i.title)}</span>
            {jira?.has(i.ref) && <button type="button" className="tree-jira" tabIndex={-1} title={`Open ${jira.get(i.ref)!.key} in Jira`} onClick={(e) => { e.stopPropagation(); onJira?.(jira.get(i.ref)!.url); }}>{jira.get(i.ref)!.key}</button>}
          </div>
        );
      })}
    </div>
  );
}
