import { describe, expect, it } from 'vitest';
import { load } from './helpers';
import { buildPlan, computeCoverage, recompute, withoutCoveringItems, correctiveItem } from '../src/core/coverage';
import { buildObligations } from '../src/core/obligations';
import { generateWorkItems, planTotals } from '../src/core/decompose';

const relay = load('relay');
const orderly = load('orderly');
const FIB = [1, 2, 3, 5, 8, 13];

describe('Engineering decomposition', () => {
  const items = generateWorkItems({ runId: 'r', version: 1, model: relay.model, requirements: relay.reqs });

  it('builds a valid hierarchy with one initiative and parents that exist', () => {
    const ids = new Set(items.map((i) => i.id));
    expect(items.filter((i) => i.type === 'Initiative')).toHaveLength(1);
    for (const i of items) if (i.parentId) expect(ids.has(i.parentId)).toBe(true);
    for (const i of items.filter((x) => x.type === 'Epic')) expect(items.find((p) => p.id === i.parentId)?.type).toBe('Initiative');
    for (const i of items.filter((x) => x.type === 'Sub-task')) expect(['Story', 'Task']).toContain(items.find((p) => p.id === i.parentId)?.type);
    expect(ids.size).toBe(items.length);
  });

  it('gives every work item the required quality fields', () => {
    for (const i of items) {
      expect(i.title.length).toBeGreaterThan(5);
      expect(i.acceptanceCriteria.length).toBeGreaterThan(0);
      expect(i.role).toBeTruthy();
      expect(i.sourceVersion).toBe(1);
      if (i.type === 'Story' || i.type === 'Task') {
        expect(i.definitionOfDone.length).toBeGreaterThan(0);
        expect(FIB).toContain(i.points);
        expect(i.hours!.low).toBeLessThanOrEqual(i.hours!.high);
        expect(i.estimateRationale).toBeTruthy();
      }
    }
  });

  it('does not double count sub-task estimates', () => {
    const totals = planTotals(items);
    const expected = items.filter((i) => i.type !== 'Sub-task').reduce((a, i) => a + (i.points ?? 0), 0);
    expect(totals.points).toBe(expected);
  });

  it('never invents bugs without evidence', () => {
    expect(items.filter((i) => i.type === 'Bug')).toHaveLength(0);
  });

  it('is stable: the same design yields the same work item IDs', () => {
    const again = generateWorkItems({ runId: 'r', version: 1, model: relay.model, requirements: relay.reqs });
    expect(again.map((i) => i.id)).toEqual(items.map((i) => i.id));
  });

  it('uses the organisation defaults only where appropriate', () => {
    const orderlyItems = generateWorkItems({ runId: 'r', version: 1, model: orderly.model, requirements: orderly.reqs });
    const text = (xs: typeof items) => xs.map((i) => `${i.title} ${i.acceptanceCriteria.join(' ')}`).join(' ');
    expect(text(orderlyItems)).toMatch(/Jenkins/);
    expect(text(orderlyItems)).toMatch(/ServiceNow/);
    expect(text(items)).not.toMatch(/ServiceNow/); // chat PRD has no change-management requirement
    expect(text(items)).toMatch(/GitHub Actions/); // PRD preference beats the Jenkins default
  });
});

describe('Engineering coverage intelligence', () => {
  it('builds the obligation inventory independently of the backlog', () => {
    const obligations = buildObligations(relay.model, relay.reqs);
    expect(obligations.length).toBeGreaterThan(100);
    const disciplines = new Set(obligations.map((o) => o.discipline));
    expect(disciplines.size).toBe(12);
    for (const o of obligations) {
      if (o.applicability !== 'applicable') expect(o.naReason?.length ?? 0).toBeGreaterThan(10);
      else expect(o.evidence.length).toBeGreaterThan(0);
    }
  });

  it('computes coverage % exactly as full applicable / applicable', () => {
    const plan = buildPlan('r', 1, relay.model, relay.reqs, { autoCorrect: false });
    const c = plan.coverage;
    const applicable = plan.obligations.filter((o) => o.applicability === 'applicable').length;
    const full = c.results.filter((r) => r.status === 'full').length;
    expect(c.overall.applicable).toBe(applicable);
    expect(c.overall.full).toBe(full);
    expect(c.overall.percent).toBeCloseTo(Math.round((full / applicable) * 1000) / 10, 5);
    expect(c.overall.percent).toBeLessThan(100); // the first pass genuinely misses some obligations
  });

  it('closes gaps with a bounded refinement loop and records every iteration', () => {
    const plan = buildPlan('r', 1, relay.model, relay.reqs);
    expect(plan.coverage.iterations.length).toBeGreaterThan(1);
    expect(plan.coverage.iterations.length).toBeLessThanOrEqual(4);
    expect(plan.coverage.iterations.at(-1)!.percent).toBeGreaterThan(plan.coverage.iterations[0].percent);
    expect(plan.items.some((i) => i.origin === 'corrective')).toBe(true);
  });

  it('detects a controlled missing obligation, keeps the critical gap visible, and recovers with a corrective item', () => {
    const plan = buildPlan('r', 1, relay.model, relay.reqs);
    const target = plan.obligations.find((o) => o.id === 'OBL-OBS-queue-alerts')!;
    expect(target.criticality).toBe('critical');
    const { items, removed } = withoutCoveringItems(plan, [target.id]);
    expect(removed.length).toBeGreaterThan(0);
    const gapped = recompute(plan, items, relay.reqs, relay.model);
    expect(gapped.coverage.overall.percent).toBeLessThan(plan.coverage.overall.percent);
    expect(gapped.coverage.results.find((r) => r.obligationId === target.id)!.status).not.toBe('full');
    expect(gapped.coverage.criticalGaps).toContain(target.id);
    const fix = correctiveItem(target, items, 1);
    const fixed = recompute(plan, [...items, fix], relay.reqs, relay.model);
    expect(fixed.coverage.results.find((r) => r.obligationId === target.id)!.status).toBe('full');
    expect(fixed.coverage.overall.percent).toBe(plan.coverage.overall.percent);
  });

  it('does not count obligations as covered just because a title mentions them', () => {
    const obligations = buildObligations(relay.model, relay.reqs);
    const o = obligations.find((x) => x.id === 'OBL-REL-backup-verify')!;
    const fake = { ...correctiveItem(o, generateWorkItems({ runId: 'r', version: 1, model: relay.model, requirements: relay.reqs }), 1), acceptanceCriteria: ['Done'], id: 'WI-fake' };
    const report = computeCoverage([o], [fake], relay.reqs, relay.model);
    expect(report.results[0].status).not.toBe('full');
  });

  it('reports per-discipline and risk-weighted coverage for both samples', () => {
    for (const s of [relay, orderly]) {
      const plan = buildPlan('r', 1, s.model, s.reqs);
      expect(Object.keys(plan.coverage.byDiscipline)).toHaveLength(12);
      expect(plan.coverage.overall.riskWeightedPercent).toBeGreaterThan(0);
      expect(plan.coverage.functional.applicable).toBeGreaterThan(0);
    }
  });
});
