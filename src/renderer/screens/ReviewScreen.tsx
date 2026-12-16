/**
 * Review items: the imported review spreadsheet(s), each item with the findings that cover it.
 *
 * The question this place answers: which review items have a finding in the tracker (and how
 * far that finding is), which have none, which have several, and which findings cite an item
 * the spreadsheet does not have. Matching is computed every time (domain/reviewItems.ts), so a
 * new import, a new finding or a changed title shows at once.
 *
 * Layout mirrors Findings: full-width table with nothing selected; a compact strip and the
 * item's detail once one is selected. "Open in Findings" pushes a history entry, so Back
 * returns here with the same item, filters and scroll.
 */

import { useMemo, useRef, useState } from 'react';
import type { Citation, ReviewRow } from '../../shared/api.ts';
import { ErrorNotice } from '../components/ErrorNotice.tsx';
import { Mark, type MarkKind } from '../components/Mark.tsx';
import { Button, Empty, Facts, Popover, Segmented, Toggles } from '../components/ui.tsx';
import { VirtualRows } from '../components/VirtualRows.tsx';
import { useCall } from '../lib/api.ts';
import { ago, dateTime, firstLine, plural } from '../lib/format.ts';
import type { Navigator } from '../lib/navigation.ts';
import { DOCUMENT_STATE } from '../lib/states.ts';
import { ImportDialog } from './ImportDialog.tsx';

const ROW_HEIGHT = 34;
type StateFilter = 'all' | 'covered' | 'uncovered' | 'several' | 'citations';

const COVER: Record<ReviewRow['state'], { mark: MarkKind; label: string }> = {
  covered: { mark: 'ok', label: 'Has a finding' },
  uncovered: { mark: 'warn', label: 'No finding' },
  several: { mark: 'running', label: 'Several findings' },
};

export const itemId = (row: Pick<ReviewRow, 'docType' | 'itemNo'>): string => `${row.docType}#${row.itemNo}`;

interface Props {
  nav: Navigator;
  revision: number;
  onChanged: () => void;
  onOpenFinding: (key: string) => void;
  onShowRef: (ref: string) => void;
}

