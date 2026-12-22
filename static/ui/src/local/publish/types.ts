import type { publicationView } from '@publish/publisher';
import type { Preflight } from '@publish/mapping';

/** Types shared with the hosted backend. */
export type PublicationView = ReturnType<typeof publicationView> & { repeated?: boolean };
export interface PublicationInfo {
  id: string;
  planVersion: number;
  jiraKey: string;
  jiraName: string;
  startedAt: string;
  status: PublicationView['status'];
  created: number;
  total: number;
}
export interface PublishPreview extends Preflight {
  plan: { version: number; approvedAt: string; latest: number; status: string };
  design: { version: number; approvedAt: string };
  product: string;
  files: { id: 'prd' | 'design'; label: string; name: string; mime: string; size: number; status: string; note?: string }[];
  existing: { id: string; status: PublicationView['status']; created: number; total: number } | null;
  earlier: { planVersion: number; created: number }[];
}
