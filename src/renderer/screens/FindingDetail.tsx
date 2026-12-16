/**
 * One finding: header (key, document type and items, status, last sync, actions), then four
 * tabs. The default tab is Documents when the finding has compared documents (the question
 * the user opens it for), else Overview.
 */

import { useEffect, useState } from 'react';
import type { Args } from '../../shared/api.ts';
import { ErrorNotice } from '../components/ErrorNotice.tsx';
import { Mark } from '../components/Mark.tsx';
import { Button, Tabs } from '../components/ui.tsx';
import { call, useCall } from '../lib/api.ts';
import type { FindingTab, Navigator } from '../lib/navigation.ts';
import { FindCommits } from './detail/FindCommits.tsx';
import { ago, dateTime, itemsText } from '../lib/format.ts';
import { ActivityTab } from './detail/ActivityTab.tsx';
import { DevelopmentTab } from './detail/DevelopmentTab.tsx';
import { DocumentsTab } from './detail/DocumentsTab.tsx';
import { OverviewTab } from './detail/OverviewTab.tsx';

type TabKey = FindingTab;

interface Props {
  findingKey: string;
  nav: Navigator;
  revision: number;
  onChanged: () => void;
  jobs: { current: import('../../shared/api.ts').JobView | null; last: import('../../shared/api.ts').JobView | null };
  onBack: () => void;
  onStart: (request: Args<'startJob'>[0]) => Promise<void>;
  onShowRef: (ref: string) => void;
}

export const FindingDetailPane = ({ findingKey, nav, revision, onChanged, jobs, onBack, onStart, onShowRef }: Props) => {
  const detail = useCall('findingDetail', [findingKey], [findingKey, revision]);
  const [finding, setFinding] = useState(false);
  const tab = nav.location.findingTab;
  const setTab = (next: TabKey): void => nav.replace({ findingTab: next });
  const data = detail.data;
  useEffect(() => {
    if (data && tab === null) nav.replace({ findingTab: data.documents.length ? 'documents' : 'overview' });
  }, [data, tab, nav]);
  if (!data) {
    return <div className="detail">{detail.error ? <div className="detail-body"><ErrorNotice error={detail.error} /></div> : null}</div>;
  }
  const { row } = data;
  const running = Boolean(jobs.current);
  const foreign = data.documents.reduce((n, d) => n + d.foreignCommits.length, 0);
  const openInTracker = (): void => { void call('openExternal', row.url); };

  return (
    <section className="detail" aria-label={`Finding ${row.key}`}>
      <div className="detail-head">
        <div className="detail-title">
          <button type="button" className="link-btn" onClick={onBack} title="Back to the full list (Esc)">← All findings</button>
        </div>
        <div className="detail-title">
          <h1 className="mono">{row.key}</h1>
          <span className="mono">{row.docType ?? '?'} {itemsText(row.items)}</span>
          <span className="ui-muted">{row.status}{row.resolution ? ` · ${row.resolution}` : ''}</span>
          <div className="detail-actions">
            <Button kind="ghost" onClick={openInTracker} title={row.url}>Open in tracker</Button>
            <Button onClick={() => void onStart({ kind: 'sync', keys: [row.key] })} disabled={running}>Sync</Button>
            <Button kind="primary" onClick={() => void onStart({ kind: 'refresh', keys: [row.key] })} disabled={running} title="Sync, then compare its documents">Sync and compare</Button>
          </div>
        </div>
        <div className="detail-sub">
          <span className="strip-line" title={row.summary}>{row.summary}</span>
        </div>
        <div className="detail-sub">
          {row.syncedAt ? <span title={dateTime(row.syncedAt)}>Synced {ago(row.syncedAt)}</span> : <Mark kind="unknown" label="Never synced: only the title is known" />}
          {data.syncRef ? <button type="button" className="link-btn mono" onClick={() => onShowRef(data.syncRef as string)}>ref {data.syncRef}</button> : null}
          {row.titleNote ? <Mark kind="warn" label={row.titleNote} /> : null}
          {foreign ? <Mark kind="warn" label={`${foreign} foreign commit${foreign === 1 ? '' : 's'} inside the comparison`} /> : null}
        </div>
        {row.lastError ? <ErrorNotice error={row.lastError} /> : null}
      </div>
      <Tabs<TabKey> active={tab ?? 'overview'} onChange={setTab} tabs={[
        { key: 'overview', label: 'Overview' },
        { key: 'documents', label: 'Documents', count: data.documents.length },
        { key: 'development', label: 'Development', count: data.commits.length + data.pullRequests.length },
        { key: 'activity', label: 'Activity', count: data.activities.length },
      ]} />
      <div className="detail-body">
        {tab === 'overview' || tab === null ? <OverviewTab detail={data} onOpenDocuments={() => setTab('documents')} onFindCommits={() => setFinding(true)} /> : null}
        {tab === 'documents' ? <DocumentsTab detail={data} running={running} onStart={onStart} onShowRef={onShowRef} onFindCommits={() => setFinding(true)} /> : null}
        {tab === 'development' ? <DevelopmentTab detail={data} onFindCommits={() => setFinding(true)} onChanged={onChanged} /> : null}
        {tab === 'activity' ? <ActivityTab activities={data.activities} /> : null}
      </div>
      {finding ? <FindCommits detail={data} running={running} onClose={() => setFinding(false)} onChanged={onChanged} onStart={onStart} /> : null}
    </section>
  );
};
