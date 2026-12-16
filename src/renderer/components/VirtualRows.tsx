/**
 * Renders only the visible rows of a long list of fixed-height rows (WKS-05). The scroll
 * position is kept by the browser; spacer rows stand in for the rows not drawn, so reloading
 * data while a job runs never moves what the user is looking at.
 *
 * Use inside a `<tbody>` of a table whose scroll container is `scrollRef`.
 */

import { useEffect, useState, type ReactNode, type RefObject } from 'react';

const OVERSCAN = 12;

export const useVisibleRange = (scrollRef: RefObject<HTMLElement | null>, count: number, rowHeight: number): { start: number; end: number } => {
  const [range, setRange] = useState({ start: 0, end: Math.min(count, 60) });
  useEffect(() => {
    const element = scrollRef.current;
    if (!element) return undefined;
    const update = (): void => {
      const start = Math.max(0, Math.floor(element.scrollTop / rowHeight) - OVERSCAN);
      const end = Math.min(count, Math.ceil((element.scrollTop + element.clientHeight) / rowHeight) + OVERSCAN);
      setRange((r) => (r.start === start && r.end === end ? r : { start, end }));
    };
    update();
    element.addEventListener('scroll', update, { passive: true });
    const observer = new ResizeObserver(update);
    observer.observe(element);
    return () => {
      element.removeEventListener('scroll', update);
      observer.disconnect();
    };
  }, [scrollRef, count, rowHeight]);
  return range;
};

export const VirtualRows = <T,>({ items, rowHeight, columns, scrollRef, render }: {
  items: readonly T[];
  rowHeight: number;
  columns: number;
  scrollRef: RefObject<HTMLElement | null>;
  render: (item: T, index: number) => ReactNode;
}) => {
  const { start, end } = useVisibleRange(scrollRef, items.length, rowHeight);
  return (
    <>
      {start > 0 ? <tr aria-hidden="true" className="spacer"><td colSpan={columns} style={{ height: start * rowHeight }} /></tr> : null}
      {items.slice(start, end).map((item, i) => render(item, start + i))}
      {end < items.length ? <tr aria-hidden="true" className="spacer"><td colSpan={columns} style={{ height: (items.length - end) * rowHeight }} /></tr> : null}
    </>
  );
};
