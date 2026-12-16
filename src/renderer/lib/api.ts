/**
 * The window's only way to reach the main process: `call(method, ...args)` returns a Result
 * (never throws for a server-side failure). `useCall` loads data for a screen and reloads it
 * when its inputs change or when `reload()` is called.
 *
 * Example:
 *   const findings = useCall('listFindings', [query], [query]);
 *   if (findings.error) return <ErrorNotice error={findings.error} />;
 */

import { useCallback, useEffect, useRef, useState } from 'react';
import type { Answers, Args, BtsBridge, ErrorView, JobView, Method, Result } from '../../shared/api.ts';

declare global {
  interface Window {
    readonly bts: BtsBridge;
  }
}

const bridgeMissing = (): ErrorView => ({
  code: 'E-APP-500', title: 'Unexpected error', hint: 'The window was opened outside the desktop app.', detail: 'window.bts is not available', context: {}, ref: null,
});

export const call = async <M extends Method>(method: M, ...args: Args<M>): Promise<Result<Answers[M]>> => {
  if (!window.bts) return { ok: false, error: bridgeMissing() };
  try {
    return await window.bts.invoke(method, ...args);
  } catch (error) {
    // Only an IPC transport failure lands here; handler failures come back as Results.
    return { ok: false, error: { ...bridgeMissing(), hint: 'The main process did not answer.', detail: String(error) } };
  }
};

export interface CallState<T> {
  readonly data: T | null;
  readonly error: ErrorView | null;
  readonly loading: boolean;
  reload(): void;
}

export const useCall = <M extends Method>(method: M, args: Args<M>, deps: readonly unknown[]): CallState<Answers[M]> => {
  const [state, setState] = useState<{ data: Answers[M] | null; error: ErrorView | null; loading: boolean }>({ data: null, error: null, loading: true });
  const [tick, setTick] = useState(0);
  const argsRef = useRef(args);
  argsRef.current = args;
  useEffect(() => {
    let live = true;
    setState((s) => ({ ...s, loading: true }));
    void call(method, ...argsRef.current).then((result) => {
      if (!live) return;
      // Keep the last data while reloading so the screen does not flash empty (WKS-04).
      setState((s) => (result.ok ? { data: result.value, error: null, loading: false } : { data: s.data, error: result.error, loading: false }));
    });
    return () => { live = false; };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [method, tick, ...deps]);
  const reload = useCallback(() => setTick((t) => t + 1), []);
  return { ...state, reload };
};

/** The running job and the session's finished jobs, live. */
export const useJobs = (): { current: JobView | null; history: readonly JobView[]; last: JobView | null } => {
  const [current, setCurrent] = useState<JobView | null>(null);
  const [history, setHistory] = useState<readonly JobView[]>([]);
  useEffect(() => {
    void call('jobs').then((r) => {
      if (r.ok) {
        setCurrent(r.value.current);
        setHistory(r.value.history);
      }
    });
    if (!window.bts) return undefined;
    return window.bts.onJob((job) => {
      if (job.state === 'running') setCurrent(job);
      else {
        setCurrent(null);
        setHistory((h) => [job, ...h.filter((j) => j.id !== job.id)].slice(0, 50));
      }
    });
  }, []);
  return { current, history, last: history[0] ?? null };
};

/** Sends window-side problems to the main log (component "ui"). */
export const logToMain = (level: 'debug' | 'info' | 'warn' | 'error', event: string, msg: string, fields: Record<string, unknown> = {}): void => {
  void call('logFromWindow', level, event.slice(0, 100), msg.slice(0, 4000), fields);
};
