import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import type { Block } from '../src/core/types';
import type { Approval } from '../src/agent/repo';
import type { Project, VersionRecord } from '../src/agent/schemas';
import { decorateMermaid, injectIcons, type NodeIcon } from '../src/diagram/decorate';
import { ROOT } from './config';
import { IdleResource } from './idle';
import { log } from './log';

/**
 * Design-document export. HTML is rendered from the exact stored version, diagrams are rendered by Mermaid inside
 * headless Chrome (real SVG, never raw code), and Chrome prints the PDF. A second pass fills the table of contents
 * with page numbers read back from the first PDF.
 */

const esc = (s: string) => String(s ?? '').replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');
const inline = (s: string) => esc(s).replace(/\*\*([^*]+)\*\*/g, '<b>$1</b>').replace(/`([^`]+)`/g, '<code>$1</code>');

/** Diagram code transform for display (service icons); the stored Mermaid definition is not changed. */
type Decor = (code: string) => string;

function blockHtml(b: Block, decor: Decor = (c) => c): string {
  switch (b.type) {
    case 'p':
      return `<p>${inline(b.text)}</p>`;
    case 'list':
      return `<${b.ordered ? 'ol' : 'ul'}>${b.items.map((i) => `<li>${inline(i)}</li>`).join('')}</${b.ordered ? 'ol' : 'ul'}>`;
    case 'table':
      return `${b.caption ? `<div class="caption">${inline(b.caption)}</div>` : ''}<table><thead><tr>${b.columns.map((c) => `<th>${inline(c)}</th>`).join('')}</tr></thead><tbody>${b.rows.map((r) => `<tr>${r.map((c) => `<td>${inline(String(c))}</td>`).join('')}</tr>`).join('')}</tbody></table>`;
    case 'code':
      return `<pre class="code">${esc(b.code)}</pre>`;
    case 'mermaid':
      return `<figure class="diagram"><pre class="mermaid">${esc(decor(b.code))}</pre>${b.caption ? `<figcaption>${esc(b.caption)}</figcaption>` : ''}</figure>`;
    case 'callout':
      return `<div class="callout ${b.tone}"><b>${esc(b.title)}.</b> ${inline(b.text)}</div>`;
    case 'kv':
      return `<table class="kv"><tbody>${b.items.map((i) => `<tr><th>${esc(i.k)}</th><td>${inline(i.v)}</td></tr>`).join('')}</tbody></table>`;
    case 'details':
      return `<div class="details"><h4>${inline(b.summary)}</h4>${b.blocks.map((x) => blockHtml(x, decor)).join('')}</div>`;
    default:
      return '';
  }
}

export function documentHtml(p: Pick<Project, 'title' | 'prd'>, v: VersionRecord, approval: Approval | null, model: string, pages: Map<string, number> | null, mermaidSrc: string): string {
  const s = v.state;
  const status = approval ? `APPROVED · ${new Date(approval.approvedAt).toISOString().slice(0, 10)} · fingerprint ${approval.fingerprint.slice(0, 16)}` : 'DRAFT — not approved';
  const toc = s.sections
    .map((sec) => `<div class="toc-row"><span>${sec.number}. ${esc(sec.title)}${sec.applicable ? '' : ' <i>(not applicable)</i>'}</span><span class="dots"></span><span class="pg" data-sec="${esc(sec.id)}">${pages?.get(sec.id) ?? '&nbsp;&nbsp;'}</span></div>`)
    .join('');
  // Service icons in architecture diagrams, placed after Mermaid lays the diagrams out (same code as the Studio viewer).
  const icons: Record<string, NodeIcon> = {};
  const decor: Decor = (code) => {
    const d = decorateMermaid(code, s.architecture.components, s.architecture.platform.cloudKey);
    Object.assign(icons, d.icons);
    return d.code;
  };
  const body = s.sections
    .map((sec) => `<section id="${sec.id}"><h2 data-marker="${sec.number}">${sec.number}. ${esc(sec.title)}</h2>${sec.applicable ? sec.blocks.map((b) => blockHtml(b, decor)).join('') : `<p class="na">Not applicable: ${esc(sec.notApplicableReason ?? '')}</p>`}<div class="src">Source: ${sec.source === 'llm' ? 'AI-generated from the structured design' : sec.source === 'hybrid' ? 'Rendered from the design model, with AI-written narrative' : 'Rendered from the design model'} · last changed in v${sec.updatedInVersion}</div></section>`)
    .join('');
  return `<!doctype html><html><head><meta charset="utf-8"><title>${esc(s.analysis.productName)} — System Design v${v.version}</title>
