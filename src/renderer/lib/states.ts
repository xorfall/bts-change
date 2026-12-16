/** Words and marks for states, in one table each (one word per state everywhere). */

import type { FindingRow } from '../../shared/api.ts';
import type { MarkKind } from '../components/Mark.tsx';

export const DOCUMENT_STATE: Record<FindingRow['documentState'], { mark: MarkKind; label: string }> = {
  none: { mark: 'none', label: 'Not compared' },
  ready: { mark: 'ok', label: 'Compared' },
  partial: { mark: 'warn', label: 'Partly failed' },
  failed: { mark: 'failed', label: 'Compare failed' },
};

/** What the list shows in the document column, from the most important state down. */
export const documentCell = (row: FindingRow): { mark: MarkKind; label: string } => {
  if (!row.syncedAt) return { mark: 'unknown', label: 'Not synced' };
  if (row.documentState === 'none' && row.commitCount === 0) return { mark: 'none', label: 'No commits' };
  if (row.documentState === 'ready') return { mark: 'ok', label: `${row.documentCount} compared` };
  return DOCUMENT_STATE[row.documentState];
};

export const CHANGE_KIND_WORDS: Record<string, { mark: MarkKind; label: string }> = {
  inserted: { mark: 'ok', label: 'Inserted' },
  deleted: { mark: 'failed', label: 'Deleted' },
  modified: { mark: 'running', label: 'Modified' },
  moved: { mark: 'none', label: 'Moved' },
  format: { mark: 'unknown', label: 'Formatting' },
};
