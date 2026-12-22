import DOMPurify from 'dompurify';
import { marked } from 'marked';
import React, { useMemo } from 'react';

/** Renders model-written markdown safely (sanitised HTML; no raw HTML from the model survives). */
marked.setOptions({ gfm: true, breaks: false });

const REF = /@?\b((?:OBJ|FR|NFR|BR|CON|CAP|SEC|OPS|DEP|PREF|ADR|ASM|RSK|ISS|REC)-\d{1,3}|(?:INIT|EPIC|STORY|TASK|BUG|SUB)-\d{3,})\b/g;

export function Markdown({ text, onRef }: { text: string; onRef?: (id: string) => void }) {
  const html = useMemo(() => {
    const raw = marked.parse(text.replace(/<[^>]+>/g, (t) => t.replace(/</g, '&lt;')), { async: false }) as string;
    const clean = DOMPurify.sanitize(raw, { ALLOWED_TAGS: ['p', 'b', 'strong', 'i', 'em', 'code', 'pre', 'ul', 'ol', 'li', 'table', 'thead', 'tbody', 'tr', 'th', 'td', 'h3', 'h4', 'h5', 'blockquote', 'br', 'hr', 'span'], ALLOWED_ATTR: ['class'] });
    return clean.replace(/(>[^<]*)/g, (seg) => seg.replace(REF, '<span class="ref" data-ref="$1">$1</span>'));
  }, [text]);
  return (
    <div
      className="md"
      onClick={(e) => {
        const t = (e.target as HTMLElement).closest<HTMLElement>('[data-ref]');
        if (t && onRef) onRef(t.dataset.ref!);
      }}
      dangerouslySetInnerHTML={{ __html: html }}
    />
  );
}
