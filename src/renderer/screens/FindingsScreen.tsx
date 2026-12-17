/**
 * Findings: the list from the issue tracker and one finding's detail.
 *
 * Layout (consultation 2026-12-16-1231): with nothing selected the table takes the full
 * width; selecting a finding turns the list into a compact two-line strip beside the detail,
 * so document diffs stay readable at 1024 px. Escape or "← All findings" goes back.
 *
 * The list reloads when a job finishes; rows are drawn virtually (1000+ findings), so a
 * reload never moves the scroll position.
 */

import { useEffect, useMemo, useRef, useState } from 'react';
import type { FindingRow, JobView, SkippedHit } from '../../shared/api.ts';
import { ErrorNotice } from '../components/ErrorNotice.tsx';
import { Mark } from '../components/Mark.tsx';
import { Button, Empty, Segmented, Toggles } from '../components/ui.tsx';
import { VirtualRows } from '../components/VirtualRows.tsx';
import { call, useCall } from '../lib/api.ts';
import type { Navigator } from '../lib/navigation.ts';
import { Modal } from '../components/Modal.tsx';
import { ago, dateTime, itemsText, plural } from '../lib/format.ts';
import { documentCell } from '../lib/states.ts';
import { ResetDialog } from './ResetDialog.tsx';
import { FindingDetailPane } from './FindingDetail.tsx';

const ROW_HEIGHT = 34;
const STRIP_ROW_HEIGHT = 52;
type DocFilter = 'all' | 'none' | 'ready' | 'partial' | 'failed';
/** One choice: a finding without commits is always a synced one (before a sync it is not known). */
type SyncFilter = 'all' | 'unsynced' | 'nocommit';

interface Props {
  nav: Navigator;
  jobs: { current: JobView | null; last: JobView | null };
  /** Grows when data changed elsewhere; the list reloads. */
  revision: number;
  onChanged: () => void;
  missingSettings: readonly string[];
  onOpenSettings: () => void;
  onShowRef: (ref: string) => void;
}

