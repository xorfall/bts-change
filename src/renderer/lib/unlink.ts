/**
 * Choosing commits the user linked and taking them back together, the same way on a review item
 * and in Development (with components/CommitTable.tsx). The core also takes back what they
 * brought into the documents.
 */

import { useState } from 'react';
import type { CommitView, ErrorView } from '../../shared/api.ts';
import { call } from './api.ts';

const repoOf = (c: CommitView): string => `${c.repo.projectKey}/${c.repo.slug}`;
export const commitKey = (c: CommitView): string => `${repoOf(c)}#${c.id}`;

export interface Unlinking {
  /** The commits the user may take back: the ones they linked. */
  readonly own: number;
  readonly chosen: readonly CommitView[];
  readonly busy: boolean;
  readonly error: ErrorView | null;
  isChosen(commit: CommitView): boolean;
  toggle(commit: CommitView): void;
  unlink(): void;
}

export const useUnlink = (findingKey: string, commits: readonly CommitView[], onChanged: () => void): Unlinking => {
  const [keys, setKeys] = useState<ReadonlySet<string>>(new Set());
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<ErrorView | null>(null);
  const own = commits.filter((c) => c.linkedBy === 'manual');
  const chosen = own.filter((c) => keys.has(commitKey(c)));
  return {
    own: own.length,
    chosen,
    busy,
    error,
    isChosen: (commit) => keys.has(commitKey(commit)),
    toggle: (commit) => setKeys((prior) => {
      const next = new Set(prior);
      if (!next.delete(commitKey(commit))) next.add(commitKey(commit));
      return next;
    }),
    unlink: () => {
      setBusy(true);
      void call('unlinkCommits', findingKey, chosen.map((c) => ({ repo: repoOf(c), id: c.id })), true).then((answer) => {
        setBusy(false);
        setError(answer.ok ? null : answer.error);
        if (!answer.ok) return;
        setKeys(new Set());
        onChanged();
      });
    },
  };
};
