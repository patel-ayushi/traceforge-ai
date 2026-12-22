import type { Approval } from '@agent/repo';
import type { VersionRecord } from '@agent/schemas';
import { buildDesignPdf } from '@app/designPdf';
import { decorateMermaid } from '@diagram/decorate';
import { diagramPng } from '../DiagramViewer';

/** Builds the design PDF in the browser from a stored version (hosted app; the local app prints through Chrome). */
export async function designPdf(o: { title: string; prdFileName: string; version: VersionRecord; approval: Approval | null; model: string; onProgress?: (done: number, total: number) => void }): Promise<{ blob: Blob; name: string }> {
  const { components, platform } = o.version.state.architecture;
  const bytes = await buildDesignPdf({
    ...o,
    diagram: async (code) => {
      const r = await diagramPng(decorateMermaid(code, components, platform.cloudKey), 2200, 1.5);
      return { bytes: new Uint8Array(await r.blob.arrayBuffer()), width: r.width, height: r.height };
    },
  });
  const product = (o.version.state.analysis.productName || o.title).replace(/[^A-Za-z0-9]+/g, '-').replace(/^-|-$/g, '').slice(0, 60);
  return { blob: new Blob([bytes as BlobPart], { type: 'application/pdf' }), name: `${product}-system-design-v${o.version.version}${o.approval ? '-approved' : '-draft'}.pdf` };
}
