/**
 * How every failure is shown: title, the error code and the trace reference ALWAYS visible
 * and never cut (they are what the operator photographs), the hint, and the detail one press
 * away. Diagnostics › query `ref:<ref>` finds every log line of that operation.
 */

import { useState } from 'react';
import type { ErrorView } from '../../shared/api.ts';
import { Mark } from './Mark.tsx';

export const ErrorNotice = ({ error, compact = false }: { error: ErrorView; compact?: boolean }) => {
  const [open, setOpen] = useState(false);
  return (
    <div className={`notice notice-danger${compact ? ' is-compact' : ''}`} role="alert">
      <div className="notice-head">
        <Mark kind="failed" />
        <strong className="notice-title">{error.title}</strong>
        <span className="code-chip">{error.code}</span>
        {error.ref ? <span className="code-chip">ref {error.ref}</span> : null}
      </div>
      {!compact ? <p className="notice-text">{error.hint}</p> : null}
      {error.detail ? (
        <button type="button" className="link-btn" aria-expanded={open} onClick={() => setOpen(!open)}>
          {open ? 'Hide details' : 'Details ›'}
        </button>
      ) : null}
      {open ? <pre className="notice-detail ui-selectable">{error.detail}{Object.keys(error.context).length ? `\n${JSON.stringify(error.context, null, 2)}` : ''}</pre> : null}
    </div>
  );
};

export const WarnNotice = ({ title, children }: { title: string; children?: React.ReactNode }) => (
  <div className="notice notice-warn" role="status">
    <div className="notice-head">
      <Mark kind="warn" />
      <strong className="notice-title">{title}</strong>
    </div>
    {children ? <div className="notice-text">{children}</div> : null}
  </div>
);