export const FindingsScreen = ({ nav, jobs, revision, onChanged, missingSettings, onOpenSettings, onShowRef }: Props) => {
  const [text, setText] = useState('');
  const [docTypes, setDocTypes] = useState<string[]>([]);
  const [docState, setDocState] = useState<DocFilter>('all');
  const [synced, setSynced] = useState<SyncFilter>('all');
  const [statuses, setStatuses] = useState<string[]>([]);
  const [showSkipped, setShowSkipped] = useState(false);
  const [resetting, setResetting] = useState(false);
  const selected = nav.location.finding;
  // Opening a finding from the full list is a step Back returns from; moving within the strip is not.
  const setSelected = (key: string | null): void => {
    if (key === null) nav.replace({ finding: null, findingTab: null });
    else if (selected) nav.replace({ finding: key, findingTab: null });
    else nav.push({ finding: key, findingTab: null });
  };
  const [startError, setStartError] = useState<import('../../shared/api.ts').ErrorView | null>(null);
  const query = useMemo(() => ({ text, docTypes, statuses, documentState: docState, ...(synced === 'unsynced' ? { synced: 'unsynced' as const } : synced === 'nocommit' ? { commits: 'without' as const } : {}), sort: 'item' as const }), [text, docTypes, statuses, docState, synced]);
  const list = useCall('listFindings', [query], [query, revision]);
  const scrollRef = useRef<HTMLDivElement>(null);
  const rows = list.data?.rows ?? [];

  useEffect(() => {
    const onKey = (e: KeyboardEvent): void => {
      if (nav.location.place !== 'findings') return;
      if (e.key === 'Escape' && selected && !(e.target instanceof HTMLInputElement) && !document.querySelector('.ui-modal')) setSelected(null);
      if (selected && (e.key === 'ArrowDown' || e.key === 'ArrowUp') && e.altKey) {
        const index = rows.findIndex((r) => r.key === selected);
        const next = rows[index + (e.key === 'ArrowDown' ? 1 : -1)];
        if (next) setSelected(next.key);
      }
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [selected, rows, nav.location.place]);

  const start = async (request: Parameters<typeof call<'startJob'>>[1]): Promise<void> => {
    const result = await call('startJob', request);
    setStartError(result.ok ? null : result.error);
  };

  const keys = rows.map((r) => r.key);
  const running = Boolean(jobs.current);

  if (missingSettings.length && !list.data?.total) {
    return (
      <Empty title="Connect the issue tracker and the code host first" action={<Button kind="primary" onClick={onOpenSettings}>Open Settings</Button>}>
        Missing: {missingSettings.join(', ')}.
      </Empty>
    );
  }

  return (
    <>
      <div className="toolbar">
        <input className="search" type="search" placeholder="Search key, title, component, description" value={text} onChange={(e) => setText(e.target.value)} aria-label="Search findings" />
        {list.data?.docTypes.length ? <Toggles label="Document types" options={list.data.docTypes} values={docTypes} onChange={setDocTypes} /> : null}
        <Segmented label="Document state" value={docState} onChange={setDocState} options={[
          { value: 'all', label: 'All' }, { value: 'none', label: 'Not compared' }, { value: 'ready', label: 'Compared' }, { value: 'failed', label: 'Failed' },
        ]} />
        <Segmented label="Sync state and commits" value={synced} onChange={setSynced} options={[{ value: 'all', label: 'All' }, { value: 'unsynced', label: 'Not synced' }, { value: 'nocommit', label: 'No commits' }]} />
        {list.data?.statuses.length ? <Toggles label="Tracker status" options={list.data.statuses} values={statuses} onChange={setStatuses} /> : null}
        <div className="toolbar-end">
          <Button onClick={() => void start({ kind: 'discover' })} disabled={running} title="Search the issue tracker for findings">List from tracker</Button>
          <Button onClick={() => void start({ kind: 'sync', keys })} disabled={running || !keys.length} title="Fields, activity, commits and pull requests">Sync {keys.length}</Button>
          <Button kind="primary" onClick={() => void start({ kind: 'refresh', keys })} disabled={running || !keys.length} title="List, sync and compare documents">Sync and compare {keys.length}</Button>
        </div>
      </div>
      <div className="toolbar-note">
        {list.data?.lastDiscovery ? (
          <span>Listed {ago(list.data.lastDiscovery.at)} · {plural(list.data.lastDiscovery.matched, 'finding')}</span>
        ) : <span>Not listed from the tracker yet</span>}
        {list.data?.lastDiscovery?.rejected ? (
          <button type="button" className="pill-btn" onClick={() => setShowSkipped(true)} title="Search hits the title pattern did not accept">
            <Mark kind="warn" /> Skipped · {list.data.lastDiscovery.rejected}
          </button>
        ) : null}
        <span>Showing {rows.length} of {list.data?.total ?? 0}</span>
        <span className="toolbar-end"><Button onClick={() => setResetting(true)} title="Delete all findings, review items and imported spreadsheets">Reset…</Button></span>
      </div>
      {startError ? <div className="toolbar-note"><ErrorNotice error={startError} compact /></div> : null}
      {list.error ? <div className="toolbar-note"><ErrorNotice error={list.error} /></div> : null}
      <div className={`findings${selected ? ' has-detail' : ''}`}>
        {selected ? (
          <Strip rows={rows} selected={selected} onSelect={setSelected} />
        ) : (
          <div className="scroll" ref={scrollRef}>
            {rows.length ? (
              <table className="grid-table">
                <colgroup>
                  <col style={{ width: 120 }} /><col style={{ width: 72 }} /><col style={{ width: 120 }} /><col /><col style={{ width: 120 }} />
                  <col style={{ width: 80 }} /><col style={{ width: 60 }} /><col style={{ width: 160 }} /><col style={{ width: 120 }} />
                </colgroup>
                <thead>
                  <tr><th>Key</th><th>Type</th><th>Items</th><th>Components</th><th>Status</th><th className="num">Commits</th><th className="num">PRs</th><th>Documents</th><th>Synced</th></tr>
                </thead>
                <tbody>
                  <VirtualRows items={rows} rowHeight={ROW_HEIGHT} columns={9} scrollRef={scrollRef} render={(row) => <TableRow key={row.key} row={row} onSelect={setSelected} />} />
                </tbody>
              </table>
            ) : list.loading ? null : (
              <Empty title={list.data?.total ? 'No finding matches these filters' : 'No findings yet'}>
                {list.data?.total ? 'Clear the search or the filters.' : 'Press "List from tracker" to search the issue tracker for findings.'}
              </Empty>
            )}
          </div>
        )}
        {selected ? <FindingDetailPane key={selected} findingKey={selected} nav={nav} jobs={jobs} revision={revision} onChanged={onChanged} onBack={() => setSelected(null)} onStart={start} onShowRef={onShowRef} /> : null}
      </div>
      {resetting ? (
        <ResetDialog running={running} onClose={() => setResetting(false)} onDone={() => {
          setResetting(false);
          nav.forget();
          onChanged();
        }} />
      ) : null}
      {showSkipped ? <SkippedHits onClose={() => setShowSkipped(false)} /> : null}
    </>
  );
};

const TableRow = ({ row, onSelect }: { row: FindingRow; onSelect: (key: string) => void }) => {
  const doc = documentCell(row);
  return (
    <tr className="row" onClick={() => onSelect(row.key)} onKeyDown={(e) => { if (e.key === 'Enter') onSelect(row.key); }} tabIndex={0} title={row.summary}>
      <td className="mono">{row.key}</td>
      <td className="mono">{row.docType ?? <span className="ui-faint">?</span>}</td>
      <td className="mono">{itemsText(row.items)}{row.titleNote ? <> <Mark kind="warn" title={row.titleNote} /></> : null}</td>
      <td>{row.components.join(', ') || <span className="ui-faint">None</span>}</td>
      <td>{row.status}</td>
      <td className="num">{row.syncedAt ? row.commitCount : ''}</td>
      <td className="num">{row.syncedAt ? row.pullRequestCount : ''}</td>
      <td>{row.lastError ? <Mark kind="failed" label={row.lastError.code} title={row.lastError.title} /> : <Mark kind={doc.mark} label={doc.label} />}</td>
      <td title={row.syncedAt ? dateTime(row.syncedAt) : undefined}>{row.syncedAt ? ago(row.syncedAt) : <Mark kind="unknown" label="Never" />}</td>
    </tr>
  );
};

const Strip = ({ rows, selected, onSelect }: { rows: readonly FindingRow[]; selected: string; onSelect: (key: string) => void }) => {
  const ref = useRef<HTMLDivElement>(null);
  useEffect(() => {
    const index = rows.findIndex((r) => r.key === selected);
    const element = ref.current;
    if (!element || index < 0) return;
    const top = index * STRIP_ROW_HEIGHT;
    if (top < element.scrollTop || top > element.scrollTop + element.clientHeight - STRIP_ROW_HEIGHT) element.scrollTop = top - element.clientHeight / 3;
  }, [selected, rows]);
  return (
    <div className="strip scroll" ref={ref} aria-label="Findings">
      {!rows.length ? <Empty title="No finding matches these filters" /> : null}
      {rows.map((row) => {
        const doc = documentCell(row);
        return (
          <button key={row.key} type="button" className={`strip-row${row.key === selected ? ' is-selected' : ''}`} onClick={() => onSelect(row.key)} aria-current={row.key === selected}>
            <span className="strip-line"><span className="mono">{row.key}</span> <span className="ui-muted mono">{row.docType} {itemsText(row.items)}</span></span>
            <span>{row.lastError ? <Mark kind="failed" title={`${row.lastError.code} ${row.lastError.title}`} /> : <Mark kind={doc.mark} title={doc.label} />}</span>
            <span className="strip-line strip-sub">{row.status} · {row.syncedAt ? `${row.commitCount} commits` : 'not synced'}</span>
            <span className="strip-sub">{row.syncedAt ? ago(row.syncedAt) : ''}</span>
          </button>
        );
      })}
    </div>
  );
};

/** The hits the last listing skipped, with why; read-only (the fix is in Settings › Title pattern). */
const SkippedHits = ({ onClose }: { onClose: () => void }) => {
  const hits = useCall('skippedHits', [], []);
  const groups = new Map<string, SkippedHit[]>();
  for (const hit of hits.data ?? []) groups.set(hit.reason, [...(groups.get(hit.reason) ?? []), hit]);
  return (
    <Modal title="Skipped hits" wide subtitle="Issues the search returned but the title pattern did not accept. Change the pattern in Settings if one of them is a finding." onClose={onClose}
      footer={<><span className="ui-muted">{plural(hits.data?.length ?? 0, 'hit')}</span><Button onClick={onClose}>Close</Button></>}>
      {hits.error ? <ErrorNotice error={hits.error} /> : null}
      {[...groups.entries()].map(([reason, list]) => (
        <div key={reason} className="section">
          <div className="section-head"><h2>{reason}</h2><span className="section-meta">{list.length}</span></div>
          <div className="table-frame">
            <table className="grid-table">
              <colgroup><col style={{ width: 120 }} /><col /><col style={{ width: 130 }} /></colgroup>
              <thead><tr><th>Key</th><th>Title</th><th>Tracker status</th></tr></thead>
              <tbody>
                {list.map((hit) => (
                  <tr key={hit.key} className="row" onDoubleClick={() => { if (hit.url) void call('openExternal', hit.url); }} title="Double-click to open in the tracker">
                    <td className="mono">{hit.key}</td>
                    <td className="wrap">{hit.summary}</td>
                    <td>{hit.status}</td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        </div>
      ))}
    </Modal>
  );
};
