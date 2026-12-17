/**
 * The background job pill in the top bar: fixed width (progress never shifts the bar), one
 * press shows the running job and this session's finished jobs with their outcome, failures
 * (code + ref) and a link into Diagnostics for each.
 */

import type { JobView } from '../../shared/api.ts';
import { ago, plural } from '../lib/format.ts';
import { Mark } from './Mark.tsx';
import { Popover } from './ui.tsx';

const JOB_MARKS: Record<JobView['state'], 'running' | 'failed' | 'ok' | 'warn'> = { running: 'running', failed: 'failed', done: 'ok', paused: 'warn' };
const jobMark = (job: JobView): (typeof JOB_MARKS)[JobView['state']] => JOB_MARKS[job.state];

const JobLine = ({ job, onShowRef }: { job: JobView; onShowRef: (ref: string) => void }) => (
  <div className="section">
    <div className="section-head">
      <Mark kind={jobMark(job)} label={job.label} />
      <span className="section-meta">{job.state === 'running' ? job.activity?.text ?? job.step : ago(job.finishedAt)}</span>
      <span className="section-end"><button type="button" className="link-btn mono" onClick={() => onShowRef(job.ref)}>ref {job.ref}</button></span>
    </div>
    {job.summary ? <div className="ui-muted">{job.summary}</div> : null}
    {job.state === 'running' && job.total ? (
      <div className="job-progress" aria-label={`${job.done} of ${job.total}`}><span style={{ width: `${Math.round((job.done / job.total) * 100)}%` }} /></div>
    ) : null}
    {job.error ? <div className="notice notice-danger is-compact"><div className="notice-head"><strong>{job.error.title}</strong><span className="code-chip">{job.error.code}</span></div><div>{job.error.detail}</div></div> : null}
    {job.failures.length ? (
      <div className="notice notice-danger is-compact">
        <strong>{plural(job.failures.length, 'item')} failed</strong>
        {job.failures.slice(0, 8).map((f) => (
          <div key={f.key} className="notice-head"><span className="mono">{f.key}</span><span className="code-chip">{f.error.code}</span><span className="ui-muted">{f.error.title}</span></div>
        ))}
      </div>
    ) : null}
  </div>
);

export const JobPill = ({ current, history, onShowRef }: { current: JobView | null; history: readonly JobView[]; onShowRef: (ref: string) => void }) => {
  const last = history[0];
  return (
    <Popover label="Jobs" trigger={(open, toggle) => (
      <button type="button" className="job-pill" aria-expanded={open} onClick={toggle}>
        {current ? <Mark kind="running" /> : last ? <Mark kind={jobMark(last)} /> : <Mark kind="none" />}
        <span className="job-pill-text">{current ? `${current.label} · ${current.activity?.text ?? current.current ?? current.step}` : last ? `${last.label} · ${last.state} ${ago(last.finishedAt)}` : 'No job yet'}</span>
        {current?.total ? <span className="job-pill-count">{current.done}/{current.total}</span> : null}
      </button>
    )}>
      {current ? <JobLine job={current} onShowRef={onShowRef} /> : <div className="ui-muted">No job is running.</div>}
      {history.slice(0, 10).map((job) => <JobLine key={job.id} job={job} onShowRef={onShowRef} />)}
    </Popover>
  );
};
