import type { Block } from '../core/types';
import type { Approval } from './repo';
import type { VersionRecord } from './schemas';

/** The design document as Markdown, from the exact stored version (local and hosted export). */
export function documentMarkdown(v: VersionRecord, approval: Approval | null): string {
  const s = v.state;
  const md = (b: Block): string => {
    switch (b.type) {
      case 'p':
        return b.text;
      case 'list':
        return b.items.map((i, n) => `${b.ordered ? `${n + 1}.` : '-'} ${i}`).join('\n');
      case 'table':
        return `${b.caption ? `*${b.caption}*\n\n` : ''}| ${b.columns.join(' | ')} |\n| ${b.columns.map(() => '---').join(' | ')} |\n${b.rows.map((r) => `| ${r.map((c) => String(c).replace(/\|/g, '\\|')).join(' | ')} |`).join('\n')}`;
      case 'mermaid':
        return `\`\`\`mermaid\n${b.code}\n\`\`\``;
      case 'callout':
        return `> **${b.title}.** ${b.text}`;
      case 'kv':
        return b.items.map((i) => `- **${i.k}:** ${i.v}`).join('\n');
      case 'details':
        return `#### ${b.summary}\n\n${b.blocks.map(md).join('\n\n')}`;
      case 'code':
        return `\`\`\`${b.lang}\n${b.code}\n\`\`\``;
      default:
        return '';
    }
  };
  return [`# ${s.analysis.productName} — System Design v${v.version}`, approval ? `**Approved** ${approval.approvedAt} (fingerprint ${approval.fingerprint.slice(0, 16)})` : '**Draft** — not approved', ...s.sections.map((sec) => `## ${sec.number}. ${sec.title}\n\n${sec.applicable ? sec.blocks.map(md).join('\n\n') : `_Not applicable: ${sec.notApplicableReason}_`}`)].join('\n\n');
}
