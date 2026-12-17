/**
 * Saving an investigation out of an older running app.
 *
 * The app's first versions kept it in memory, so closing them to update lost it. Their window
 * loads again from disk when the theme is changed; after `npm run build` that is this newer
 * window, speaking to the older app. It copies what that app shows into this window's own
 * storage, which the next start finds and hands to the core (application/investigationRescue.ts).
 * Can be removed together with that file.
 */

import { useEffect, useState } from 'react';
import type { InvestigationView } from '../../shared/api.ts';
import { call, logToMain } from './api.ts';

const KEY = 'bts.rescuedInvestigation';
const AGAIN_MS = 3000;

export type Rescue =
  | { readonly kind: 'checking' | 'none' }
  /** An older app runs. `suggestions`: copied and read back; null: it had none or the copy failed. */
  | { readonly kind: 'older'; readonly suggestions: number | null; readonly running: boolean; readonly problem: string | null };

const isOlder = (view: InvestigationView): boolean => !('format' in view);
const countOf = (view: Pick<InvestigationView, 'documents'>): number => view.documents.reduce((n, d) => n + d.suggestions.length, 0);

const copyOut = (view: InvestigationView): Rescue => {
  const running = view.state === 'running' || Boolean((view as unknown as { jobId?: number | null }).jobId);
  const count = countOf(view);
  if (!count) return { kind: 'older', suggestions: null, running, problem: null };
  try {
    localStorage.setItem(KEY, JSON.stringify(view));
    const back = countOf(JSON.parse(localStorage.getItem(KEY) ?? '') as InvestigationView);
    return { kind: 'older', suggestions: back, running, problem: back === count ? null : `${back} of ${count} suggestions were copied` };
  } catch (error) {
    return { kind: 'older', suggestions: null, running, problem: error instanceof Error ? error.message : String(error) };
  }
};

/** `onRestored` is told when a copy was taken into this app. */
export const useRescue = (onRestored: () => void): Rescue => {
  const [state, setState] = useState<Rescue>({ kind: 'checking' });
  useEffect(() => {
    let timer: ReturnType<typeof setTimeout> | undefined;
    let live = true;
    const look = async (): Promise<void> => {
      const answer = await call('investigation');
      if (!live) return;
      if (!answer.ok || !isOlder(answer.value)) {
        const saved = localStorage.getItem(KEY);
        if (answer.ok && saved) {
          const restored = await call('restoreInvestigation', saved);
          if (restored.ok) {
            localStorage.removeItem(KEY);
            onRestored();
          } else logToMain('error', 'window.rescue_failed', 'The copied investigation was not taken over; the copy is kept', { code: restored.error.code, detail: restored.error.detail });
        }
        if (live) setState({ kind: 'none' });
        return;
      }
      const next = copyOut(answer.value);
      setState(next);
      logToMain('info', 'window.rescue_copied', 'Copied the investigation of the older app', { ...next });
      if (next.kind === 'older' && next.running) timer = setTimeout(() => void look(), AGAIN_MS);
    };
    void look();
    return () => {
      live = false;
      clearTimeout(timer);
    };
  }, [onRestored]);
  return state;
};
