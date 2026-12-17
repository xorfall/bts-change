/**
 * Review items: the primary place. Left, every review item (AI) of the imported spreadsheet,
 * grouped by document type, with its state. Right, the item in focus: what was asked, and what
 * changed in the document's matching section (screens/AiFocus.tsx).
 *
 * Design: consultation 2026-12-16-1535 (draft A, reading column). Two content panes beside the
 * rail at every width; the list narrows under 1200 px. The selection lives in the navigation
 * Location, so leaving and coming back (or Back from a finding) returns to the same item.
 */

import { useMemo, useState } from 'react';
import type { AiRow, InvestigationView, JobView } from '../../shared/api.ts';
import { ErrorNotice } from '../components/ErrorNotice.tsx';
import { Mark } from '../components/Mark.tsx';
import { Button, Empty, Popover, Segmented } from '../components/ui.tsx';
import { useCall } from '../lib/api.ts';
import { ago, dateTime, plural } from '../lib/format.ts';
import type { Navigator } from '../lib/navigation.ts';
import { AI_STATE_WORDS } from '../lib/states.ts';
import { AiFocusPane } from './AiFocus.tsx';
import { ExportDialog } from './ExportDialog.tsx';
import { ImportDialog } from './ImportDialog.tsx';

type StateFilter = 'all' | AiRow['state'] | 'citations';

interface Props {
  nav: Navigator;
  jobs: { current: JobView | null; history: readonly JobView[] };
  revision: number;
  investigation: InvestigationView | null;
  onChanged: () => void;
  onOpenFinding: (key: string, tab?: 'documents' | 'development') => void;
  onShowRef: (ref: string) => void;
}

const STATE_ORDER: readonly AiRow['state'][] = ['here', 'chosen', 'elsewhere', 'nocommit', 'notcompared', 'failed', 'nofinding', 'notype'];

