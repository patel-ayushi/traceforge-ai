import { describe, expect, it } from 'vitest';
import { load } from './helpers';
import { applyChange, compareVersions, manualEdit, restoreVersion, PatchError } from '../src/core/studio';
import { classify, deterministicAnswer } from '../src/core/conversation';
import { SECTION_DEFS } from '../src/core/document';
import { decisionBySlot } from '../src/core/architect';
import type { DesignState } from '../src/core/studio';

const relay = load('relay');
const orderly = load('orderly');

describe('Architecture engine', () => {
  it('renders all 32 named sections', () => {
    expect(SECTION_DEFS).toHaveLength(32);
    expect(relay.sections.map((s) => s.id)).toEqual(SECTION_DEFS.map((d) => d.id));
    for (const s of relay.sections) expect(s.blocks.length).toBeGreaterThan(0);
  });

  it('produces distinct designs for the two sample PRDs', () => {
    expect(relay.model.cloud).toBe('azure');
    expect(orderly.model.cloud).toBe('aws');
    expect(relay.model.stack.primaryDb).not.toBe(orderly.model.stack.primaryDb);
    expect(relay.model.stack.realtime).toBeTruthy();
    expect(orderly.model.stack.realtime).toBeNull();
    expect(orderly.model.stack.itsm).toBe('servicenow');
    expect(relay.model.stack.itsm).toBeNull();
  });

  it('eliminates options that fail mandatory requirements before scoring', () => {
    const db = decisionBySlot(relay.model, 'primaryDb')!;
    const pg = db.alternatives.find((a) => a.option === 'azure-postgres-flex');
    expect(pg?.eliminatedBy).toBeTruthy();
    const commerceDb = decisionBySlot(orderly.model, 'primaryDb')!;
    expect(commerceDb.alternatives.find((a) => a.option === 'aws-dynamodb')?.eliminatedBy).toMatch(/ACID|transaction/i);
  });

  it('respects PRD-mandated technology and team constraints', () => {
    expect(orderly.model.stack.identity).toBe('okta');
    expect(orderly.model.stack.scm).toMatch(/bitbucket/);
    expect(relay.model.stack.ci).toBe('github-actions');
    expect(relay.model.stack.compute).not.toMatch(/aks|eks|gke|kubernetes/);
  });

  it('uses the strictest percentile latency as the SLO', () => {
    expect(relay.model.slo.latencyP99Ms).toBe(300);
    expect(orderly.model.slo.latencyP99Ms).toBe(400);
  });

  it('marks infrastructure that is not needed as N/A with a reason', () => {
    for (const n of orderly.model.notApplicable) expect(n.reason.length).toBeGreaterThan(10);
    expect(orderly.model.notApplicable.map((n) => n.slot)).toEqual(expect.arrayContaining(['realtime']));
  });
});

