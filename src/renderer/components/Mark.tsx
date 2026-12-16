/**
 * State marks: a geometric SVG shape plus a word, never colour alone (SRF-08) and never a
 * Unicode glyph. Shapes:
 *   ok       check                 done, ready
 *   running  half-filled disc      in progress
 *   warn     hollow triangle       needs the user's attention (e.g. foreign commits)
 *   failed   filled diamond        failed
 *   unknown  dashed ring           not known yet (never synced, not checked)
 *   none     hollow ring           nothing there (no document change)
 *
 * To add a state: add a shape here and a colour class in styles/app.css (.mark-<kind>).
 */

import type { ReactElement } from 'react';
export type MarkKind = 'ok' | 'running' | 'warn' | 'failed' | 'unknown' | 'none';

const shapes: Record<MarkKind, ReactElement> = {
  ok: <path d="M2.2 6.4 4.9 9 9.8 3.2" fill="none" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round" strokeLinejoin="round" />,
  running: (
    <>
      <circle cx="6" cy="6" r="4.4" fill="none" stroke="currentColor" strokeWidth="1.4" />
      <path d="M6 1.6a4.4 4.4 0 0 1 0 8.8z" fill="currentColor" />
    </>
  ),
  warn: <path d="M6 1.6 10.6 10H1.4z" fill="none" stroke="currentColor" strokeWidth="1.5" strokeLinejoin="round" />,
  failed: <path d="M6 1 11 6 6 11 1 6z" fill="currentColor" />,
  unknown: <circle cx="6" cy="6" r="4.4" fill="none" stroke="currentColor" strokeWidth="1.4" strokeDasharray="2 1.6" />,
  none: <circle cx="6" cy="6" r="4.4" fill="none" stroke="currentColor" strokeWidth="1.4" />,
};

export const Mark = ({ kind, label, title }: { kind: MarkKind; label?: string; title?: string }) => (
  <span className={`mark mark-${kind}`} title={title}>
    <svg className="mark-shape" viewBox="0 0 12 12" aria-hidden="true">{shapes[kind]}</svg>
    {label ? <span className="mark-label">{label}</span> : null}
  </span>
);