export const ReviewScreen = ({ nav, jobs, revision, investigation, onChanged, onOpenFinding, onShowRef }: Props) => {
  const list = useCall('aiList', [], [revision]);
  const [text, setText] = useState('');
  const [docType, setDocType] = useState('all');
  const [state, setState] = useState<StateFilter>('all');
  const [importing, setImporting] = useState(false);
  const [exporting, setExporting] = useState(false);
  const selected = nav.location.reviewItem;
  const select = (id: string): void => (selected ? nav.replace({ reviewItem: id }) : nav.push({ reviewItem: id }));

  const data = list.data;
  const ofType = useMemo(() => (data?.rows ?? []).filter((r) => docType === 'all' || r.docType === docType), [data, docType]);
  const rows = useMemo(() => {
    const needle = text.trim().toLocaleLowerCase('tr');
    return ofType.filter((r) => {
      if (state !== 'all' && state !== 'citations' && r.state !== state) return false;
      if (!needle) return true;
      return `${r.itemNo}\n${r.section}\n${r.firstComment}\n${r.documentName}\n${r.findings.map((f) => f.key).join(' ')}`.toLocaleLowerCase('tr').includes(needle);
    });
  }, [ofType, text, state]);
  const groups = useMemo(() => {
    const out = new Map<string, AiRow[]>();
    for (const r of rows) out.set(r.docType, [...(out.get(r.docType) ?? []), r]);
    return [...out.entries()].sort(([a], [b]) => (a === '' ? 1 : b === '' ? -1 : a.localeCompare(b)));
  }, [rows]);
  const count = (s: AiRow['state']): number => ofType.filter((r) => r.state === s).length;
  const current = data?.imports.find((i) => i.current);
  const importDialog = importing ? <ImportDialog onClose={() => setImporting(false)} onImported={() => { setImporting(false); onChanged(); }} onShowRef={onShowRef} /> : null;

  if (data && !data.imports.length) {
    return (
      <>
        <Empty title="No review spreadsheet imported" action={<Button kind="primary" onClick={() => setImporting(true)}>Import spreadsheet…</Button>}>
          Import the project's review comments (.xlsx). Each row's document type is read from its document name; each item is matched to the findings that cite it and to the change in its section.
        </Empty>
        {importDialog}
      </>
    );
  }

  return (
    <>
      <div className="toolbar-note ai-bar">
        {current ? <span>{plural(current.itemCount, 'item')} from <span className="mono">{current.fileName}</span> · {ago(current.at)}</span> : <span>Loading…</span>}
        <span className="toolbar-end">
          {data ? (
            <Popover label="Import history" trigger={(open, toggle) => <Button kind="ghost" onClick={toggle}>{open ? 'Hide history' : `History · ${data.imports.length}`}</Button>}>
              {data.imports.map((imp) => (
                <div key={imp.id} className="section">
                  <div className="section-head">
                    <Mark kind={imp.current ? 'ok' : 'none'} label={plural(imp.itemCount, 'item')} />
                    <span className="section-meta">{dateTime(imp.at)}</span>
                    {imp.ref ? <span className="section-end"><button type="button" className="link-btn mono" onClick={() => onShowRef(imp.ref as string)}>ref {imp.ref}</button></span> : null}
                  </div>
                  <div className="ui-muted mono strip-line" title={imp.fileName}>{imp.fileName} · {imp.sheet}</div>
                  {imp.docType ? <div className="ui-muted">{imp.docType}</div> : null}
                </div>
              ))}
            </Popover>
          ) : null}
          <Button onClick={() => setImporting(true)}>Import spreadsheet…</Button>
          <Button onClick={() => setExporting(true)} title="Word files with each change's review item as its comment">Export…</Button>
        </span>
      </div>
      {list.error ? <div className="toolbar-note"><ErrorNotice error={list.error} /></div> : null}
      <div className="ai-work">
        <aside className="ai-list" aria-label="Review items">
          <div className="ai-tools">
            <input className="search" type="search" placeholder="Search number, section, comment" value={text} onChange={(e) => setText(e.target.value)} aria-label="Search review items" />
            <Segmented label="Document type" value={docType} onChange={setDocType} options={[
              { value: 'all', label: 'All', count: data?.rows.length ?? 0 },
              ...(data?.docTypes ?? []).map((t) => ({ value: t, label: t, count: data?.rows.filter((r) => r.docType === t).length ?? 0 })),
            ]} />
            <Segmented<StateFilter> label="State" value={state} onChange={setState} options={[
              { value: 'all', label: 'All' },
              ...STATE_ORDER.filter((s) => count(s) > 0 || s === 'here' || s === 'elsewhere').map((s) => ({ value: s, label: AI_STATE_WORDS[s].short, count: count(s) })),
              ...(data?.citations.length ? [{ value: 'citations' as const, label: 'Cited, not in sheet', count: data.citations.length }] : []),
            ]} />
          </div>
          <div className="ai-rows">
            {state === 'citations' ? (data?.citations ?? []).map((c) => (
              <button key={c.key} type="button" className="ai-row" onClick={() => onOpenFinding(c.key)}>
                <span className="ai-no mono">{c.docType}</span>
                <span className="ai-sec"><span className="mono">{c.key}</span> cites {c.missing.map((n) => `AI-${n}`).join(', ')}</span>
                <span className="ai-state"><Mark kind="failed" /><span>Not in the spreadsheet · {c.status}</span></span>
              </button>
            )) : groups.map(([type, items]) => (
              <div key={type || 'none'}>
                <div className="ai-group"><span>{type || 'Type not read'}</span><span className="mono">{plural(items.length, 'item')}</span></div>
                {items.map((r) => {
                  const words = AI_STATE_WORDS[r.state];
                  return (
                    <button key={r.id} type="button" className={`ai-row${r.id === selected ? ' is-selected' : ''}`} aria-current={r.id === selected} onClick={() => select(r.id)}>
                      <span className="ai-no mono">{r.itemNo}</span>
                      <span className="ai-sec" title={r.section}>{r.section || <span className="ui-faint">No section</span>}</span>
                      <span className="ai-state">
                        <Mark kind={words.mark} />
                        <span>{words.label}</span>
                        {r.findings.length ? <span className="mono">· {r.findings.map((f) => f.key).join(', ')}</span> : null}
                        {r.commentCount > 1 ? <span>· {r.commentCount} comments</span> : null}
                      </span>
                    </button>
                  );
                })}
              </div>
            ))}
            {data && !rows.length && state !== 'citations' ? <Empty title="No item matches">Clear the search or the filters.</Empty> : null}
          </div>
        </aside>
        {selected ? (
          <AiFocusPane key={selected} id={selected} revision={revision} running={Boolean(jobs.current)} nav={nav} onChanged={onChanged} onOpenFinding={onOpenFinding} onShowRef={onShowRef} />
        ) : (
          <section className="ai-focus">
            <Empty title="Choose a review item">
              {data ? `${count('here')} changed in their section · ${count('elsewhere')} changed elsewhere only · ${count('nocommit')} without commits · ${count('nofinding')} without a finding` : null}
            </Empty>
          </section>
        )}
      </div>
      {importDialog}
      {exporting ? <ExportDialog jobs={jobs} investigation={investigation} onOpenInvestigation={(id) => { setExporting(false); nav.push({ place: 'investigation', investigationDocument: id }); }} onClose={() => setExporting(false)} onShowRef={(ref) => { setExporting(false); onShowRef(ref); }} /> : null}
    </>
  );
};
