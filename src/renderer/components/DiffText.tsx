/** A changed paragraph as one text: inserted words underlined, deleted ones struck through. */

import type { ChangeItem } from '../../shared/api.ts';

export const DiffText = ({ item }: { item: Pick<ChangeItem, 'segments' | 'kind' | 'before' | 'after'> }) => (
  <p className="diff ui-selectable">
    {item.segments.length ? item.segments.map((s, i) => (s.op === 'insert' ? <ins key={i}>{s.text}</ins> : s.op === 'delete' ? <del key={i}>{s.text}</del> : <span key={i}>{s.text}</span>))
      : item.kind === 'inserted' ? <ins>{item.after}</ins> : item.kind === 'deleted' ? <del>{item.before}</del> : item.after}
  </p>
);
