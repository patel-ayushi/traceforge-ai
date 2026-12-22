import type { PlanDoc } from '../../src/agent/plan/types';
import { readSample, SAMPLE_INFO } from '../../src/forge/samples';

const plan = (id: string): PlanDoc => ({ ...readSample(SAMPLE_INFO.find((s) => s.id === id)!).plans.at(-1)!.doc });
/** Synthetic seven-item plan (one item per work type). */
export const integrationDoc = () => plan('integration-test');
/** The bundled example: a genuine, previously generated plan with more than 100 items. */
export const orderlyDoc = () => plan('orderly');
