import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { parsePrd } from '../src/core/parse';
import { analyzePrd } from '../src/core/requirements';
import { buildRevision, initialInputs } from '../src/core/studio';
import type { DesignState } from '../src/core/studio';

export const SAMPLES = { relay: 'relay-chat-prd.md', orderly: 'orderly-oms-prd.md' } as const;

export function sampleText(name: keyof typeof SAMPLES): string {
  return readFileSync(join(__dirname, '..', 'samples', SAMPLES[name]), 'utf8');
}

export function load(name: keyof typeof SAMPLES) {
  const prd = parsePrd(sampleText(name), { fileName: SAMPLES[name], format: 'md' });
  const analysis = analyzePrd(prd);
  const { revision, sections } = buildRevision(prd, initialInputs(analysis.requirements, analysis.issues), 1, 'system', 'Initial', null, 'deterministic');
  const state: DesignState = { runId: 'test', prd, revisions: [revision] };
  return { prd, analysis, revision, sections, state, model: revision.model, reqs: analysis.requirements };
}
