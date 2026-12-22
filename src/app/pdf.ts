import { PDFDocument, PDFFont, PDFPage, StandardFonts, rgb } from 'pdf-lib';
import type { ArchitectureModel, Block, DesignSection } from '../core/types';
import { techName } from '../core/catalog';

/**
 * Frozen design PDF generated at approval time. Uses the standard PDF fonts (WinAnsi), so text is transliterated
 * to that character set. Mermaid diagrams are included as their source text with a note; the architecture
 * overview is drawn natively as a layered component diagram.
 */

const W = 595.28;
const H = 841.89;
const M = 50;
const INK = rgb(0.09, 0.12, 0.2);
const MUTED = rgb(0.38, 0.42, 0.5);
const ACCENT = rgb(0.18, 0.31, 0.85);
const LINE = rgb(0.85, 0.87, 0.92);

const MAP: Record<string, string> = {
  '—': '-', '–': '-', '‘': "'", '’': "'", '“': '"', '”': '"', '…': '...', '→': '->', '←': '<-', '↔': '<->', '≤': '<=', '≥': '>=', '×': 'x', '•': '-', '·': '-',
  '≈': '~', '≠': '!=', '✓': 'v', '✗': 'x', '▲': '^', '▼': 'v', 'µ': 'u', ' ': ' ', ' ': ' ', ' ': ' ', '−': '-', '⇒': '=>', '∞': 'inf',
};

export function winAnsi(s: string): string {
  return String(s ?? '')
    .replace(/[—–‘’“”…→←↔≤≥×•·≈≠✓✗▲▼µ   −⇒∞]/g, (c) => MAP[c] ?? '?')
    // Typographic hyphens and spaces (models write U+2011 in "read‑only") must not vanish and join words.
    .replace(/[\u2010-\u2015\u2212\u207b]/g, '-')
    .replace(/[\u2000-\u200a\u202f\u205f\u3000]/g, ' ')
    .replace(/[^\x09\x0a\x0d\x20-\x7e\xa0-\xff]/g, (c) => c.normalize('NFKD').replace(/[^\x20-\x7e]/g, ''));
}

export class Writer {
  doc!: PDFDocument;
  page!: PDFPage;
  y = 0;
  font!: PDFFont;
  bold!: PDFFont;
  mono!: PDFFont;
  pageNo = 0;
  constructor(private footer: string) {}

  async init() {
    this.doc = await PDFDocument.create();
    this.font = await this.doc.embedFont(StandardFonts.Helvetica);
    this.bold = await this.doc.embedFont(StandardFonts.HelveticaBold);
    this.mono = await this.doc.embedFont(StandardFonts.Courier);
  }

  newPage() {
    this.page = this.doc.addPage([W, H]);
    this.pageNo++;
    this.y = H - M;
    this.page.drawText(winAnsi(this.footer), { x: M, y: 24, size: 7.5, font: this.font, color: MUTED });
    this.page.drawText(String(this.pageNo), { x: W - M - 10, y: 24, size: 7.5, font: this.font, color: MUTED });
  }

  ensure(h: number) {
    if (this.y - h < M) this.newPage();
  }

  wrap(text: string, font: PDFFont, size: number, width: number): string[] {
    const out: string[] = [];
    for (const raw of winAnsi(text).split('\n')) {
      let line = '';
      for (const word of raw.split(/\s+/)) {
        const cand = line ? `${line} ${word}` : word;
        if (font.widthOfTextAtSize(cand, size) <= width) line = cand;
        else {
          if (line) out.push(line);
          // hard-break very long tokens
          let w = word;
          while (font.widthOfTextAtSize(w, size) > width && w.length > 1) {
            let n = w.length;
            while (n > 1 && font.widthOfTextAtSize(w.slice(0, n), size) > width) n--;
            out.push(w.slice(0, n));
            w = w.slice(n);
          }
          line = w;
        }
      }
      out.push(line);
    }
    return out;
  }