export const ReviewScreen = ({ nav, revision, onChanged, onOpenFinding, onShowRef }: Props) => {
  const list = useCall('reviewList', [], [revision]);
  const [text, setText] = useState('');
  const [docTypes, setDocTypes] = useState<string[]>([]);
  const [state, setState] = useState<StateFilter>('all');
  const [statuses, setStatuses] = useState<string[]>([]);
  const [importing, setImporting] = useState(false);
  const scrollRef = useRef<HTMLDivElement>(null);
  const selected = nav.location.reviewItem;
  const select = (id: string | null): void => {
    if (id === null) nav.replace({ reviewItem: null });
    else if (selected) nav.replace({ reviewItem: id });
    else nav.push({ reviewItem: id });
  };

  const data = list.data;
  const rows = useMemo(() => {
    const needle = text.trim().toLocaleLowerCase('tr');
    return (data?.rows ?? []).filter((r) => {
      if (docTypes.length && !docTypes.includes(r.docType)) return false;
      if (state !== 'all' && state !== 'citations' && r.state !== state) return false;
      if (statuses.length && !r.findings.some((f) => statuses.includes(f.status))) return false;
      if (!needle) return true;
      return [String(r.itemNo), r.section, r.reviewer, r.comment, r.response, ...Object.values(r.extra), ...r.findings.map((f) => f.key)]
        .join('\n').toLocaleLowerCase('tr').includes(needle);
    });
  }, [data, text, docTypes, state, statuses]);
  const citations = useMemo(() => (data?.citations ?? []).filter((c) => !docTypes.length || docTypes.includes(c.docType)), [data, docTypes]);
  const count = (s: ReviewRow['state']): number => (data?.rows ?? []).filter((r) => r.state === s).length;
  const current = rows.find((r) => itemId(r) === selected) ?? data?.rows.find((r) => itemId(r) === selected) ?? null;
  const currentImports = data?.imports.filter((i) => i.current) ?? [];

  if (data && !data.imports.length) {
    return (
      <>
        <Empty title="No review spreadsheet imported" action={<Button kind="primary" onClick={() => setImporting(true)}>Import spreadsheet…</Button>}>
          Import the review comments (.xlsx with a header row such as No · Section · Comment · Response). Each row is matched to the findings by document type and item number.
        </Empty>
        {importing ? <ImportDialog onClose={() => setImporting(false)} onImported={() => { setImporting(false); onChanged(); }} onShowRef={onShowRef} /> : null}
      </>
    );
  }

  return (
    <>
      <div className="toolbar">
        <input className="search" type="search" placeholder="Search number, section, comment, response, finding" value={text} onChange={(e) => setText(e.target.value)} aria-label="Search review items" />
        {data?.docTypes.length ? <Toggles label="Document types" options={data.docTypes} values={docTypes} onChange={setDocTypes} /> : null}
        <Segmented<StateFilter> label="Match" value={state} onChange={(v) => { setState(v); select(null); }} options={[
          { value: 'all', label: 'All', count: data?.rows.length ?? 0 },
          { value: 'uncovered', label: 'No finding', count: count('uncovered') },
          { value: 'several', label: 'Several', count: count('several') },
          { value: 'covered', label: 'Has a finding', count: count('covered') },
          { value: 'citations', label: 'Cited, not in sheet', count: data?.citations.length ?? 0 },
        ]} />
        {data?.statuses.length && state !== 'citations' ? <Toggles label="Finding status" options={data.statuses} values={statuses} onChange={setStatuses} /> : null}
        <div className="toolbar-end">
          {data ? (
            <Popover label="Import history" trigger={(open, toggle) => <Button kind="ghost" onClick={toggle}>{open ? 'Hide history' : `History · ${data.imports.length}`}</Button>}>
              {data.imports.map((imp) => (
                <div key={imp.id} className="section">
                  <div className="section-head">
                    <Mark kind={imp.current ? 'ok' : 'none'} label={`${imp.docType} · ${plural(imp.itemCount, 'item')}`} />
                    <span className="section-meta">{dateTime(imp.at)}</span>
                    {imp.ref ? <span className="section-end"><button type="button" className="link-btn mono" onClick={() => onShowRef(imp.ref as string)}>ref {imp.ref}</button></span> : null}
                  </div>
                  <div className="ui-muted mono strip-line" title={imp.fileName}>{imp.fileName} · {imp.sheet}</div>
                  <div className="ui-muted">{changeWords(imp.changes)}{imp.problems.length ? ` · ${plural(imp.problems.length, 'row')} not read` : ''}</div>
                </div>
              ))}
            </Popover>
          ) : null}
          <Button kind="primary" onClick={() => setImporting(true)}>Import spreadsheet…</Button>
        </div>
      </div>
      <div className="toolbar-note">
        {currentImports.map((i) => <span key={i.id}><span className="mono">{i.docType}</span> {plural(i.itemCount, 'item')} from {i.fileName} · {ago(i.at)}</span>)}
        <span>Showing {state === 'citations' ? `${citations.length} findings` : `${rows.length} of ${data?.rows.length ?? 0} items`}</span>
      </div>
      {list.error ? <div className="toolbar-note"><ErrorNotice error={list.error} /></div> : null}
      {state === 'citations' ? (
        <div className="scroll"><CitationTable citations={citations} onOpenFinding={onOpenFinding} /></div>
      ) : (
        <div className={`findings${current ? ' has-detail' : ''}`}>
          {current ? (
            <div className="strip scroll" aria-label="Review items">
              {rows.map((r) => (
                <button key={itemId(r)} type="button" className={`strip-row${itemId(r) === selected ? ' is-selected' : ''}`} onClick={() => select(itemId(r))} aria-current={itemId(r) === selected}>
                  <span className="strip-line"><span className="mono">{r.docType} {r.itemNo}</span> <span className="ui-muted">{r.section}</span></span>
                  <Mark kind={COVER[r.state].mark} title={COVER[r.state].label} />
                  <span className="strip-line strip-sub">{r.findings.map((f) => f.key).join(', ') || 'No finding'}{r.parts.length > 1 ? ` · ${r.parts.length} comments` : ''}</span>
                  <span />
                </button>
              ))}
            </div>
          ) : (
            <div className="scroll" ref={scrollRef}>
              {rows.length ? (
                <table className="grid-table">
                  <colgroup>
                    <col style={{ width: 56 }} /><col style={{ width: 48 }} /><col style={{ width: 140 }} /><col style={{ width: 96 }} /><col />
                    <col style={{ width: 104 }} /><col style={{ width: 100 }} /><col style={{ width: 128 }} />
                  </colgroup>
                  <thead><tr><th>Type</th><th className="num">No</th><th>Section</th><th>Reviewer</th><th>Comment</th><th>Finding</th><th>Status</th><th>Documents</th></tr></thead>
                  <tbody>
                    <VirtualRows items={rows} rowHeight={ROW_HEIGHT} columns={8} scrollRef={scrollRef} render={(r) => <ItemRow key={itemId(r)} row={r} onSelect={() => select(itemId(r))} />} />
                  </tbody>
                </table>
              ) : list.loading ? null : <Empty title="No item matches these filters">Clear the search or the filters.</Empty>}
            </div>
          )}
          {current ? <ItemDetail row={current} onBack={() => select(null)} onOpenFinding={onOpenFinding} onShowRef={onShowRef} imports={data?.imports ?? []} /> : null}
        </div>
      )}
      {importing ? <ImportDialog onClose={() => setImporting(false)} onImported={() => { setImporting(false); onChanged(); }} onShowRef={onShowRef} /> : null}
    </>
  );
};