describe('Conversational design changes', () => {
  it('never mutates the design for questions', () => {
    const before = JSON.stringify(relay.revision);
    for (const q of ['Why did you choose a queue instead of Kafka?', 'What happens when a region fails?', 'How will this system handle ten million users?', 'Which requirement caused Azure Cosmos DB?']) {
      expect(classify(q, relay.revision).kind).toBe('question');
      const a = deterministicAnswer(q, relay.revision);
      expect(a.text.length).toBeGreaterThan(40);
    }
    expect(JSON.stringify(relay.revision)).toBe(before);
  });

  it('answers the Kafka question from computed scores', () => {
    const a = deterministicAnswer('Why did you choose a queue instead of Kafka?', relay.revision);
    expect(a.text).toMatch(/Kafka/);
    expect(a.comparison?.rows.length).toBeGreaterThan(3);
  });

  it('applies a modification directly as a new immutable revision with changed sections', () => {
    const intent = classify('Add a requirement that members can replay message history', relay.revision);
    expect(intent.kind).toBe('modify');
    if (intent.kind !== 'modify') return;
    const { revision } = applyChange(relay.state, intent.ops, 'replay', 'deterministic');
    expect(revision.version).toBe(2);
    expect(revision.changes!.decisionChanges.some((d) => d.id === 'ADR-007')).toBe(true);
    expect(revision.model.stack.messaging).not.toBe(relay.model.stack.messaging);
    expect(revision.changes!.changedSections.length).toBeGreaterThan(3);
    expect(relay.revision.model.stack.messaging).toBe('azure-service-bus'); // original untouched
  });

  it('asks a clarifying question for ambiguous requests', () => {
    expect(classify('make it better', relay.revision).kind).toBe('clarify');
  });

  it('refuses no-op changes instead of creating empty versions', () => {
    const intent = classify('Use GitHub Actions', relay.revision);
    if (intent.kind !== 'modify') return expect(intent.kind).toBe('modify');
    expect(() => applyChange(relay.state, intent.ops, 'x', 'deterministic')).toThrow(PatchError);
  });

  it('flags conflicts with mandatory requirements instead of silently accepting them', () => {
    const add = classify('Add a requirement that members can replay message history', relay.revision);
    if (add.kind !== 'modify') return expect(add.kind).toBe('modify');
    const v2 = applyChange(relay.state, add.ops, 'replay', 'deterministic').revision;
    const pin = classify('Use Azure Service Bus instead of Azure Event Hubs', v2);
    if (pin.kind !== 'modify') return expect(pin.kind).toBe('modify');
    const { revision } = applyChange({ ...relay.state, revisions: [relay.revision, v2] }, pin.ops, 'service bus', 'deterministic');
    const msg = revision.model.decisions.find((d) => d.slot === 'messaging')!;
    expect(msg.status).toBe('conflict');
    expect(msg.conflict).toMatch(/replay|FR-/i);
    expect(revision.changes!.conflicts.length).toBeGreaterThan(0);
  });

  it('recalculates capacity when an assumption changes', () => {
    const intent = classify('Set daily active users to 5 million', relay.revision);
    if (intent.kind !== 'modify') return expect(intent.kind).toBe('modify');
    const { revision } = applyChange(relay.state, intent.ops, 'dau', 'deterministic');
    expect(revision.model.assumptions.find((a) => a.key === 'dau')?.provenance).toBe('user');
    expect(revision.changes!.capacityChanges.length).toBeGreaterThan(0);
  });

  it('supports undo/restore and compare without deleting history', () => {
    const intent = classify('Use Jenkins instead of GitHub Actions', relay.revision);
    if (intent.kind !== 'modify') return expect(intent.kind).toBe('modify');
    const v2 = applyChange(relay.state, intent.ops, 'jenkins', 'deterministic').revision;
    const state: DesignState = { ...relay.state, revisions: [relay.revision, v2] };
    const v3 = restoreVersion(state, 1, 'deterministic', 'undo').revision;
    expect(v3.version).toBe(3);
    expect(v3.model.stack.ci).toBe('github-actions');
    const diff = compareVersions(relay.prd, relay.revision, v2);
    expect(diff.some((s) => s.id === 'sec-cicd')).toBe(true);
  });

  it('keeps manual edits and flags them stale when generated content changes', () => {
    const edited = manualEdit(relay.state, 'sec-cicd', 'Our own CI notes', 'deterministic').revision;
    const s2: DesignState = { ...relay.state, revisions: [relay.revision, edited] };
    const intent = classify('Use Jenkins instead of GitHub Actions', edited);
    if (intent.kind !== 'modify') return expect(intent.kind).toBe('modify');
    const { sections, revision } = applyChange(s2, intent.ops, 'jenkins', 'deterministic');
    const cicd = sections.find((s) => s.id === 'sec-cicd')!;
    expect(cicd.manual?.text).toBe('Our own CI notes');
    expect(cicd.manual?.stale).toBe(true);
    expect(revision.changes!.notes.some((n) => /manual edit/i.test(n))).toBe(true);
  });
});
