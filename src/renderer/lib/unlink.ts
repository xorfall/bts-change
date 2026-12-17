/**
 * Taking back a commit the user linked, the same way everywhere it is offered (a review item,
 * Development). The core also takes back what the commit brought into the documents.
 */

import { useState } from 'react';
import type { CommitView, ErrorView } from '../../shared/api.ts';
import { call } from './api.ts';

export const UNLINK_TITLE = 'Remove this link and take its changes out of the documents';

export const useUnlink = (onChanged: () => void): { busy: string | null; error: ErrorView | null; unlink: (findingKey: string, commit: CommitView) => void } => {
  const [busy, setBusy] = useState<string | null>(null);
  const [error, setError] = useState<ErrorView | null>(null);
  const unlink = (findingKey: string, commit: CommitView): void => {
    setBusy(commit.id);
    void call('unlinkCommit', findingKey, `${commit.repo.projectKey}/${commit.repo.slug}`, commit.id).then((answer) => {
      setBusy(null);
      setError(answer.ok ? null : answer.error);
      if (answer.ok) onChanged();
    });
  };
  return { busy, error, unlink };
};
