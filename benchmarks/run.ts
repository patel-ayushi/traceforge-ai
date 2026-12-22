/**
 * TraceForge coverage benchmark. Every number printed here is computed by running the engine; nothing is hard-coded.
 *
 *   A. Inventory recall: share of an expert checklist that the independent obligation inventory contains.
 *   B. Ablation (monitoring / security / DR / random): remove work items, recompute coverage, and score the auditor's
 *      gap detection against ground truth from the pre-removal evidence map.
 *   C. Mutation: weaken acceptance criteria of evidencing items to "Done" — the auditor must stop counting them.
 *   D. Robustness: replace item titles with neutral text but keep acceptance criteria — the auditor must NOT raise
 *      false gaps (coverage is judged on acceptance criteria evidence, not titles).
 */
import { writeFileSync, mkdirSync } from 'node:fs';
import { join } from 'node:path';
import { load } from '../tests/helpers';
import { buildPlan, recompute } from '../src/core/coverage';
import type { WorkItem } from '../src/core/types';
import { CHECKLISTS } from './fixtures';

type Sample = 'relay' | 'orderly';
const pct = (a: number, b: number) => (b === 0 ? null : Math.round((a / b) * 1000) / 10);

function rng(seed: number) {
  return () => ((seed = (seed * 1664525 + 1013904223) % 4294967296) / 4294967296);
}

export function runBenchmark() {
  const out: Record<string, unknown> = { generatedAt: new Date().toISOString(), engine: 'deterministic (no LLM)', samples: {} };
  for (const name of ['relay', 'orderly'] as Sample[]) {
    const s = load(name);
    const plan = buildPlan('bench', 1, s.model, s.reqs);
    const applicable = plan.obligations.filter((o) => o.applicability === 'applicable');
    const fullBefore = new Map(plan.coverage.results.map((r) => [r.obligationId, r]));

    // A. Inventory recall
    const text = plan.obligations.map((o) => `${o.id} ${o.statement}`);
    const concepts = CHECKLISTS[name].map((c) => ({ id: c.id, label: c.label, found: text.some((t) => c.match.test(t)) }));
    const matchedObl = plan.obligations.filter((o) => CHECKLISTS[name].some((c) => c.match.test(`${o.id} ${o.statement}`))).length;

    // B. Ablation by discipline + random
    const ablate = (label: string, removeIds: Set<string>) => {
      const kept = plan.items.filter((i) => !removeIds.has(i.id) && !removeIds.has(i.parentId ?? ''));
      const keptIds = new Set(kept.map((i) => i.id));
      const after = recompute(plan, kept, s.reqs, s.model).coverage;
      // ground truth: an obligation is truly impacted when none of its pre-removal evidencing items survive
      const truth = new Set(applicable.filter((o) => { const r = fullBefore.get(o.id); return r && r.status === 'full' && r.itemIds.length > 0 && !r.itemIds.some((id) => keptIds.has(id)); }).map((o) => o.id));
      const flagged = new Set(after.results.filter((r) => fullBefore.get(r.obligationId)?.status === 'full' && r.status !== 'full' && r.status !== 'not-applicable').map((r) => r.obligationId));
      const tp = [...flagged].filter((id) => truth.has(id)).length;
      const partiallyImpacted = [...flagged].filter((id) => !truth.has(id) && fullBefore.get(id)!.itemIds.some((x) => !keptIds.has(x))).length;
      const substitutes = applicable.filter((o) => truth.has(o.id) && !flagged.has(o.id)).map((o) => { const r = after.results.find((x) => x.obligationId === o.id)!; return `${o.statement} ← “${kept.find((i) => i.id === r.itemIds[0])?.title}”`; });
      return {
        experiment: label, substitutes, removedItems: plan.items.length - kept.length, trulyUncovered: truth.size, flagged: flagged.size,
        recall: pct(tp, truth.size), precision: pct(tp + partiallyImpacted, flagged.size), strictPrecision: pct(tp, flagged.size),
        coverageBefore: plan.coverage.overall.percent, coverageAfter: after.overall.percent, criticalGapsAfter: after.criticalGaps.length,
      };
    };
    const byDisc = (d: string[]) => new Set(plan.items.filter((i) => d.includes(i.discipline) && i.type !== 'Initiative').map((i) => i.id));
    const r = rng(42);
    const leaves = plan.items.filter((i) => i.type === 'Task' || i.type === 'Story');
    const randomSets = Array.from({ length: 5 }, () => new Set(leaves.filter(() => r() < 0.15).map((i) => i.id)));
    const ablation = [
      ablate('remove monitoring & observability', byDisc(['observability'])),
      ablate('remove security & compliance', byDisc(['security'])),
      ablate('remove reliability & DR', byDisc(['reliability'])),
      ablate('remove incident & operations', byDisc(['incident'])),
      ...randomSets.map((set, k) => ablate(`remove random 15% of tasks/stories (seed ${k + 1})`, set)),
    ];

    // C. Mutation: weaken acceptance criteria
    const evid = applicable.map((o) => fullBefore.get(o.id)!).filter((x) => x.status === 'full' && x.itemIds.length);
    const sampleObl = evid.filter((_, i) => i % 3 === 0);
    let detected = 0;
    for (const res of sampleObl) {
      const ids = new Set(res.itemIds);
      const weakened: WorkItem[] = plan.items.map((i) => (ids.has(i.id) ? { ...i, acceptanceCriteria: ['Done'], subtasks: undefined } as WorkItem : i)).filter((i) => !(i.parentId && ids.has(i.parentId) && i.type === 'Sub-task'));
      const after = recompute(plan, weakened, s.reqs, s.model).coverage;
      if (after.results.find((x) => x.obligationId === res.obligationId)!.status !== 'full') detected++;
    }

    // D. Robustness: neutral titles, same acceptance criteria
    const neutral = plan.items.map((i, k) => (i.type === 'Initiative' ? i : { ...i, title: `Work package ${k + 1}`, description: '' }));
    const robust = recompute(plan, neutral, s.reqs, s.model).coverage;
    const falseGaps = robust.results.filter((x) => fullBefore.get(x.obligationId)?.status === 'full' && x.status !== 'full').length;

    (out.samples as Record<string, unknown>)[name] = {
      prd: s.prd.title, requirements: s.reqs.length, obligations: plan.obligations.length, applicable: applicable.length,
      workItems: plan.items.length, coverageFirstPass: plan.coverage.iterations[0].percent, coverageAfterRefinement: plan.coverage.overall.percent,
      inventory: { checklistSize: concepts.length, found: concepts.filter((c) => c.found).length, recall: pct(concepts.filter((c) => c.found).length, concepts.length), missing: concepts.filter((c) => !c.found).map((c) => c.label), obligationsMatchingChecklist: pct(matchedObl, plan.obligations.length) },
      ablation,
      mutation: { obligationsTested: sampleObl.length, detected, detectionRate: pct(detected, sampleObl.length) },
      robustness: { falseGapsWithNeutralTitles: falseGaps, of: evid.length, coverageWithNeutralTitles: robust.overall.percent },
    };
  }
  return out;
}

