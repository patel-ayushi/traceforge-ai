import fs from 'node:fs';
import { PDFDocument } from 'pdf-lib';
import { describe, expect, it } from 'vitest';
import { winAnsi } from '../../src/app/pdf';
import { buildDesignPdf } from '../../src/app/designPdf';
import { readSample, SAMPLE_INFO } from '../../src/forge/samples';

const PNG = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==', 'base64');

it('typographic hyphens and spaces survive the PDF font encoding', () => {
  expect(winAnsi('read\u2011only us\u2011east\u20111 10\u202fms 10\u207b¹ \u2212 ﬁ')).toBe('read-only us-east-1 10 ms 10-¹ - fi');
});

describe('design PDF without a headless browser', () => {
  it('renders the approved version with every section and diagram', async () => {
    const s = readSample(SAMPLE_INFO[0]);
    const v = s.versions.at(-1)!;
    let diagrams = 0;
    const bytes = await buildDesignPdf({ title: 'x', prdFileName: 'orderly.md', version: { ...v, projectId: 'p' }, approval: { ...s.approvals[0], projectId: 'p' }, model: 'm', diagram: async () => { diagrams++; return { bytes: new Uint8Array(PNG), width: 1, height: 1 }; } });
    if (process.env.PDF_OUT) fs.writeFileSync(process.env.PDF_OUT, bytes);
    const doc = await PDFDocument.load(bytes);
    expect(Buffer.from(bytes.subarray(0, 5)).toString()).toBe('%PDF-');
    expect(doc.getPageCount()).toBeGreaterThan(15);
    expect(doc.getTitle()).toMatch(/System Design v2/);
    expect(diagrams).toBeGreaterThan(3);
  });
  it('still produces a document when a diagram cannot be rendered', async () => {
    const s = readSample(SAMPLE_INFO[0]);
    const bytes = await buildDesignPdf({ title: 'x', prdFileName: 'p.md', version: { ...s.versions[0], projectId: 'p' }, approval: null, model: 'm', diagram: async () => { throw new Error('no canvas'); } });
    expect((await PDFDocument.load(bytes)).getPageCount()).toBeGreaterThan(10);
  });
  it('bundled examples contain no credentials, local paths or conversations', () => {
    for (const i of SAMPLE_INFO) {
      const t = JSON.stringify(readSample(i));
      expect(t).not.toMatch(/gsk_|\/Users\/|"messages"/);
    }
  });
});
