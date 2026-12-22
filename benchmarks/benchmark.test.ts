import { describe, expect, it } from 'vitest';
import { runBenchmark } from './run';

describe('coverage benchmark (properties that must hold; figures are reported, not asserted)', () => {
  const res = runBenchmark() as { samples: Record<string, any> };
  for (const [name, v] of Object.entries(res.samples)) {
    it(`${name}: produces bounded, computed figures`, () => {
      expect(v.inventory.recall).toBeGreaterThan(0);
      expect(v.inventory.recall).toBeLessThanOrEqual(100);
      for (const a of v.ablation) {
        expect(a.coverageAfter).toBeLessThan(v.coverageAfterRefinement);
        expect(a.flagged).toBeGreaterThan(0);
      }
    });
    it(`${name}: never raises a gap where no evidencing work was removed`, () => {
      for (const a of v.ablation) expect(a.precision).toBe(100);
    });
    it(`${name}: judges coverage on acceptance criteria, not titles`, () => {
      expect(v.robustness.falseGapsWithNeutralTitles).toBe(0);
    });
  }
});