const changeWords = (changes: readonly { kind: string }[]): string => {
  if (!changes.length) return 'First import or no change';
  const n = (kind: string): number => changes.filter((c) => c.kind === kind).length;
  return `+${n('added')} added · −${n('removed')} removed · ${n('changed')} changed`;
};

const findingCell = (row: ReviewRow) => {
  if (!row.findings.length) return <Mark kind="warn" label="No finding" />;
  return <span className="mono" title={row.findings.map((f) => `${f.key} ${f.summary}`).join('\n')}>{row.findings.map((f) => f.key).join(', ')}</span>;
};

const documentCellOf = (row: ReviewRow) => {
  const finding = row.findings[0];
  if (!finding) return null;
  if (!finding.syncedAt) return <Mark kind="unknown" label="Not synced" />;
  if (finding.documentState === 'none' && finding.commitCount === 0) return <Mark kind="warn" label="No commits" />;
  const state = DOCUMENT_STATE[finding.documentState];
  return <Mark kind={state.mark} label={state.label} />;
};

const ItemRow = ({ row, onSelect }: { row: ReviewRow; onSelect: () => void }) => (
  <tr className="row" onClick={onSelect} tabIndex={0} onKeyDown={(e) => { if (e.key === 'Enter') onSelect(); }} title={firstLine(row.comment)}>
    <td className="mono">{row.docType}</td>
    <td className="num">{row.itemNo}</td>
    <td>{row.section}</td>
    <td>{row.reviewer}</td>
    <td>{row.parts.length > 1 ? <span className="chip parts-chip">{row.parts.length} comments</span> : null}{firstLine(row.parts[0]?.comment || row.comment)}</td>
    <td>{findingCell(row)}</td>
    <td>{row.findings.map((f) => f.status).join(', ')}</td>
    <td>{documentCellOf(row)}</td>
  </tr>
);