  text(t: string, o: { size?: number; font?: PDFFont; color?: ReturnType<typeof rgb>; indent?: number; gap?: number; width?: number } = {}) {
    const size = o.size ?? 9.5;
    const font = o.font ?? this.font;
    const x = M + (o.indent ?? 0);
    const lines = this.wrap(t, font, size, o.width ?? W - M - x);
    for (const l of lines) {
      this.ensure(size + 3);
      this.page.drawText(l, { x, y: this.y - size, size, font, color: o.color ?? INK });
      this.y -= size + 3;
    }
    this.y -= o.gap ?? 4;
  }

  table(columns: string[], rows: string[][], caption?: string) {
    if (caption) this.text(caption, { font: this.bold, size: 8.5, color: MUTED, gap: 2 });
    const size = 7.5;
    const width = W - 2 * M;
    const lens = columns.map((c, i) => Math.max(c.length, ...rows.map((r) => Math.min(60, String(r[i] ?? '').length))));
    const total = lens.reduce((a, b) => a + b, 0) || 1;
    const widths = lens.map((l) => Math.max(40, (l / total) * width));
    const scale = width / widths.reduce((a, b) => a + b, 0);
    for (let i = 0; i < widths.length; i++) widths[i] *= scale;
    const drawRow = (cells: string[], header: boolean) => {
      const wrapped = cells.map((c, i) => this.wrap(String(c ?? ''), header ? this.bold : this.font, size, widths[i] - 6));
      const h = Math.max(...wrapped.map((w) => w.length)) * (size + 2) + 5;
      this.ensure(h);
      if (header) this.page.drawRectangle({ x: M, y: this.y - h, width, height: h, color: rgb(0.94, 0.95, 0.98) });
      let x = M;
      wrapped.forEach((lines, i) => {
        lines.forEach((l, j) => this.page.drawText(l, { x: x + 3, y: this.y - 3 - (j + 1) * (size + 2) + 2, size, font: header ? this.bold : this.font, color: INK }));
        x += widths[i];
      });
      this.page.drawLine({ start: { x: M, y: this.y - h }, end: { x: M + width, y: this.y - h }, thickness: 0.5, color: LINE });
      this.y -= h;
    };
    drawRow(columns, true);
    for (const r of rows.slice(0, 120)) drawRow(r, false);
    if (rows.length > 120) this.text(`(${rows.length - 120} more rows in the interactive design)`, { size: 7.5, color: MUTED });
    this.y -= 6;
  }

  architecture(m: ArchitectureModel) {
    const layers: [string, string[]][] = [
      ['Clients & edge', ['client', 'edge', 'gateway']],
      ['Services', ['service', 'worker']],
      ['Data & messaging', ['datastore', 'cache', 'queue', 'stream']],
      ['External & platform', ['external', 'platform']],
    ];
    const rowH = 46;
    const needed = layers.length * (rowH + 18) + 10;
    this.ensure(needed);
    for (const [label, kinds] of layers) {
      const comps = m.components.filter((c) => kinds.includes(c.kind)).slice(0, 8);
      this.page.drawText(winAnsi(label), { x: M, y: this.y - 9, size: 8, font: this.bold, color: MUTED });
      this.y -= 13;
      const n = Math.max(1, comps.length);
      const bw = (W - 2 * M - (n - 1) * 6) / n;
      comps.forEach((c, i) => {
        const x = M + i * (bw + 6);
        this.page.drawRectangle({ x, y: this.y - rowH, width: bw, height: rowH, borderColor: ACCENT, borderWidth: 0.8, color: rgb(0.96, 0.97, 1) });
        const nameLines = this.wrap(c.name, this.bold, 7, bw - 8).slice(0, 2);
        nameLines.forEach((l, j) => this.page.drawText(l, { x: x + 4, y: this.y - 11 - j * 9, size: 7, font: this.bold, color: INK }));
        const tech = this.wrap(TECHN(c.tech), this.font, 6.5, bw - 8).slice(0, 2);
        tech.forEach((l, j) => this.page.drawText(l, { x: x + 4, y: this.y - 31 - j * 8, size: 6.5, font: this.font, color: MUTED }));
      });
      this.y -= rowH + 5;
    }
    this.text(`Deployment: ${m.cloud.toUpperCase()} · ${m.regionMode} · ${m.regions.join(', ')}`, { size: 7.5, color: MUTED });
  }
}

