/**
 * Long operations run as jobs: one at a time, each in its own trace, reporting progress.
 *
 * Why one at a time: the servers are shared and slow; parallel syncs make failures harder to
 * read in the logs and add little. A second request while one runs is refused with E-APP-409
 * and the UI shows the running job instead.
 *
 * A job never throws to its caller: its outcome (done / failed, with per-item failures) is in
 * its JobView, pushed to listeners at every step and kept for the session (last 50).
 */

import { asAppError, type ErrorView, AppError } from '../errors.ts';
import { getLogger, trace } from '../observability/log.ts';

const log = getLogger('jobs');
const KEPT_JOBS = 50;

export const JOB_KINDS = ['discover', 'sync', 'compare', 'refresh', 'export', 'investigate'] as const;
export type JobKind = (typeof JOB_KINDS)[number];

export interface JobItemFailure {
  readonly key: string;
  readonly error: ErrorView;
}

export interface JobView {
  readonly id: number;
  readonly kind: JobKind;
  readonly label: string;
  /** paused: it ended early, kept its work and can go on later. */
  readonly state: 'running' | 'done' | 'failed' | 'paused';
  readonly step: string;
  readonly done: number;
  readonly total: number | null;
  readonly current: string | null;
  /** The newest thing that happened, in words: shows that the job is alive. */
  readonly activity: { readonly at: string; readonly text: string } | null;
  readonly startedAt: string;
  readonly finishedAt: string | null;
  readonly ref: string;
  /** Items that failed while the job went on (e.g. one finding of twenty). */
  readonly failures: readonly JobItemFailure[];
  /** The failure that stopped the whole job. */
  readonly error: ErrorView | null;
  readonly summary: string | null;
}

export interface JobContext {
  step(step: string, total?: number | null): void;
  advance(current: string | null): void;
  fail(key: string, error: unknown): void;
  /** Says what is going on right now, without counting a step. */
  note(text: string): void;
}

export type JobListener = (job: JobView) => void;

export class JobRunner {
  private nextId = 1;
  private running: JobView | null = null;
  private readonly history: JobView[] = [];
  private readonly listeners = new Set<JobListener>();
  private readonly now: () => string;

  constructor(now: () => string = () => new Date().toISOString()) {
    this.now = now;
  }

  onChange(listener: JobListener): () => void {
    this.listeners.add(listener);
    return () => this.listeners.delete(listener);
  }

  list(): JobView[] {
    return [...this.history].reverse();
  }

  current(): JobView | null {
    return this.running;
  }

  /** Starts the job and returns its first view at once; the work continues in the background. */
  start(kind: JobKind, label: string, work: (ctx: JobContext) => Promise<string | { readonly summary: string; readonly paused: boolean }>): JobView {
    if (this.running) throw new AppError('E-APP-409', `${this.running.label} is running`, { job: this.running.id });
    void trace(`job.${kind}`, { job: kind }, async (ctx) => {
      let view: JobView = {
        id: this.nextId++, kind, label, state: 'running', step: 'Starting', done: 0, total: null, current: null, activity: null,
        startedAt: this.now(), finishedAt: null, ref: ctx.ref, failures: [], error: null, summary: null,
      };
      const publish = (next: JobView): void => {
        view = next;
        if (next.state === 'running') this.running = next;
        for (const listener of this.listeners) {
          try {
            listener(next);
          } catch (error) {
            log.error('listener.failed', 'A job listener threw', {}, error);
          }
        }
      };
      this.running = view;
      log.info('job.start', label, { id: view.id, kind });
      publish(view);
      const context: JobContext = {
        step: (step, total = null) => publish({ ...view, step, total, done: 0, current: null }),
        advance: (current) => publish({ ...view, done: view.done + 1, current }),
        note: (text) => publish({ ...view, activity: { at: this.now(), text } }),
        fail: (key, error) => {
          const app = asAppError(error);
          log.error('job.item_failed', app.spec.title, { key, finding: key }, error);
          publish({ ...view, failures: [...view.failures, { key, error: app.view(ctx.ref) }] });
        },
      };
      try {
        const result = await work(context);
        const { summary, paused } = typeof result === 'string' ? { summary: result, paused: false } : result;
        this.finish({ ...view, state: paused ? 'paused' : view.failures.length ? 'failed' : 'done', finishedAt: this.now(), summary, current: null }, publish);
        log.info('job.end', summary, { id: view.id, failures: view.failures.length });
      } catch (error) {
        const app = asAppError(error);
        log.error('job.failed', app.spec.title, { id: view.id }, error);
        this.finish({ ...view, state: 'failed', finishedAt: this.now(), error: app.view(ctx.ref), current: null }, publish);
      }
    });
    // `trace` runs its callback synchronously up to its first await, so `running` is set here.
    return this.current() as JobView;
  }

  private finish(view: JobView, publish: (v: JobView) => void): void {
    this.running = null;
    this.history.push(view);
    if (this.history.length > KEPT_JOBS) this.history.shift();
    publish(view);
  }
}
