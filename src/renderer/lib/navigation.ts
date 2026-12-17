/**
 * App-wide navigation: where the user is, and the way back.
 *
 * A Location names the place and what is selected in it. Every place stays mounted while the
 * app runs (only hidden), so its filters, scroll and inner state survive leaving and coming
 * back; the Location carries only what other places may change (a selection opened from
 * elsewhere, the finding's tab).
 *
 * History rules (like a browser):
 *   - going to another place, opening a finding from the full list, or following a link
 *     between places pushes the current location (Back returns to it);
 *   - changing the selection inside a strip, switching a tab or closing a detail replaces it.
 * Back: the top bar button, Alt+Left, the mouse back button, and Windows' "browser back"
 * command (sent by the main process).
 */

import { useCallback, useEffect, useRef, useState } from 'react';

export type Place = 'findings' | 'review' | 'investigation' | 'diagnostics' | 'settings';
export type FindingTab = 'overview' | 'documents' | 'development' | 'activity';

export interface Location {
  readonly place: Place;
  readonly finding: string | null;
  readonly findingTab: FindingTab | null;
  /** "<docType>#<itemNo>" */
  readonly reviewItem: string | null;
  /** The document the user picked on the investigation screen; null: the one being looked into. */
  readonly investigationDocument: string | null;
  readonly diagnosticsQuery: string | null;
}

/** The app opens on the review items: the list of AIs is the primary view. */
export const START: Location = { place: 'review', finding: null, findingTab: null, reviewItem: null, investigationDocument: null, diagnosticsQuery: null };

const PLACE_WORDS: Record<Place, string> = { findings: 'Findings', review: 'Review items', investigation: 'Investigation', diagnostics: 'Diagnostics', settings: 'Settings' };
const HISTORY_LIMIT = 100;

/** Words for the Back button: where it goes. */
export const describe = (location: Location): string => {
  if (location.place === 'findings' && location.finding) return location.finding;
  if (location.place === 'review' && location.reviewItem) return `${location.reviewItem.replace('#', ' item ')}`;
  return PLACE_WORDS[location.place];
};

export interface Navigator {
  readonly location: Location;
  readonly previous: Location | null;
  /** Moves and remembers where it came from. */
  push(next: Partial<Location>): void;
  /** Moves without a history entry. */
  replace(next: Partial<Location>): void;
  back(): void;
  /** Forgets the history and every selection, staying in the place (the data is gone). */
  forget(): void;
}

export const useNavigator = (): Navigator => {
  const [state, setState] = useState<{ location: Location; history: Location[] }>({ location: START, history: [] });
  const push = useCallback((next: Partial<Location>) => {
    setState((s) => {
      const location = { ...s.location, ...next };
      if (JSON.stringify(location) === JSON.stringify(s.location)) return s;
      return { location, history: [...s.history, s.location].slice(-HISTORY_LIMIT) };
    });
  }, []);
  const replace = useCallback((next: Partial<Location>) => setState((s) => ({ ...s, location: { ...s.location, ...next } })), []);
  const back = useCallback(() => setState((s) => {
    const previous = s.history[s.history.length - 1];
    return previous ? { location: previous, history: s.history.slice(0, -1) } : s;
  }), []);
  const forget = useCallback(() => setState((s) => ({ location: { ...START, place: s.location.place }, history: [] })), []);
  const backRef = useRef(back);
  backRef.current = back;

  useEffect(() => {
    const onKey = (e: KeyboardEvent): void => {
      if (e.altKey && e.key === 'ArrowLeft') {
        e.preventDefault();
        backRef.current();
      }
    };
    // The mouse's back button is button 3.
    const onMouse = (e: MouseEvent): void => {
      if (e.button === 3) {
        e.preventDefault();
        backRef.current();
      }
    };
    window.addEventListener('keydown', onKey);
    window.addEventListener('mouseup', onMouse);
    const stopNav = window.bts?.onNavigate?.((command) => { if (command === 'back') backRef.current(); });
    return () => {
      window.removeEventListener('keydown', onKey);
      window.removeEventListener('mouseup', onMouse);
      stopNav?.();
    };
  }, []);

  return { location: state.location, previous: state.history[state.history.length - 1] ?? null, push, replace, back, forget };
};
