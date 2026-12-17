/** The investigation's state, read again whenever its job says that something happened. One
 * reading for the whole window: the rail, the Investigation place and the export dialog. */

import { useCallback, useEffect, useState } from 'react';
import type { ErrorView, InvestigationView, JobView } from '../../shared/api.ts';
import { call } from './api.ts';

export interface InvestigationState {
  readonly view: InvestigationView | null;
  readonly error: ErrorView | null;
  /** Ticks or unticks suggestions; the export follows at once. */
  use(documentId: string, numbers: readonly number[], used: boolean): void;
}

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
  return { view, error, use };
};
