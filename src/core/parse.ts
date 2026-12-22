import type { PrdDocument, PrdFormat, PrdSection } from './types';
import { clean, hash } from './util';

/**
 * Converts extracted document text into a sectioned PRD with stable paragraph IDs.
 *
 * Input conventions (produced by the UI extractors for PDF/DOCX, or raw for MD/TXT):
 *  - Markdown headings (#, ##, ###) start sections.
 *  - Plain-text numbered headings ("4. Functional Requirements") start sections.
 *  - Lines "[[page:N]]" mark PDF page boundaries so citations can include page numbers.
 *  - Bullets and blank-line separated blocks become paragraphs.
 */
export const MAX_PRD_CHARS = 400_000;

const PAGE_MARK = /^\[\[page:(\d+)\]\]$/;
const MD_HEADING = /^(#{1,6})\s+(.+?)\s*#*$/;
const NUMBERED_HEADING = /^((?:\d+\.)+\d*|\d+)\s*[.)]?\s+([A-Z][A-Za-z0-9 ,&/()'’-]{2,80})$/;
const CAPS_HEADING = /^[A-Z][A-Z0-9 &/,-]{3,60}$/;
const BULLET = /^\s*(?:[-*•▪◦]|\d+[.)])\s+/;

export function parsePrd(text: string, opts: { fileName: string; format: PrdFormat; title?: string; sampleId?: string; confluencePageId?: string }): PrdDocument {
  if (!text || !text.trim()) throw new Error('The document is empty or no text could be extracted.');
  const truncated = text.length > MAX_PRD_CHARS;
  const body = truncated ? text.slice(0, MAX_PRD_CHARS) : text;
  const lines = body.replace(/\r\n?/g, '\n').split('\n');

  const sections: PrdSection[] = [];
  let page: number | undefined;
  let current: PrdSection | null = null;
  let buffer: string[] = [];
  let bufferPage: number | undefined;
  let docTitle = opts.title || '';

  const flush = () => {
    const t = clean(buffer.join(' '));
    buffer = [];
    if (!t) return;
    if (!current) {
      current = { id: 'S0', title: 'Preamble', level: 1, paragraphs: [] };
      sections.push(current);
    }
    current.paragraphs.push({ id: `${current.id}.P${current.paragraphs.length + 1}`, text: t, page: bufferPage });
  };

  const startSection = (title: string, level: number) => {
    flush();
    const id = `S${sections.length + (sections[0]?.id === 'S0' ? 0 : 1)}`;
    current = { id, title: clean(title.replace(/[*_`]/g, '')), level, paragraphs: [] };
    sections.push(current);
  };

  for (const raw of lines) {
    const line = raw.trim();
    const pm = line.match(PAGE_MARK);
    if (pm) {
      flush();
      page = Number(pm[1]);
      continue;
    }
    if (!line) {
      flush();
      continue;
    }
    const md = line.match(MD_HEADING);
    if (md) {
      const level = md[1].length;
      if (level === 1 && !docTitle) {
        docTitle = clean(md[2]);
        continue;
      }
      startSection(md[2], level);
      continue;
    }
    const num = opts.format !== 'md' ? line.match(NUMBERED_HEADING) : null;
    if (num && line.length < 90 && !/[.:;]$/.test(line)) {
      startSection(num[2], (num[1].match(/\./g) || []).length > 1 ? 2 : 1);
      continue;
    }
    if (opts.format !== 'md' && CAPS_HEADING.test(line) && line.split(' ').length <= 8) {
      startSection(line.charAt(0) + line.slice(1).toLowerCase(), 1);
      continue;
    }
    if (BULLET.test(line)) {
      flush();
      buffer.push(line.replace(BULLET, ''));
      bufferPage = page;
      flush();
      continue;
    }
    if (!buffer.length) bufferPage = page;
    buffer.push(line);
  }
  flush();

  const nonEmpty = sections.filter((s) => s.paragraphs.length > 0);
  if (!nonEmpty.length) throw new Error('No readable paragraphs were found in the document.');
  if (!docTitle) docTitle = opts.fileName.replace(/\.[a-z0-9]+$/i, '');

  return {
    id: `PRD-${hash(docTitle + body.length + (opts.fileName || ''))}`,
    title: docTitle,
    fileName: opts.fileName,
    format: opts.format,
    sections: nonEmpty,
    charCount: body.length,
    sampleId: opts.sampleId,
    confluencePageId: opts.confluencePageId,
  };
}

/** Confluence storage-format (XHTML) → markdown-ish text that parsePrd understands. */
export function confluenceStorageToText(html: string): string {
  return html
    .replace(/<ac:structured-macro[\s\S]*?<\/ac:structured-macro>/gi, ' ')
    .replace(/<h([1-6])[^>]*>([\s\S]*?)<\/h\1>/gi, (_m, l, t) => `\n${'#'.repeat(Math.max(2, Number(l)))} ${stripTags(t)}\n`)
    .replace(/<li[^>]*>([\s\S]*?)<\/li>/gi, (_m, t) => `\n- ${stripTags(t)}\n`)
    .replace(/<(p|div|tr|br)[^>]*>/gi, '\n')
    .replace(/<\/(p|div|tr|table|ul|ol)>/gi, '\n')
    .replace(/<t[dh][^>]*>([\s\S]*?)<\/t[dh]>/gi, (_m, t) => ` ${stripTags(t)} |`)
    .replace(/<[^>]+>/g, ' ')
    .replace(/&nbsp;/g, ' ')
    .replace(/&amp;/g, '&')
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>')
    .replace(/&quot;/g, '"')
    .replace(/&#39;/g, "'")
    .replace(/[ \t]+/g, ' ')
    .replace(/\n{3,}/g, '\n\n');
}

function stripTags(s: string): string {
  return clean(s.replace(/<[^>]+>/g, ' ').replace(/&nbsp;/g, ' ').replace(/&amp;/g, '&'));
}

export function allParagraphs(prd: PrdDocument) {
  return prd.sections.flatMap((s) => s.paragraphs.map((p) => ({ section: s, paragraph: p })));
}
