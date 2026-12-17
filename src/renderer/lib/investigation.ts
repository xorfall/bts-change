/** The investigation's state, read again whenever its job says that something happened. One
 * reading for the whole window: the rail, the Investigation place and the export dialog. */

import { useCallback, useEffect, useState } from 'react';
import type { ErrorView, InvestigationLive, InvestigationView, JobView } from '../../shared/api.ts';
import { call } from './api.ts';

export interface InvestigationState {
  readonly view: InvestigationView | null;
  readonly error: ErrorView | null;
  /** Ticks or unticks suggestions; the export follows at once. */
  use(documentId: string, numbers: readonly number[], used: boolean): void;
  /** Gives a change the items typed in; null takes them back. Answers why it was refused. */
  enter(documentId: string, no: number, text: string | null): Promise<ErrorView | null>;
  discard(): void;
}

/** How often the model's words are read while someone looks; often enough to see it write. */
const LIVE_MS = 400;

/** What the model does now, word by word, while `watching`. */
export const useLive = (watching: boolean): InvestigationLive | null => {
  const [live, setLive] = useState<InvestigationLive | null>(null);
  useEffect(() => {
    if (!watching) {
      setLive(null);
      return undefined;
    }
    let timer: ReturnType<typeof setTimeout> | undefined;
    let on = true;
    const read = async (): Promise<void> => {
      const answer = await call('investigationLive');
      if (!on) return;
      if (answer.ok) setLive(answer.value);
      timer = setTimeout(() => void read(), LIVE_MS);
    };
    void read();
    return () => {
      on = false;
      clearTimeout(timer);
    };
  }, [watching]);
  return live;
};

export const useInvestigation = (jobs: { current: JobView | null; last: JobView | null }, revision: number): InvestigationState => {
  const [view, setView] = useState<InvestigationView | null>(null);
  const [error, setError] = useState<ErrorView | null>(null);
  const running = jobs.current?.kind === 'investigate' ? jobs.current : null;
  useEffect(() => {
    let live = true;
    void call('investigation').then((answer) => {
      if (!live) return;
      if (answer.ok) setView(answer.value);
      else setError(answer.error);
    });
    return () => { live = false; };
    // Every step of the job is a new view of it.
  }, [running, jobs.last?.id, revision]);
  const use = useCallback((documentId: string, numbers: readonly number[], used: boolean): void => {
    void call('useSuggestions', documentId, [...numbers], used).then((answer) => {
      if (answer.ok) setView(answer.value);
      else setError(answer.error);
    });
  }, []);
  const enter = useCallback(async (documentId: string, no: number, text: string | null): Promise<ErrorView | null> => {
    const answer = await call('enterItems', documentId, no, text);
    if (answer.ok) setView(answer.value);
    return answer.ok ? null : answer.error;
  }, []);
  const discard = useCallback((): void => {
    void call('discardInvestigation').then((answer) => {
      if (answer.ok) setView(answer.value);
      else setError(answer.error);
    });
  }, []);
  return { view, error, use, enter, discard };
};
