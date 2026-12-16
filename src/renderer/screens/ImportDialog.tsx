/**
 * Import a review spreadsheet in two layers (UX-25):
 *   1. file, sheet, document type and the preview (items, changes against the current import,
 *      rows not read);
 *   2. one disclosure with the header row and the column of each field, opened by itself only
 *      when a required column was not found.
 * Every change asks for a new preview; Import writes what the last preview showed. Nothing is
 * written before Import.
 */

import { useCallback, useEffect, useState } from 'react';
import type { ErrorView, ReviewImportPreview } from '../../shared/api.ts';
import { REVIEW_FIELDS, REVIEW_FIELD_WORDS, type ReviewField } from '../../core/domain/reviewItems.ts';
import { ErrorNotice } from '../components/ErrorNotice.tsx';
import { Mark } from '../components/Mark.tsx';
import { Modal } from '../components/Modal.tsx';
import { Button, Disclosure, Popover, Segmented } from '../components/ui.tsx';
import { call } from '../lib/api.ts';
import { plural } from '../lib/format.ts';

interface Options {
  sheet?: string;
  headerRow?: number;
  fields?: Partial<Record<ReviewField, number | null>>;
  docType?: string;
}

const columnLetter = (index: number): string => {
  let n = index + 1;
  let out = '';
  while (n > 0) {
    const r = (n - 1) % 26;
    out = String.fromCharCode(65 + r) + out;
    n = Math.floor((n - 1) / 26);
  }
  return out;
};

