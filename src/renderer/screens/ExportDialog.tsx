/**
 * "Export…": saves documents as Word files whose tracked changes carry the review item that
 * made them as their comment. One dialog, one body (OVR-03): choose the documents, the job
 * runs, then what was saved and what could not be tied to an item stays until closed.
 *
 * The ticked suggestions of the Investigation place go into the files; each document says how
 * many, with the way there.
 */

import { useEffect, useState } from 'react';
import type { ErrorView, ExportResult, InvestigationView, JobView } from '../../shared/api.ts';
import { ErrorNotice } from '../components/ErrorNotice.tsx';
import { Mark } from '../components/Mark.tsx';
import { Modal } from '../components/Modal.tsx';
import { Button, Disclosure } from '../components/ui.tsx';
import { call, useCall } from '../lib/api.ts';
import { itemsText, plural } from '../lib/format.ts';
import { EXPORT_WAITING_WORDS } from '../lib/states.ts';
import { isOpenSuggestion } from './SuggestionReview.tsx';

const itemNames = (items: readonly number[]): string => items.map((n) => `AI-${n}`).join(', ');

export const ExportDialog = ({ jobs, investigation, onOpenInvestigation, onClose, onShowRef }: { jobs: { current: JobView | null; history: readonly JobView[] }; investigation: InvestigationView | null; onOpenInvestigation: (documentId: string) => void; onClose: () => void; onShowRef: (ref: string) => void }) => {
  const list = useCall('exportList', [], []);
  const documents = list.data?.documents ?? [];
  const [left, setLeft] = useState<ReadonlySet<string>>(new Set());
  const [jobId, setJobId] = useState<number | null>(null);
  const [result, setResult] = useState<ExportResult | null>(null);
  const [error, setError] = useState<ErrorView | null>(null);
  const [asking, setAsking] = useState(false);
  const chosen = documents.filter((d) => !left.has(d.id));
  const current = jobs.current?.id === jobId ? jobs.current : null;
  const finished = jobs.history.find((j) => j.id === jobId) ?? null;

  useEffect(() => {
    if (!finished || jobId === null) return;
    if (finished.error) setError(finished.error);
    void call('exportResult', jobId).then((answer) => { if (answer.ok) setResult(answer.value); else setError(answer.error); });
  }, [finished, jobId]);

  const start = async (): Promise<void> => {
    setAsking(true);
    const answer = await call('startExport', chosen.map((d) => d.id));
    setAsking(false);
    if (!answer.ok) setError(answer.error);
    else if (answer.value) {
      setError(null);
      setJobId(answer.value.id);
    }
  };
  const toggle = (id: string): void => setLeft((prior) => {
    const next = new Set(prior);
    if (!next.delete(id)) next.add(id);
    return next;
  });

  const waiting = list.data?.waiting ?? [];
  const exporting = jobId !== null && !finished;
  const found = new Map((investigation?.documents ?? []).map((d) => [d.documentId, d.suggestions.filter(isOpenSuggestion)]));
  const busy = jobs.current && !exporting ? `${jobs.current.label} is running` : undefined;
  const saved = result?.files.filter((f) => f.file).length ?? 0;

  return (
    <Modal wide title="Export change activity" subtitle="One Word file per document: every change is tracked and its comment is the review item that made it" onClose={onClose}
      footer={finished ? (
        <>
          <span className="ui-muted strip-line mono" title={result?.folder}>{result ? result.folder : ''}</span>
          <span className="toolbar-group">
            <Button onClick={() => { setJobId(null); setResult(null); setError(null); list.reload(); }}>Export again…</Button>
            {saved ? <Button onClick={() => void call('openExportFolder', finished.id).then((a) => { if (!a.ok) setError(a.error); })}>Open folder</Button> : null}
            <Button kind="primary" onClick={onClose}>Close</Button>
          </span>
        </>
      ) : (
        <>
          <span className="ui-muted ui-num">{exporting ? 'You can close this; the job goes on' : `${chosen.length} of ${plural(documents.length, 'document')} selected`}</span>
          <span className="toolbar-group">
            <Button onClick={onClose}>{exporting ? 'Close' : 'Cancel'}</Button>
            <Button kind="primary" disabled={!chosen.length || exporting || asking || Boolean(jobs.current)} onClick={() => void start()} title={busy}>
              {exporting ? 'Exporting…' : `Export ${plural(chosen.length, 'document')}…`}
            </Button>
          </span>
        </>
      )}>
      {error ? <ErrorNotice error={error} /> : null}
      {list.error ? <ErrorNotice error={list.error} /> : null}
      <div className="export-body">
        {finished && result ? result.files.map((f) => (
          <div key={f.file ?? f.name} className="export-row">
            <Mark kind={f.error ? 'failed' : 'ok'} />
            <div className="export-main">
              <span className="mono export-name" title={f.file ?? f.name}>{f.file ?? f.name}</span>
              {f.error ? <ErrorNotice error={f.error} compact /> : (
                <>
                  <span className="ui-muted">{plural(f.changes, 'change')} · {f.items.length ? itemNames(f.items) : 'no item'}</span>
                  {f.suggested ? <span className="ui-muted">{plural(f.suggested, 'change')} labelled from the investigation</span> : null}
                  {f.untied ? <Mark kind="warn" label={`${plural(f.untied, 'change')} not tied to an item; the comment says AI-?`} /> : null}
                  {f.without.length ? <Mark kind="warn" label={`No change of their own here: ${itemNames(f.without)}`} /> : null}
                  {f.otherWork ? <span className="ui-muted">{plural(f.otherWork, 'change')} by other work {f.otherWork === 1 ? 'is' : 'are'} in the text without marks</span> : null}
                  {f.note ? <span className="ui-muted">{f.note}</span> : null}
                </>
              )}
            </div>
          </div>
        )) : exporting ? (
          <div className="section" aria-live="polite">
            <Mark kind="running" label={current?.current ? `Saved ${current.current}` : 'Comparing the documents commit by commit'} />
            <div className="job-progress"><span style={{ width: `${current?.total ? Math.round((current.done / current.total) * 100) : 0}%` }} /></div>
            <span className="ui-muted ui-num">{current?.done ?? 0} of {chosen.length}</span>
          </div>
        ) : (
          <>
            {documents.map((d) => (
              <div key={d.id} className="export-row">
                <input type="checkbox" checked={!left.has(d.id)} onChange={() => toggle(d.id)} aria-label={d.name} />
                <div className="export-main">
                  <span className="mono export-name" title={`${d.repoKey} · ${d.path}`}>{d.name}</span>
                  <span className="ui-muted">{plural(d.items.length, 'item')} · {itemsText(d.items)} · {d.findings.length > 3 ? plural(d.findings.length, 'finding') : d.findings.join(', ')}</span>
                  {d.stale.length ? <Mark kind="warn" label={`Commits linked after the last compare: ${d.stale.join(', ')}. Compare again to include them.`} /> : null}
                  {found.get(d.id)?.length ? (
                    <span className="change-line">
                      <span className="ui-num">{found.get(d.id)?.filter((x) => x.used).length} of {plural(found.get(d.id)?.length ?? 0, 'suggestion')} used</span>
                      <button type="button" className="link-btn" onClick={() => onOpenInvestigation(d.id)}>Open in Investigation ›</button>
                    </span>
                  ) : null}
                </div>
              </div>
            ))}
            {list.data && !documents.length ? <Mark kind="none" label="No compared document yet. Sync and compare the findings first." /> : null}
            {waiting.length ? (
              <Disclosure title={`${plural(waiting.length, 'finding')} with no document to export`}>
                {waiting.map((w) => (
                  <div key={w.key} className="change-line">
                    <span className="mono">{w.key}</span><span className="mono ui-muted">{w.docType} {itemsText(w.items)}</span><Mark kind={EXPORT_WAITING_WORDS[w.reason].mark} label={EXPORT_WAITING_WORDS[w.reason].label} />
                  </div>
                ))}
              </Disclosure>
            ) : null}
          </>
        )}
        {finished ? <button type="button" className="link-btn mono export-ref" onClick={() => onShowRef(finished.ref)}>ref {finished.ref}</button> : null}
      </div>
    </Modal>
  );
};
