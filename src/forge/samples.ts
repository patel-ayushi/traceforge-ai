import { gunzipSync } from 'node:zlib';
import type { PlanRecord } from '../agent/plan/types';
import type { Approval } from '../agent/repo';
import type { Project, VersionRecord } from '../agent/schemas';
import type { Store } from '../app/store';
import integration from './samples/integration-test.json';
import orderly from './samples/orderly.json';
import { createProjectRecords } from './hostedRepo';
import { putPacked } from './packed';

/**
 * Bundled example projects. Loading one always creates a NEW project owned by the person who loads it; existing
 * projects are never touched. The content is a genuine, previously generated TraceForge result and is labelled so.
 */
export interface SampleBundle {
  project: Pick<Project, 'title' | 'prd'>;
  prdText: string;
  versions: Omit<VersionRecord, 'projectId'>[];
  approvals: Omit<Approval, 'projectId'>[];
  plans: Omit<PlanRecord, 'projectId'>[];
}
interface Info {
  id: string;
  title: string;
  description: string;
  label: string;
  developmentOnly?: boolean;
  z: string;
}

export const SAMPLE_INFO: Info[] = [
  { id: 'orderly', title: 'Orderly: e-commerce order management', description: 'A finished example: approved system design and a draft engineering plan, generated earlier by TraceForge AI. No AI usage is needed to open it.', label: 'Previously generated example', z: orderly.z },
  { id: 'integration-test', title: '[TraceForge Integration Test] Seven-item plan', description: 'Synthetic data for checking Jira publishing. Development environment only.', label: 'Synthetic integration test', developmentOnly: true, z: integration.z },
];

export const readSample = (i: Info): SampleBundle => JSON.parse(gunzipSync(Buffer.from(i.z, 'base64')).toString('utf8')) as SampleBundle;

export async function loadSample(store: Store, accountId: string, info: Info): Promise<string> {
  const s = readSample(info);
  const uid = (p: string) => `${p}_${globalThis.crypto.randomUUID().replace(/-/g, '').slice(0, 16)}`;
  const id = uid('prj');
  const planId = uid('plan');
  const now = new Date().toISOString();
  const versions: VersionRecord[] = s.versions.map((v) => ({ ...v, projectId: id }));
  const approvals: Approval[] = s.approvals.map((a) => ({ ...a, projectId: id }));
  const plans: PlanRecord[] = s.plans.map((p) => ({ ...p, projectId: id, planId, doc: { ...p.doc, projectId: id, planId } }));
  const prd = s.project.prd;
  await putPacked(store, `src:${id}`, s.prdText);
  const project: Project = { id, title: s.project.title, createdAt: now, updatedAt: now, status: 'ready', currentVersion: Math.max(...versions.map((v) => v.version)), approvedVersion: Math.max(...approvals.map((a) => a.version)), prd, meta: { sampleId: info.id, fileName: prd.fileName, format: prd.format, recommendations: [], usage: { requests: 0, promptTokens: 0, completionTokens: 0, cachedRequests: 0 } } };
  await createProjectRecords(store, {
    project, owner: accountId, versions, approvals, plans,
    messages: [{ id: uid('msg'), projectId: id, role: 'assistant', at: now, kind: 'answer', version: project.currentVersion, text: `This is a **${info.label.toLowerCase()}**. The design was not generated just now. You can question it, change it and approve new versions like in any other project.` }],
    planMessages: plans.length ? [{ id: uid('pmsg'), projectId: id, role: 'assistant', at: now, kind: 'info', planVersion: plans.at(-1)!.version, text: `This engineering plan is part of a **${info.label.toLowerCase()}**. Review it before you approve it.` }] : [],
    prdFile: { key: `kv:${id}`, name: prd.fileName, mime: 'text/markdown', size: Buffer.byteLength(s.prdText) },
    sample: { id: info.id, label: info.label },
  });
  return id;
}
