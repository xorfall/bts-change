/**
 * The agent's suggestions for one document: one flat list in document order under sticky section
 * titles. A tick means the export takes it. An item's name opens it in Review items; Back returns
 * to the same place here. An answer against a rule
 * and an unsure one start unticked and say why; an answer of "not known" has nothing to tick.
 */

import { Fragment, useMemo, useState } from 'react';
import type { InvestigatedDocument, NamedItem, Suggestion } from '../../shared/api.ts';
import { DiffText } from '../components/DiffText.tsx';
import { Mark } from '../components/Mark.tsx';
import { Button, Segmented } from '../components/ui.tsx';
import { plural } from '../lib/format.ts';
import { CONFIDENCE_WORDS, RULE_BASIS_WORDS } from '../lib/states.ts';

type Filter = 'all' | 'used' | 'against' | 'unknown';

const known = (s: Suggestion): boolean => s.proposed.length > 0;
const MATCHES: Record<Filter, (s: Suggestion) => boolean> = { all: () => true, used: (s) => s.used, against: (s) => s.against, unknown: (s) => !known(s) };

const labels = (items: readonly NamedItem[]): string => items.map((i) => i.label).join(', ');

const Items = ({ items, onOpenItem }: { items: readonly NamedItem[]; onOpenItem: (itemKey: string) => void }) => (
  <>
    {items.map((item, i) => (
      <Fragment key={item.label}>
        {i ? ', ' : ''}
        {item.itemKey ? <button type="button" className="link-btn mono" title={`Open ${item.label} in Review items`} onClick={() => onOpenItem(item.itemKey as string)}>{item.label}</button> : item.label}
      </Fragment>
    ))}
  </>
);

const Row = ({ suggestion: s, onUse, onOpenItem }: { suggestion: Suggestion; onUse: (used: boolean) => void; onOpenItem: (itemKey: string) => void }) => (
  <div className="suggestion">
    <input type="checkbox" checked={s.used} disabled={!known(s)} onChange={(e) => onUse(e.target.checked)} aria-label={known(s) ? `Use ${labels(s.proposed)}` : 'No suggestion'} />
    <div className="export-main">
      <div className="suggestion-verdict">
        <span className="mono ui-muted">{s.rule.length ? <Items items={s.rule} onOpenItem={onOpenItem} /> : 'AI-?'}</span>
        <span className="arrow" aria-label="to">→</span>
        {known(s) ? <strong className="mono suggestion-proposed"><Items items={s.proposed} onOpenItem={onOpenItem} /></strong> : <Mark kind="unknown" label="Not known" />}
        {known(s) ? <span className="ui-muted">{CONFIDENCE_WORDS[s.confidence]}</span> : null}
        {s.against ? <Mark kind="warn" label={`Against the rule (${RULE_BASIS_WORDS[s.basis]})`} /> : null}
        {s.change.cell ? <span className="mono ui-faint">{s.change.cell}</span> : null}
      </div>
      {s.why ? <span className="ui-muted suggestion-why">{s.why}</span> : null}
      <DiffText item={s.change} />
    </div>
  </div>
);

export const SuggestionReview = ({ document, onUse, onOpenItem }: { document: InvestigatedDocument; onUse: (numbers: readonly number[], used: boolean) => void; onOpenItem: (itemKey: string) => void }) => {
  const [filter, setFilter] = useState<Filter>('all');
  // Rows chosen when the filter was pressed: ticking must not make the row leave at once.
  const [held, setHeld] = useState<ReadonlySet<number> | null>(null);
  const count = (f: Filter): number => document.suggestions.filter(MATCHES[f]).length;
  const shown = held ? document.suggestions.filter((s) => held.has(s.no)) : document.suggestions;
  const groups = useMemo(() => {
    const out: { location: string; items: Suggestion[] }[] = [];
    for (const s of shown) {
      const last = out[out.length - 1];
      if (last && last.location === s.change.location) last.items.push(s);
      else out.push({ location: s.change.location, items: [s] });
    }
    return out;
  }, [shown]);
  const choose = (f: Filter): void => {
    setFilter(f);
    setHeld(f === 'all' ? null : new Set(document.suggestions.filter(MATCHES[f]).map((s) => s.no)));
  };
  const tickable = shown.filter(known);
  const toTick = tickable.filter((s) => !s.used);

  return (
    <>
      <div className="suggestion-bar">
        <Segmented<Filter> label="Show" value={filter} onChange={choose} options={[
          { value: 'all', label: 'All', count: count('all') },
          { value: 'used', label: 'Used', count: count('used') },
          { value: 'against', label: 'Against a rule', count: count('against') },
          { value: 'unknown', label: 'Not known', count: count('unknown') },
        ]} />
        <span className="toolbar-group">
          <Button kind="ghost" disabled={!toTick.length} onClick={() => onUse(toTick.map((s) => s.no), true)}>Tick shown</Button>
          <Button kind="ghost" disabled={toTick.length === tickable.length} onClick={() => onUse(tickable.filter((s) => s.used).map((s) => s.no), false)}>Untick shown</Button>
        </span>
      </div>
      <div className="suggestions">
        {groups.map((g, i) => (
          <section key={`${g.location}-${i}`}>
            <div className="change-group">{g.location || 'Before the first heading'}<span className="ui-faint">{plural(g.items.length, 'change')}</span></div>
            {g.items.map((s) => <Row key={s.no} suggestion={s} onUse={(used) => onUse([s.no], used)} onOpenItem={onOpenItem} />)}
          </section>
        ))}
        {!shown.length ? <Mark kind="none" label="None of these" /> : null}
      </div>
      {document.confirmed ? <span className="ui-muted">{plural(document.confirmed, 'more change')}: the agent agrees with the rule that decided it.</span> : null}
    </>
  );
};