function md(res: ReturnType<typeof runBenchmark>): string {
  const L: string[] = ['# TraceForge coverage benchmark — results', '', `Generated ${res.generatedAt} · engine: ${res.engine}. Re-run with \`npm run bench\`.`, '',
    '> Honest scope: two sample PRDs written for this project, and expert checklists written by the same team. These figures show the auditor behaves as designed on these inputs; they are **not** evidence of universal completeness.', ''];
  for (const [name, v] of Object.entries(res.samples as Record<string, any>)) {
    L.push(`## ${v.prd}`, '', `${v.requirements} requirements → ${v.obligations} obligations (${v.applicable} applicable) → ${v.workItems} work items. Coverage: first pass ${v.coverageFirstPass}% → after refinement ${v.coverageAfterRefinement}%.`, '');
    L.push(`**A. Inventory recall vs expert checklist:** ${v.inventory.found}/${v.inventory.checklistSize} = **${v.inventory.recall}%**. ${v.inventory.obligationsMatchingChecklist}% of generated obligations match a checklist concept (the rest are PRD-specific requirement obligations or concepts the checklist does not list).`, '');
    if (v.inventory.missing.length) L.push(`Not in the inventory: ${v.inventory.missing.join('; ')}.`, '');
    L.push('**B. Ablation — gap detection by the auditor**', '', '| Experiment | Items removed | Truly uncovered | Flagged | Recall | Precision | Strict precision | Coverage after |', '|---|---|---|---|---|---|---|---|');
    for (const a of v.ablation) L.push(`| ${a.experiment} | ${a.removedItems} | ${a.trulyUncovered} | ${a.flagged} | ${a.recall ?? 'n/a'}% | ${a.precision ?? 'n/a'}% | ${a.strictPrecision ?? 'n/a'}% | ${a.coverageAfter}% |`);
    const subs = v.ablation.flatMap((a: any) => a.substitutes).filter((x: string, i: number, arr: string[]) => arr.indexOf(x) === i);
    if (subs.length) L.push('', `<details><summary>${subs.length} undetected cases — the auditor accepted another remaining item as evidence (judge for yourself whether each substitute is legitimate)</summary>`, '', ...subs.map((x: string) => `- ${x}`), '', '</details>');
    L.push('', 'Recall counts an obligation as truly uncovered when every item that evidenced it before removal is gone; a miss means the auditor found substitute evidence in another remaining item. Precision counts a flag as correct when at least one of the obligation\'s evidencing items was removed; strict precision only when all were.', '');
    L.push(`**C. Mutation (acceptance criteria weakened to "Done"):** ${v.mutation.detected}/${v.mutation.obligationsTested} detected = **${v.mutation.detectionRate}%**.`, '');
    L.push(`**D. Robustness (titles replaced with "Work package N", criteria unchanged):** ${v.robustness.falseGapsWithNeutralTitles} false gaps out of ${v.robustness.of} covered obligations; coverage ${v.robustness.coverageWithNeutralTitles}%.`, '');
  }
  return L.join('\n');
}

if (process.argv[1]?.endsWith('run.ts')) {
  const res = runBenchmark();
  mkdirSync(join(__dirname, 'results'), { recursive: true });
  writeFileSync(join(__dirname, 'results', 'latest.json'), JSON.stringify(res, null, 2));
  writeFileSync(join(__dirname, 'RESULTS.md'), md(res));
  console.log(md(res));
}
