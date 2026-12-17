/**
 * A dialog anchored to the top of the window (OVR-09): content that grows (a disclosure, async
 * results) extends downwards and never moves the header or the button pressed. Escape and a
 * press on the backdrop close it; Tab stays inside (OVR-02). Header and footer stay in place,
 * the body scrolls.
 */

import { useEffect, useRef, type ReactNode } from 'react';

export const Modal = ({ title, subtitle, children, footer, onClose, wide = false }: {
  title: string;
  subtitle?: ReactNode;
  children: ReactNode;
  footer: ReactNode;
  onClose: () => void;
  wide?: boolean;
}) => {
  const ref = useRef<HTMLDivElement>(null);
  // Read when a key is pressed: a new function on every render must not move the focus again.
  const closeRef = useRef(onClose);
  closeRef.current = onClose;
  useEffect(() => {
    const previous = document.activeElement as HTMLElement | null;
    const focusables = (): HTMLElement[] => [...(ref.current?.querySelectorAll<HTMLElement>('button, input, [tabindex]:not([tabindex="-1"])') ?? [])].filter((e) => !e.hasAttribute('disabled'));
    focusables()[0]?.focus();
    const onKey = (e: KeyboardEvent): void => {
      if (e.key === 'Escape') {
        e.stopPropagation();
        closeRef.current();
      } else if (e.key === 'Tab') {
        const list = focusables();
        const first = list[0];
        const last = list[list.length - 1];
        if (!first || !last) return;
        if (e.shiftKey && document.activeElement === first) { e.preventDefault(); last.focus(); }
        else if (!e.shiftKey && document.activeElement === last) { e.preventDefault(); first.focus(); }
      }
    };
    window.addEventListener('keydown', onKey, true);
    return () => {
      window.removeEventListener('keydown', onKey, true);
      previous?.focus();
    };
  }, []);
  return (
    <div className="ui-modal-scrim" role="presentation" onMouseDown={(e) => { if (e.target === e.currentTarget) onClose(); }}>
      <div ref={ref} className={`ui-modal${wide ? ' modal-wide' : ''}`} role="dialog" aria-modal="true" aria-label={title}>
        <div className="ui-modal-head"><strong>{title}</strong>{subtitle ? <div className="ui-muted">{subtitle}</div> : null}</div>
        <div className="ui-modal-body">{children}</div>
        <div className="ui-modal-foot">{footer}</div>
      </div>
    </div>
  );
};
