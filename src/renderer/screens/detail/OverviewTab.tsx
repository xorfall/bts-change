/**
 * Overview: first the document verdict (what was compared, foreign commits, failures), then
 * the audit items from the description table, then the fields. Every other field the tracker
 * reported is one press away.
 */

import type { FindingDetail } from '../../../shared/api.ts';
import { Mark } from '../../components/Mark.tsx';
import { Button, Disclosure, Empty, Facts } from '../../components/ui.tsx';
import { dateTime, middle, plural } from '../../lib/format.ts';

const valueText = (value: unknown): string => (Array.isArray(value) ? value.join(', ') : value && typeof value === 'object' ? JSON.stringify(value) : String(value ?? ''));

export const OverviewTab = ({ detail, onOpenDocuments, onFindCommits }: { detail: FindingDetail; onOpenDocuments: () => void; onFindCommits: () => void }) => {
  const { finding, row } = detail;
  const items = row.items;
  // The description table rows whose first cell is one of the finding's items.
  const tables = finding?.descriptionTables ?? [];
  const itemRows = tables.flatMap((t) => t.rows.filter((r) => items.includes(Number((r[0] ?? '').trim()))).map((r) => ({ header: t.header, row: r })));
  const missingItems = items.filter((n) => !itemRows.some((r) => Number((r.row[0] ?? '').trim()) === n));

  return (
    <>
      <div className="section">
        <div className="section-head"><h2>Documents</h2></div>
        {detail.documents.length ? (
          <div className="doc-switch">
            {detail.documents.map((d) => (
              <button key={d.id} type="button" className="doc-switch-row" onClick={onOpenDocuments}>
                {d.status === 'failed' ? <Mark kind="failed" /> : d.foreignCommits.length ? <Mark kind="warn" /> : <Mark kind="ok" />}
                <span className="mono strip-line" title={d.path}>{middle(d.path, 64)}</span>
                <span className="ui-muted">
                  {d.status === 'failed' ? `${d.error?.code ?? ''} failed` : `${plural(d.items.length, 'change')}${d.foreignCommits.length ? ` · ${plural(d.foreignCommits.length, 'foreign commit')}` : ''}`}
                </span>
              </button>
            ))}
          </div>
        ) : !row.syncedAt ? (
          <Mark kind="unknown" label="Not synced yet: commits and documents are not known" />
        ) : detail.commits.length ? (
          <Mark kind="none" label="Not compared yet: press Sync and compare" />
        ) : (
          <div className="toolbar-group">
            <Mark kind="warn" label="No commit is linked to this finding" />
            <Button onClick={onFindCommits}>Find commits…</Button>
          </div>
        )}
      </div>

      <div className="section">
        <div className="section-head">
          <h2>Audit items</h2>
          <span className="section-meta">from the description table</span>
        </div>
        {!finding ? <Mark kind="unknown" label="Not synced yet" /> : itemRows.length ? (
          <div className="table-frame">
            <table className="grid-table item-table">
              <thead><tr>{(itemRows[0]?.header.length ? itemRows[0].header : itemRows[0]?.row.map((_, i) => `Column ${i + 1}`) ?? []).map((h, i) => <th key={i}>{h}</th>)}</tr></thead>
              <tbody>
                {itemRows.map(({ row: cells }, i) => (
                  <tr key={i}>{cells.map((c, j) => <td key={j} className="wrap"><p className="prose">{c}</p></td>)}</tr>
                ))}
              </tbody>
            </table>
          </div>
        ) : tables.length ? (
          <Mark kind="warn" label={`No row of the description table is numbered ${items.join(', ')}`} />
        ) : (
          <Mark kind="none" label="The description has no table" />
        )}
        {finding && itemRows.length && missingItems.length ? <Mark kind="warn" label={`No row for item ${missingItems.join(', ')}`} /> : null}
      </div>

      {finding ? (
        <div className="section">
          <div className="section-head"><h2>Fields</h2></div>
          <Facts rows={[
            ['Components', finding.components.length ? <span className="chips">{finding.components.map((c) => <span key={c} className="chip mono">{c}</span>)}</span> : null],
            ['Labels', finding.labels.length ? <span className="chips">{finding.labels.map((c) => <span key={c} className="chip">{c}</span>)}</span> : null],
            ['Type', finding.issueType],
            ['Priority', finding.priority],
            ['Resolution', finding.resolution],
            ['Affects versions', finding.affectsVersions.join(', ')],
            ['Fix versions', finding.fixVersions.join(', ')],
            ['Reporter', finding.reporter],
            ['Assignee', finding.assignee],
            ['Created', dateTime(finding.created)],
            ['Updated', dateTime(finding.updated)],
          ]} />
          <Disclosure title="All fields" meta={<span className="ui-faint">{Object.keys(finding.otherFields).length}</span>}>
            <Facts rows={Object.entries(finding.otherFields).map(([k, v]) => [k, valueText(v)] as [string, string])} />
          </Disclosure>
          <Disclosure title="Description as written">
            <pre className="prose mono ui-selectable">{finding.descriptionRaw || 'Empty'}</pre>
          </Disclosure>
        </div>
      ) : (
        <Empty title="Only the title is known">Sync the finding to read its fields, activity and development.</Empty>
      )}
    </>
  );
};
