/**
 * Activity: every comment, field change and work log, oldest first (the order the work
 * happened), filterable by kind.
 */

import { useState } from 'react';
import type { Activity } from '../../../shared/api.ts';
import { Mark, type MarkKind } from '../../components/Mark.tsx';
import { Empty, Segmented } from '../../components/ui.tsx';
import { dateTime, seconds } from '../../lib/format.ts';

type Filter = 'all' | Activity['kind'];
const KIND: Record<Activity['kind'], { mark: MarkKind; label: string }> = {
  comment: { mark: 'none', label: 'Comment' },
  change: { mark: 'running', label: 'Changed' },
  worklog: { mark: 'ok', label: 'Work log' },
};

export const ActivityTab = ({ activities }: { activities: readonly Activity[] }) => {
  const [filter, setFilter] = useState<Filter>('all');
  const [newestFirst, setNewestFirst] = useState(false);
  const count = (k: Activity['kind']): number => activities.filter((a) => a.kind === k).length;
  let shown = activities.filter((a) => filter === 'all' || a.kind === filter);
  if (newestFirst) shown = [...shown].reverse();
  if (!activities.length) return <Empty title="No activity">The finding has no comment, change or work log, or it was not synced yet.</Empty>;
  return (
    <>
      <div className="toolbar-group">
        <Segmented<Filter> label="Activity kind" value={filter} onChange={setFilter} options={[
          { value: 'all', label: 'All', count: activities.length },
          { value: 'comment', label: 'Comments', count: count('comment') },
          { value: 'change', label: 'Changes', count: count('change') },
          { value: 'worklog', label: 'Work logs', count: count('worklog') },
        ]} />
        <Segmented label="Order" value={newestFirst ? 'new' : 'old'} onChange={(v) => setNewestFirst(v === 'new')} options={[{ value: 'old', label: 'Oldest first' }, { value: 'new', label: 'Newest first' }]} />
      </div>
      <div className="timeline">
        {shown.map((a) => (
          <div key={`${a.kind}-${a.sourceId}`} className="event">
            <span className="event-time">{dateTime(a.created)}</span>
            <Mark kind={KIND[a.kind].mark} title={KIND[a.kind].label} />
            <div>
              <div className="event-head">
                <span className="event-author">{a.author ?? 'Unknown'}</span>
                <span className="ui-muted">{KIND[a.kind].label}{a.kind === 'worklog' && a.timeSpentSeconds ? ` · ${seconds(a.timeSpentSeconds)}` : ''}</span>
              </div>
              {a.kind === 'change' ? a.changes.map((c, i) => (
                <div key={i} className="change-line">
                  <span className="ui-muted">{c.field}</span>
                  <span>{c.before ?? <span className="ui-faint">empty</span>}</span>
                  <span className="arrow">→</span>
                  <span>{c.after ?? <span className="ui-faint">empty</span>}</span>
                </div>
              )) : null}
              {a.body ? <p className="prose ui-selectable">{a.body}</p> : null}
            </div>
          </div>
        ))}
      </div>
    </>
  );
};