const ItemDetail = ({ row, onBack, onOpenFinding, onShowRef, imports }: {
  row: ReviewRow;
  onBack: () => void;
  onOpenFinding: (key: string) => void;
  onShowRef: (ref: string) => void;
  imports: readonly { id: number; fileName: string; sheet: string; at: string; ref: string | null }[];
}) => {
  const source = imports.find((i) => i.id === row.importId);
  return (
    <section className="detail" aria-label={`Review item ${row.docType} ${row.itemNo}`}>
      <div className="detail-head">
        <div className="detail-title"><button type="button" className="link-btn" onClick={onBack}>← All review items</button></div>
        <div className="detail-title">
          <h1 className="mono">{row.docType} · {row.itemNo}</h1>
          <span className="ui-muted">{row.section}</span>
          <span className="detail-actions"><Mark kind={COVER[row.state].mark} label={COVER[row.state].label} /></span>
        </div>
      </div>
      <div className="detail-body">
        <div className="section">
          <div className="section-head"><h2>Findings</h2><span className="section-meta">matched by document type and item number</span></div>
          {row.findings.length ? (
            <div className="doc-switch">
              {row.findings.map((f) => (
                <button key={f.key} type="button" className="doc-switch-row" onClick={() => onOpenFinding(f.key)} title="Open in Findings">
                  <span className="mono">{f.key}</span>
                  <span className="strip-line">{f.summary}</span>
                  <span className="ui-muted">{f.status} · Open ›</span>
                </button>
              ))}
            </div>
          ) : <Mark kind="warn" label={`No finding in the tracker lists ${row.docType} item ${row.itemNo}`} />}
        </div>
        <div className="section">
          <div className="section-head">
            <h2>{row.parts.length > 1 ? `${row.parts.length} comments under this number` : 'Comment'}</h2>
            {row.parts.length > 1 ? <span className="section-meta">one per spreadsheet row</span> : null}
          </div>
          <div className="parts">
            {row.parts.map((part, i) => (
              <div key={part.row} className="part">
                <div className="part-head">
                  {row.parts.length > 1 ? <span className="mono part-no">{row.itemNo}.{i + 1}</span> : null}
                  <span className="ui-muted">Row {part.row}</span>
                  {part.section && part.section !== row.section ? <span className="ui-muted">{part.section}</span> : null}
                  {part.reviewer && part.reviewer !== row.reviewer ? <span className="ui-muted">{part.reviewer}</span> : null}
                </div>
                <div className="part-columns">
                  <div>
                    <div className="ui-kicker">Comment</div>
                    {part.comment ? <p className="prose ui-selectable">{part.comment}</p> : <span className="ui-faint">Empty</span>}
                  </div>
                  <div>
                    <div className="ui-kicker">Response</div>
                    {part.response ? <p className="prose ui-selectable">{part.response}</p> : <span className="ui-faint">No response written</span>}
                  </div>
                </div>
                {Object.entries(part.extra).map(([header, value]) => (
                  <div key={header}>
                    <div className="ui-kicker">{header}</div>
                    <p className="prose ui-selectable">{value}</p>
                  </div>
                ))}
              </div>
            ))}
          </div>
        </div>
        <div className="section">
          <div className="section-head"><h2>From the spreadsheet</h2></div>
          <Facts rows={[
            ['Reviewer', row.reviewer], ['Project', row.project], ['Document name', row.documentName], ['Document number', <span key="n" className="mono">{row.documentNumber}</span>],
            ['File', source ? <span key="f" className="mono">{source.fileName} · {source.sheet}</span> : null],
            ['Rows', `${row.firstRow}${row.lastRow !== row.firstRow ? `–${row.lastRow}` : ''}`],
            ['Imported', source ? <span key="i">{dateTime(source.at)}{source.ref ? <> · <button type="button" className="link-btn mono" onClick={() => onShowRef(source.ref as string)}>ref {source.ref}</button></> : null}</span> : null],
          ]} />
        </div>
      </div>
    </section>
  );
};

const CitationTable = ({ citations, onOpenFinding }: { citations: readonly Citation[]; onOpenFinding: (key: string) => void }) => (
  citations.length ? (
    <table className="grid-table">
      <colgroup><col style={{ width: 120 }} /><col style={{ width: 64 }} /><col style={{ width: 160 }} /><col /><col style={{ width: 130 }} /></colgroup>
      <thead><tr><th>Finding</th><th>Type</th><th>Items not in sheet</th><th>Title</th><th>Status</th></tr></thead>
      <tbody>
        {citations.map((c) => (
          <tr key={c.key} className="row" onClick={() => onOpenFinding(c.key)} title="Open in Findings">
            <td className="mono">{c.key}</td>
            <td className="mono">{c.docType}</td>
            <td><Mark kind="failed" label={c.missing.join(', ')} /></td>
            <td>{c.summary}</td>
            <td>{c.status}</td>
          </tr>
        ))}
      </tbody>
    </table>
  ) : <Empty title="Every item a finding cites is in the spreadsheet" />
);
