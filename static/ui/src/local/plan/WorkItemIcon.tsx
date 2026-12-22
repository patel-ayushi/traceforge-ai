import React from 'react';
import type { WiType } from '@agent/plan/types';

/**
 * Central work-item type icons (original SVGs in the familiar Jira colour language; no external assets). Every view
 * that shows a work-item type uses this component, so icons stay consistent. Decorative: callers render the type
 * name for assistive technology.
 */
const COLORS: Record<WiType, string> = { initiative: '#F5821F', epic: '#904EE2', story: '#63BA3C', task: '#4BADE8', bug: '#E5493A', subtask: '#6F86A6' };
const GLYPH: Record<WiType, React.ReactNode> = {
  initiative: <path d="M4.2 9.8L8 6.6l3.8 3.2M4.2 6.6L8 3.4l3.8 3.2" fill="none" stroke="#fff" strokeWidth="1.6" strokeLinecap="round" strokeLinejoin="round" />,
  epic: <path d="M9.1 2.9L5 8.9h2.9l-1 4.2 4.1-6H8.1z" fill="#fff" />,
  story: <path d="M5.2 3.6h5.6v8.8L8 10.3l-2.8 2.1z" fill="#fff" />,
  task: <path d="M4.6 8.2l2.3 2.3 4.6-4.8" fill="none" stroke="#fff" strokeWidth="1.8" strokeLinecap="round" strokeLinejoin="round" />,
  bug: <circle cx="8" cy="8" r="3.1" fill="#fff" />,
  subtask: <g fill="none" stroke="#fff" strokeWidth="1.4"><rect x="3.6" y="3.6" width="5" height="5" rx="1" /><rect x="7.4" y="7.4" width="5" height="5" rx="1" fill="#6F86A6" /></g>,
};
export const TYPE_LABEL: Record<WiType, string> = { initiative: 'Initiative', epic: 'Epic', story: 'Story', task: 'Task', bug: 'Bug', subtask: 'Subtask' };

export function WorkItemIcon({ type, size = 16 }: { type: WiType; size?: number }) {
  return (
    <svg className="wi-icon" width={size} height={size} viewBox="0 0 16 16" aria-hidden focusable="false">
      <rect width="16" height="16" rx="3" fill={COLORS[type]} />
      {GLYPH[type]}
    </svg>
  );
}