export const ImportDialog = ({ onClose, onImported, onShowRef }: { onClose: () => void; onImported: () => void; onShowRef: (ref: string) => void }) => {
  const [file, setFile] = useState<{ token: string; fileName: string } | null>(null);
  const [options, setOptions] = useState<Options>({});
  const [preview, setPreview] = useState<ReviewImportPreview | null>(null);
  const [error, setError] = useState<ErrorView | null>(null);
  const [loading, setLoading] = useState(false);
  const [importing, setImporting] = useState(false);

  const pick = useCallback(async (): Promise<void> => {
    const answer = await call('pickReviewFile');
    if (!answer.ok) setError(answer.error);
    else if (answer.value) {
      setFile(answer.value);
      setOptions({});
    } else if (!file) onClose();
  }, [file, onClose]);

  useEffect(() => {
    void pick();
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  useEffect(() => {
    if (!file) return;
    let live = true;
    setLoading(true);
    void call('previewReviewImport', file.token, options).then((answer) => {
      if (!live) return;
      setLoading(false);
      if (answer.ok) {
        setPreview(answer.value);
        setError(null);
      } else setError(answer.error);
    });
    return () => { live = false; };
  }, [file, options]);

  const runImport = async (): Promise<void> => {
    if (!file || !preview) return;
    setImporting(true);
    const answer = await call('importReview', file.token, options);
    setImporting(false);
    if (answer.ok) onImported();
    else setError(answer.error);
  };

  const p = preview;
  const visibleSheets = p?.sheets.filter((s) => !s.hidden) ?? [];
  const changes = p?.changes;
  const n = (kind: string): number => changes?.filter((c) => c.kind === kind).length ?? 0;

  return (
    <Modal wide title="Import review spreadsheet" subtitle={file ? <span className="mono">{file.fileName}</span> : 'Choose an .xlsx file'} onClose={onClose}
      footer={(
        <>
          <Button kind="ghost" onClick={() => void pick()}>Choose another file…</Button>
          <span className="toolbar-group">
            <Button onClick={onClose}>Cancel</Button>
            <Button kind="primary" disabled={!p?.ready || loading || importing} onClick={() => void runImport()}>
              {importing ? 'Importing…' : p?.ready ? `Import ${plural(p.itemCount, 'item')}` : 'Import'}
            </Button>
          </span>
        </>
      )}>
      {error ? <ErrorNotice error={error} /> : null}
      {p ? (
        <>
          {visibleSheets.length > 1 ? (
            <div className="field">
              <label>Sheet</label>
              <Segmented label="Sheet" value={p.sheet} onChange={(sheet) => setOptions({ sheet })} options={visibleSheets.map((s) => ({ value: s.name, label: s.name }))} />
            </div>
          ) : null}
          <div className="field">
            <label>Document types</label>
            <div>
              <div className="chips">{p.types.map((t) => <span key={t.docType} className="chip"><span className="mono">{t.docType}</span>&nbsp;{t.items}</span>)}</div>
              <div className="field-hint">Read from each row's document name or number</div>
            </div>
          </div>
          {p.unknown.length ? (
            <div className="field">
              <label>Type not read</label>
              <div>
                <div className="change-line"><Mark kind="warn" label={`${plural(p.unknown.reduce((n, u) => n + u.items, 0), 'item')} of ${p.unknown.map((u) => `"${u.document}"`).join(', ')}`} /></div>
                <Segmented label="Type for these rows" value={p.fallbackType ?? ''} onChange={(docType) => setOptions({ ...options, ...(docType ? { docType } : { docType: undefined }) })}
                  options={[{ value: '', label: 'Leave as not known' }, ...p.docTypes.map((t) => ({ value: t, label: t }))]} />
                <div className="field-hint">Or add the type to Settings › Title pattern › Document types</div>
              </div>
            </div>
          ) : null}
          <div className="import-preview" aria-busy={loading}>
            {p.missing.length ? <Mark kind="failed" label={`Columns not found: ${p.missing.join(', ')}. Choose them under Columns.`} />
              : p.itemCount ? (
                <>
                  <div className="section-head">
                    <h2>{plural(p.itemCount, 'item')}</h2>
                    <span className="section-meta">rows {(p.headerRow ?? 0) + 2}–{p.sheets.find((s) => s.name === p.sheet)?.rows ?? ''} of {p.sheet}</span>
                  </div>
                  {p.sameFileAsCurrent ? <Mark kind="none" label="This is the same file as the current import" /> : null}
                  {changes === null ? <Mark kind="ok" label="First import" />
                    : changes && changes.length ? (
                      <Disclosure title={`Against the current import: +${n('added')} added · −${n('removed')} removed · ${n('changed')} changed`}>
                        {changes.map((c) => (
                          <div key={`${c.kind}${c.itemNo}`} className="change-line">
                            <Mark kind={c.kind === 'removed' ? 'failed' : c.kind === 'added' ? 'ok' : 'running'} label={`${c.docType || '?'} ${c.itemNo} ${c.kind}`} />
                            {c.fields.length ? <span className="ui-muted">{c.fields.join(', ')}</span> : null}
                          </div>
                        ))}
                      </Disclosure>
                    ) : <Mark kind="ok" label="No change against the current import" />}
                  <div className="sample">
                    {p.sample.map((item) => (
                      <div key={`${item.docType}${item.itemNo}`} className="change-line"><span className="mono">{item.docType || '?'} {item.itemNo}</span><span className="ui-muted">{item.section}</span><span className="strip-line">{(item.parts[0]?.comment ?? item.comment).split('\n')[0]}</span>{item.parts.length > 1 ? <span className="chip parts-chip">{item.parts.length} comments</span> : null}</div>
                    ))}
                  </div>
                </>
              ) : <Mark kind="warn" label="No numbered row below the header" />}
            {p.problems.length ? (
              <Disclosure title={`${plural(p.problems.length, 'row')} not read`}>
                {p.problems.map((problem) => <div key={`${problem.row}${problem.message}`} className="change-line"><span className="mono">Row {problem.row}</span><span>{problem.message}</span></div>)}
              </Disclosure>
            ) : null}
          </div>
          <Disclosure key={p.missing.length ? 'open' : 'closed'} defaultOpen={p.missing.length > 0} title={`Columns · header in row ${p.headerRow === null ? '?' : p.headerRow + 1}`}>
            <div className="field">
              <label>Header row</label>
              <input className="input mono days-input" type="number" min={1} value={p.headerRow === null ? '' : p.headerRow + 1}
                onChange={(e) => { const v = Number(e.target.value); if (v >= 1) setOptions({ ...options, headerRow: v - 1, fields: undefined }); }} />
            </div>
            {REVIEW_FIELDS.map((field) => {
              const index = p.mapping?.fields[field] ?? null;
              return (
                <div key={field} className="field">
                  <label>{REVIEW_FIELD_WORDS[field]}{field === 'no' || field === 'comment' ? ' (required)' : ''}</label>
                  <Popover label={`Column for ${REVIEW_FIELD_WORDS[field]}`} align="start" trigger={(_open, toggle) => (
                    <Button onClick={toggle}>{index === null ? 'No column' : `${columnLetter(index)} · ${p.headers[index] ?? ''}`}</Button>
                  )}>
                    <div className="column-list">
                      <button type="button" className="column-option" onClick={() => setOptions({ ...options, fields: { ...options.fields, [field]: null } })}>No column</button>
                      {p.headers.map((header, i) => header.trim() ? (
                        <button key={i} type="button" className="column-option" onClick={() => setOptions({ ...options, fields: { ...options.fields, [field]: i } })}>
                          <span className="mono">{columnLetter(i)}</span> {header}
                        </button>
                      ) : null)}
                    </div>
                  </Popover>
                </div>
              );
            })}
            {p.mapping?.extra.length ? <div className="field-hint">Also kept as extra text: {p.mapping.extra.map((e) => e.header).join(', ')}</div> : null}
          </Disclosure>
        </>
      ) : loading ? <span className="ui-muted">Reading the file…</span> : null}
      {error?.ref ? <button type="button" className="link-btn mono" onClick={() => onShowRef(error.ref as string)}>Show the operation in Diagnostics ›</button> : null}
    </Modal>
  );
};
