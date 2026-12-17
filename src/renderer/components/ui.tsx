/**
 * Small shared primitives. Every screen builds from these and from the classes in
 * styles/components.css (the offline design kit) and styles/app.css. Do not write colours or
 * sizes in a component: use a token from styles/tokens.css.
 */

import { useEffect, useRef, useState, type ReactNode } from 'react';

export const Button = ({ children, onClick, kind = 'default', disabled, title, type = 'button' }: {
  children: ReactNode;
  onClick?: () => void;
  kind?: 'default' | 'primary' | 'risk' | 'danger' | 'ghost';
  disabled?: boolean;
  title?: string;
  type?: 'button' | 'submit';
}) => (
  <button type={type} className={`ui-btn${kind === 'primary' ? ' ui-btn-primary' : kind === 'risk' ? ' ui-btn-risk' : kind === 'danger' ? ' ui-btn-danger' : kind === 'ghost' ? ' btn-ghost' : ''}`} onClick={onClick} disabled={disabled} title={title}>
    {children}
  </button>
);

export interface TabSpec<K extends string> {
  readonly key: K;
  readonly label: string;
  readonly count?: number | null;
}

/** Tabs with counts in a fixed slot so the strip never shifts (CHR-04, WKS-02). */
export const Tabs = <K extends string>({ tabs, active, onChange }: { tabs: readonly TabSpec<K>[]; active: K; onChange: (key: K) => void }) => (
  <div className="tabs" role="tablist">
    {tabs.map((tab) => (
      <button key={tab.key} type="button" role="tab" aria-selected={tab.key === active} className={`tab${tab.key === active ? ' is-active' : ''}`} onClick={() => onChange(tab.key)}>
        {tab.label}
        {tab.count !== undefined && tab.count !== null ? <span className="tab-count ui-num">{tab.count}</span> : null}
      </button>
    ))}
  </div>
);

/** A row of mutually exclusive choices (replaces a native select). */
export const Segmented = <V extends string>({ options, value, onChange, label }: {
  options: readonly { value: V; label: string; count?: number }[];
  value: V;
  onChange: (value: V) => void;
  label: string;
}) => (
  <div className="segmented" role="radiogroup" aria-label={label}>
    {options.map((o) => (
      <button key={o.value} type="button" role="radio" aria-checked={o.value === value} className={`segment${o.value === value ? ' is-active' : ''}`} onClick={() => onChange(o.value)}>
        {o.label}
        {o.count !== undefined ? <span className="segment-count ui-num">{o.count}</span> : null}
      </button>
    ))}
  </div>
);

/** Several independent on/off choices (e.g. document types). */
export const Toggles = ({ options, values, onChange, label }: {
  options: readonly string[];
  values: readonly string[];
  onChange: (values: string[]) => void;
  label: string;
}) => (
  <div className="segmented" role="group" aria-label={label}>
    {options.map((o) => {
      const on = values.includes(o);
      return (
        <button key={o} type="button" aria-pressed={on} className={`segment${on ? ' is-active' : ''}`} onClick={() => onChange(on ? values.filter((v) => v !== o) : [...values, o])}>
          {o}
        </button>
      );
    })}
  </div>
);

export const Empty = ({ title, children, action }: { title: string; children?: ReactNode; action?: ReactNode }) => (
  <div className="empty">
    <p className="empty-title">{title}</p>
    {children ? <div className="empty-text">{children}</div> : null}
    {action ? <div className="empty-action">{action}</div> : null}
  </div>
);

/** Label/value pairs in two columns. A missing value says so instead of showing nothing. */
export const Facts = ({ rows }: { rows: readonly [string, ReactNode][] }) => (
  <dl className="facts">
    {rows.map(([label, value]) => (
      <div key={label} className="facts-row">
        <dt>{label}</dt>
        <dd>{value === null || value === undefined || value === '' ? <span className="ui-faint">Not set</span> : value}</dd>
      </div>
    ))}
  </dl>
);

/** A popover anchored under its trigger, closed by Escape or a click outside. */
export const Popover = ({ trigger, children, align = 'end', label }: { trigger: (open: boolean, toggle: () => void) => ReactNode; children: ReactNode; align?: 'start' | 'end'; label: string }) => {
  const [open, setOpen] = useState(false);
  const ref = useRef<HTMLDivElement>(null);
  useEffect(() => {
    if (!open) return undefined;
    const onKey = (e: KeyboardEvent): void => { if (e.key === 'Escape') setOpen(false); };
    const onDown = (e: MouseEvent): void => { if (ref.current && !ref.current.contains(e.target as Node)) setOpen(false); };
    window.addEventListener('keydown', onKey);
    window.addEventListener('mousedown', onDown);
    return () => {
      window.removeEventListener('keydown', onKey);
      window.removeEventListener('mousedown', onDown);
    };
  }, [open]);
  return (
    <div className="popover-anchor" ref={ref}>
      {trigger(open, () => setOpen(!open))}
      {open ? <div className={`popover popover-${align}`} role="dialog" aria-label={label}>{children}</div> : null}
    </div>
  );
};

/** One level of disclosure; never nest one inside another (UX-26). */
export const Disclosure = ({ title, children, defaultOpen = false, meta }: { title: string; children: ReactNode; defaultOpen?: boolean; meta?: ReactNode }) => {
  const [open, setOpen] = useState(defaultOpen);
  return (
    <div className="disclosure">
      <button type="button" className="ui-disclosure-trigger" aria-expanded={open} onClick={() => setOpen(!open)}>
        <span>{title}</span>
        <span className="disclosure-meta">{meta}<span className="ui-faint">{open ? 'Hide' : 'Show ›'}</span></span>
      </button>
      {open ? <div className="ui-disclosure-panel">{children}</div> : null}
    </div>
  );
};

export const Kicker = ({ children }: { children: ReactNode }) => <div className="ui-kicker">{children}</div>;