function TECHN(id: string): string {
  try {
    return techName(id) || id;
  } catch {
    return id;
  }
}

export interface PdfMeta {
  systemName: string;
  prdTitle: string;
  version: number;
  approvedAt: string;
  approvedBy: string;
  contentHash: string;
  simulatedNote?: string;
}

export async function designPdf(sections: DesignSection[], model: ArchitectureModel, meta: PdfMeta): Promise<Uint8Array> {
  const w = new Writer(`TraceForge AI · ${meta.systemName} · approved design v${meta.version} · ${meta.contentHash}`);
  await w.init();
  w.doc.setTitle(winAnsi(`${meta.systemName} — System Design v${meta.version}`));
  w.doc.setProducer('TraceForge AI');
  w.doc.setCreator('TraceForge AI');
  w.newPage();
  w.y -= 120;
  w.text('SYSTEM DESIGN', { size: 10, font: w.bold, color: ACCENT, gap: 6 });
  w.text(meta.systemName, { size: 24, font: w.bold, gap: 10 });
  w.text(`Source PRD: ${meta.prdTitle}`, { size: 11, color: MUTED });
  w.text(`Approved version: v${meta.version}`, { size: 11, color: MUTED });
  w.text(`Approved: ${meta.approvedAt} by ${meta.approvedBy}`, { size: 11, color: MUTED });
  w.text(`Content fingerprint: ${meta.contentHash}`, { size: 11, color: MUTED, gap: 18 });
  if (meta.simulatedNote) w.text(meta.simulatedNote, { size: 9, color: rgb(0.7, 0.35, 0.05) });
  w.text('This document is a frozen snapshot. The Jira engineering plan generated from it references this version.', { size: 9, color: MUTED });
  w.y -= 20;
  w.text('Contents', { size: 12, font: w.bold, gap: 6 });
  for (const s of sections) w.text(`${s.number}. ${s.title}`, { size: 9, indent: 8, gap: 0 });

  const block = (b: Block, depth = 0) => {
    const indent = depth * 10;
    switch (b.type) {
      case 'p': return w.text(b.text, { indent });
      case 'list': return b.items.forEach((it, i) => w.text(`${b.ordered ? `${i + 1}.` : '-'} ${it}`, { indent: indent + 8, gap: 1 })), (w.y -= 4);
      case 'table': return w.table(b.columns, b.rows, b.caption);
      case 'code': return w.text(b.code.slice(0, 6000), { font: w.mono, size: 7, indent: indent + 6 });
      case 'mermaid': {
        w.text(`${b.caption ? `${b.caption} — ` : ''}diagram source (rendered interactively in TraceForge):`, { size: 7.5, color: MUTED, gap: 2 });
        return w.text(b.code.slice(0, 4000), { font: w.mono, size: 6.5, indent: indent + 6, color: MUTED });
      }
      case 'callout': return w.text(`${b.title}: ${b.text}`, { font: w.bold, size: 9, indent: indent + 4, color: b.tone === 'critical' || b.tone === 'warning' ? rgb(0.62, 0.2, 0.05) : ACCENT });
      case 'architecture': return w.architecture(model);
      case 'kv': return b.items.forEach((i) => w.text(`${i.k}: ${i.v}${i.prov ? ` (${i.prov})` : ''}`, { indent: indent + 4, gap: 1 })), (w.y -= 4);
      case 'details': {
        w.text(b.summary, { font: w.bold, size: 9, indent });
        return b.blocks.forEach((x) => block(x, depth + 1));
      }
    }
  };
  for (const s of sections) {
    w.newPage();
    w.text(`${s.number}. ${s.title}`, { size: 15, font: w.bold, gap: 8 });
    if (s.manual) {
      w.text('Manually edited section', { size: 8, color: MUTED, gap: 2 });
      w.text(s.manual.text);
    } else s.blocks.forEach((b) => block(b));
  }
  return w.doc.save();
}