<style>
@page { size: A4; margin: 18mm 16mm 20mm 16mm; }
* { box-sizing: border-box; }
body { font-family: -apple-system, "Helvetica Neue", Helvetica, Arial, sans-serif; font-size: 10pt; line-height: 1.45; color: #1d2433; }
.cover { height: 250mm; display: flex; flex-direction: column; justify-content: center; page-break-after: always; }
.cover .kicker { color: #5b6b8c; letter-spacing: .12em; text-transform: uppercase; font-size: 9pt; font-weight: 600; }
.cover h1 { font-size: 30pt; margin: 8px 0 6px; line-height: 1.1; }
.cover .sub { font-size: 13pt; color: #3b4a66; margin-bottom: 26px; }
.cover table { width: auto; font-size: 10pt; }
.cover .status { display: inline-block; padding: 4px 10px; border-radius: 4px; font-weight: 700; font-size: 9pt; letter-spacing: .04em; background: ${approval ? '#e3f6ea' : '#fff4dc'}; color: ${approval ? '#17683a' : '#8a5a00'}; border: 1px solid ${approval ? '#9fd9b5' : '#f0d18a'}; }
.cover .note { margin-top: 30px; color: #5b6b8c; font-size: 8.5pt; max-width: 150mm; }
.toc { page-break-after: always; }
.toc h2 { border: 0; }
.toc-row { display: flex; align-items: baseline; gap: 6px; padding: 2.5px 0; font-size: 10pt; }
.toc-row .dots { flex: 1; border-bottom: 1px dotted #9aa6bd; transform: translateY(-3px); }
.toc-row .pg { min-width: 22px; text-align: right; font-variant-numeric: tabular-nums; }
h2 { font-size: 15pt; margin: 22px 0 8px; padding-bottom: 4px; border-bottom: 2px solid #2f5bd3; page-break-after: avoid; break-after: avoid; }
h4 { font-size: 10.5pt; margin: 12px 0 4px; page-break-after: avoid; }
p { margin: 6px 0; }
ul, ol { margin: 4px 0 8px 18px; padding: 0; }
code { font-family: Menlo, monospace; font-size: 8.5pt; background: #eef1f7; padding: 0 3px; border-radius: 3px; overflow-wrap: anywhere; }
table { width: 100%; border-collapse: collapse; margin: 8px 0; font-size: 8.6pt; table-layout: auto; }
th, td { border: 1px solid #d4dae6; padding: 4px 6px; text-align: left; vertical-align: top; overflow-wrap: anywhere; word-break: normal; }
th { background: #f1f4fa; font-weight: 600; }
thead { display: table-header-group; }
tr { page-break-inside: avoid; break-inside: avoid; }
table.kv th { width: 26%; }
.caption, figcaption { font-size: 8.5pt; color: #5b6b8c; margin: 6px 0 2px; font-weight: 600; }
figure.diagram { margin: 10px 0; text-align: center; page-break-inside: avoid; break-inside: avoid; }
figure.diagram svg { max-width: 100% !important; max-height: 215mm; height: auto; }
pre.mermaid { visibility: hidden; margin: 0; }
pre.mermaid[data-processed="true"] { visibility: visible; }
pre.code { font-family: Menlo, monospace; font-size: 8pt; background: #f5f7fb; padding: 8px; white-space: pre-wrap; }
.callout { border-left: 3px solid #2f5bd3; background: #f2f5fd; padding: 6px 10px; margin: 8px 0; page-break-inside: avoid; }
.callout.assumption { border-color: #b07c00; background: #fff8e6; }
.callout.warning, .callout.critical { border-color: #c0392b; background: #fdf0ee; }
.details { margin: 8px 0 10px; padding-left: 8px; border-left: 2px solid #e1e6f0; }
.src { font-size: 7.5pt; color: #8b96ab; margin-top: 6px; }
.na { color: #5b6b8c; font-style: italic; }
</style></head><body>
<div class="cover">
  <div class="kicker">System design document</div>
  <h1>${esc(s.analysis.productName || p.title)}</h1>
  <div class="sub">${esc(s.architecture.style)} on ${esc(s.architecture.platform.provider)}</div>
  <div><span class="status">${esc(status)}</span></div>
  <table class="kv" style="margin-top:22px"><tbody>
    <tr><th>Design version</th><td>v${v.version} — ${esc(v.summary)}</td></tr>
    <tr><th>Generated</th><td>${new Date().toISOString().replace('T', ' ').slice(0, 16)} UTC</td></tr>
    <tr><th>Source PRD</th><td>${esc(p.prd.fileName)}</td></tr>
    <tr><th>Scope</th><td>${s.requirements.length} requirements · ${s.architecture.components.length} components · ${s.decisions.length} decisions · ${s.diagrams.length} diagrams</td></tr>
  </tbody></table>
  <div class="note">Architecture reasoning and narrative sections were generated by an AI model (${esc(model)}) from the structured design state and reviewed through TraceForge's validation. Capacity figures are calculated deterministically from labelled assumptions. Estimates and assumptions are planning inputs, not measurements or vendor quotes.</div>
</div>
<div class="toc"><h2>Contents</h2>${toc}</div>
${body}
<script>${mermaidSrc}</script>
<script>
  window.__mermaidDone = false;
  mermaid.initialize({ startOnLoad: false, securityLevel: 'strict', theme: 'neutral', fontFamily: 'Helvetica, Arial, sans-serif', flowchart: { htmlLabels: false, useMaxWidth: true }, sequence: { useMaxWidth: true }, er: { useMaxWidth: true } });
  mermaid.run({ querySelector: 'pre.mermaid', suppressErrors: true }).catch(() => {}).finally(() => {
    document.querySelectorAll('pre.mermaid').forEach((el) => { if (!el.querySelector('svg')) { el.outerHTML = '<div class="callout warning"><b>Diagram could not be rendered.</b> It is available in the Studio.</div>'; } });
    try { (${injectIcons.toString()})(document.body, ${JSON.stringify(icons).replace(/</g, '\\u003c')}); } catch (e) { /* icons are decorative */ }
    window.__mermaidDone = true;
  });
</script>
</body></html>`;
}

export { documentMarkdown } from '../src/agent/markdown';

// ───────────────────────── Chrome rendering ─────────────────────────

/**
 * Intel Node on an Apple silicon Mac runs under Rosetta, and macOS then starts Chrome's Intel half too: diagram
 * rendering becomes many times slower (measured on an M1: about 100 s instead of 1 s). In that case only, start Chrome's native half
 * through /usr/bin/arch, which replaces itself with Chrome (same process, same pipes).
 */
export function nativeLaunch(chromePath: string, chromeArgs: string[], underRosetta = detectRosetta(chromePath)): { executablePath: string; ignoreDefaultArgs: true; args: string[] } | null {
  return underRosetta ? { executablePath: '/usr/bin/arch', ignoreDefaultArgs: true, args: ['-arm64', chromePath, ...chromeArgs] } : null;
}

function detectRosetta(chromePath: string): boolean {
  if (process.platform !== 'darwin' || process.arch !== 'x64') return false;
  const run = (cmd: string, args: string[]) => execFileSync(cmd, args, { encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'], timeout: 5000 });
  try {
    return run('/usr/sbin/sysctl', ['-n', 'sysctl.proc_translated']).trim() === '1' && /\barm64\b/.test(run('/usr/bin/file', ['-b', chromePath]));
  } catch {
    return false; // not an Apple silicon Mac, or it cannot be determined: launch Chrome the usual way
  }
}

const IDLE_CLOSE_MS = 120_000;
let chrome: { path: string; pool: IdleResource<any> } | null = null;

/** Shared headless Chrome: kept for follow-up exports and closed only after it has been idle (never mid-export). */
function chromePool(chromePath: string): IdleResource<any> {
  if (chrome?.path === chromePath) return chrome.pool;
  const pool: IdleResource<any> = new IdleResource<any>(
    async () => {
      const puppeteer = (await import('puppeteer-core')).default;
      const profile = fs.mkdtempSync(path.join(os.tmpdir(), 'traceforge-pdf-'));
      // pipe: true talks to Chrome over stdio instead of a debugging port + stdout parsing (more robust in sandboxed processes).
      const base = { headless: true, pipe: true, timeout: 90_000, userDataDir: profile, args: ['--disable-extensions', '--no-first-run', '--no-default-browser-check'] };
      const native = nativeLaunch(chromePath, puppeteer.defaultArgs(base));
      log('info', 'pdf.browser', { mode: native ? 'native-arm64' : 'default' });
      const b = await puppeteer.launch({ ...base, executablePath: chromePath, ...native });
      b.on('disconnected', () => pool.discard(b));
      return b;
    },
    (b) => b.close(),
    IDLE_CLOSE_MS,
  );
  chrome = { path: chromePath, pool };
  return pool;
}

const MERMAID_JS = path.join(ROOT, 'static/ui/node_modules/mermaid/dist/mermaid.min.js');

async function printPdf(chromePath: string, html: string, title: string, footerLabel: string, tocPass?: (first: Buffer) => Promise<Map<string, number> | null>): Promise<Buffer> {
  const t0 = Date.now();
  return chromePool(chromePath).use((b) => printWith(b, t0, html, title, footerLabel, tocPass));
}

async function printWith(b: any, t0: number, html: string, title: string, footerLabel: string, tocPass?: (first: Buffer) => Promise<Map<string, number> | null>): Promise<Buffer> {
  // Step timings (ms) are logged so a slow or failing export shows where the time went.
  const steps: Record<string, number> = {};
  let last = t0;
  const mark = (name: string) => { const n = Date.now(); steps[name] = n - last; last = n; };
  mark('browser');
  const page = await b.newPage();
  try {
    await page.setRequestInterception(true);
    page.on('request', (r: any) => (r.url().startsWith('data:') || r.url() === 'about:blank' ? r.continue() : r.abort()));
    await page.setContent(html, { waitUntil: 'load', timeout: 60_000 });
    mark('load');
    await page.waitForFunction('window.__mermaidDone === true', { timeout: 60_000 });
    mark('diagrams');
    const footer = `<div style="width:100%;font-size:7.5pt;color:#8b96ab;padding:0 16mm;display:flex;justify-content:space-between;font-family:Helvetica,Arial,sans-serif"><span>${esc(title)} · ${esc(footerLabel)}</span><span>Page <span class="pageNumber"></span> of <span class="totalPages"></span></span></div>`;
    const opts = { format: 'A4', printBackground: true, displayHeaderFooter: true, headerTemplate: '<div></div>', footerTemplate: footer, margin: { top: '18mm', bottom: '20mm', left: '16mm', right: '16mm' } } as const;
    const first = Buffer.from(await page.pdf(opts));
    mark('print');
    if (!tocPass) return first;
    // Second pass on the same, already-rendered page: fill the TOC page numbers in place (TOC rows have fixed height,
    // so the layout does not move) and print again — no reload, no second diagram render.
    let pages: Map<string, number> | null = null;
    try {
      pages = await tocPass(first);
    } catch (e) {
      log('warn', 'pdf.toc_pages_failed', { error: (e as Error).message.slice(0, 160) });
    }
    mark('pageNumbers');
    if (!pages) return first;
    await page.evaluate((entries: [string, number][]) => {
      const m = new Map(entries);
      document.querySelectorAll<HTMLElement>('.toc-row .pg[data-sec]').forEach((el) => {
        const n = m.get(el.dataset.sec ?? '');
        if (n) el.textContent = String(n);
      });
    }, [...pages.entries()]);
    const final = Buffer.from(await page.pdf(opts));
    mark('reprint');
    return final;
  } finally {
    log('info', 'pdf.steps', steps);
    await page.close().catch(() => undefined);
  }
}

/** Finds the page on which each section heading starts (1-based), using pdf.js text extraction. */
/** Compact comparison form: NFKC folds ligatures (ﬁ, ﬃ), and all whitespace is dropped because text extraction splits words around ligatures. */
const norm = (s: string) => s.normalize('NFKC').replace(/[\s\u00ad]+/g, '');

async function headingPages(pdf: Buffer, sections: { id: string; number: number; title: string }[]): Promise<Map<string, number>> {
  const pdfjs = await import(pathToFileURL(path.join(ROOT, 'static/ui/node_modules/pdfjs-dist/legacy/build/pdf.mjs')).href);
  const doc = await pdfjs.getDocument({ data: new Uint8Array(pdf), useSystemFonts: true, isEvalSupported: false }).promise;
  const texts: string[] = [];
  for (let i = 1; i <= doc.numPages; i++) {
    const page = await doc.getPage(i);
    const tc = await page.getTextContent();
    texts.push(norm(tc.items.map((it: any) => it.str).join('')));
  }
  const out = new Map<string, number>();
  let from = 2; // skip cover and the first TOC page
  for (const s of sections) {
    const needle = norm(`${s.number}. ${s.title}`);
    for (let i = from; i < texts.length; i++) {
      if (texts[i].includes(needle)) {
        out.set(s.id, i + 1);
        from = i;
        break;
      }
    }
  }
  return out;
}

export async function renderPdf(chromePath: string | null, p: Pick<Project, 'title' | 'prd'>, v: VersionRecord, approval: Approval | null, model: string): Promise<Buffer> {
  if (!chromePath) throw new Error('PDF export needs Google Chrome, Chromium or Microsoft Edge installed (or CHROME_PATH set).');
  const mermaidSrc = fs.readFileSync(MERMAID_JS, 'utf8').replace(/<\/script/gi, '<\\/script');
  const title = `${v.state.analysis.productName} — v${v.version}`;
  const label = approval ? 'Approved' : 'Draft';
  return printPdf(chromePath, documentHtml(p, v, approval, model, null, mermaidSrc), title, label, async (first) => {
    const pages = await headingPages(first, v.state.sections);
    if (pages.size < v.state.sections.length) log('warn', 'pdf.toc_pages_partial', { found: pages.size, sections: v.state.sections.length });
    return pages.size >= v.state.sections.length * 0.8 ? pages : null;
  });
}
