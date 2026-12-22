import type { PrdFormat } from '@core/types';

/** Client-side text extraction. Files never leave the browser except as extracted text (and the original, for the Jira attachment). */

const MAX_BYTES = 15 * 1024 * 1024;

export async function extractFile(file: File): Promise<{ text: string; format: PrdFormat; b64?: string; mime: string }> {
  if (file.size > MAX_BYTES) throw new Error(`“${file.name}” is ${(file.size / 1048576).toFixed(1)} MB; the limit is 15 MB.`);
  const ext = file.name.toLowerCase().split('.').pop() ?? '';
  const buf = new Uint8Array(await file.arrayBuffer());
  const b64 = buf.length <= 4 * 1024 * 1024 ? toB64(buf) : undefined;
  if (ext === 'pdf' || file.type === 'application/pdf') return { text: await pdfText(buf), format: 'pdf', b64, mime: 'application/pdf' };
  if (ext === 'docx') return { text: await docxText(buf), format: 'docx', b64, mime: 'application/vnd.openxmlformats-officedocument.wordprocessingml.document' };
  if (ext === 'md' || ext === 'markdown') return { text: new TextDecoder().decode(buf), format: 'md', b64, mime: 'text/markdown' };
  if (ext === 'txt' || file.type.startsWith('text/')) return { text: new TextDecoder().decode(buf), format: 'txt', b64, mime: 'text/plain' };
  throw new Error(`Unsupported file type “.${ext}”. Use PDF, DOCX, Markdown or plain text.`);
}

function toB64(bytes: Uint8Array): string {
  let s = '';
  for (let i = 0; i < bytes.length; i += 0x8000) s += String.fromCharCode(...bytes.subarray(i, i + 0x8000));
  return btoa(s);
}

async function pdfText(data: Uint8Array): Promise<string> {
  const pdfjs = await import('pdfjs-dist');
  const worker = (await import('pdfjs-dist/build/pdf.worker.min.mjs?url')).default;
  pdfjs.GlobalWorkerOptions.workerSrc = worker;
  const doc = await pdfjs.getDocument({ data: data.slice(), isEvalSupported: false }).promise;
  const pages: string[] = [];
  for (let p = 1; p <= Math.min(doc.numPages, 300); p++) {
    const page = await doc.getPage(p);
    const tc = await page.getTextContent();
    let line = '';
    const lines: string[] = [];
    for (const it of tc.items as { str: string; hasEOL?: boolean }[]) {
      line += it.str;
      if (it.hasEOL) {
        lines.push(line);
        line = '';
      }
    }
    if (line) lines.push(line);
    pages.push(`[[page:${p}]]\n${lines.join('\n')}`);
  }
  const text = pages.join('\n\n');
  if (text.replace(/\[\[page:\d+\]\]/g, '').trim().length < 200) throw new Error('This PDF has no extractable text layer (it may be scanned). Export it with text, or paste the content into a .md file.');
  return text;
}

async function docxText(data: Uint8Array): Promise<string> {
  // @ts-expect-error browser build has no types
  const mammoth = (await import('mammoth/mammoth.browser.js')).default ?? (await import('mammoth/mammoth.browser.js'));
  const { value: html } = await mammoth.convertToHtml({ arrayBuffer: data.buffer.slice(data.byteOffset, data.byteOffset + data.byteLength) });
  const dom = new DOMParser().parseFromString(`<div>${html}</div>`, 'text/html');
  const out: string[] = [];
  const walk = (el: Element) => {
    for (const c of Array.from(el.children)) {
      const tag = c.tagName.toLowerCase();
      const t = (c.textContent ?? '').trim();
      if (/^h[1-6]$/.test(tag)) out.push(`${'#'.repeat(Number(tag[1]))} ${t}`);
      else if (tag === 'ul' || tag === 'ol') for (const li of Array.from(c.children)) out.push(`- ${(li.textContent ?? '').trim()}`);
      else if (tag === 'table') for (const tr of Array.from(c.querySelectorAll('tr'))) out.push(`- ${Array.from(tr.children).map((td) => (td.textContent ?? '').trim()).join(' | ')}`);
      else if (t) out.push(t);
    }
  };
  walk(dom.body.firstElementChild!);
  return out.join('\n\n');
}
