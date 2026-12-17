/** Words and marks for states, in one table each (one word per state everywhere). */

import type { FindingRow, InvestigatedDocument, InvestigationLive, InvestigationView } from '../../shared/api.ts';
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

/** Every review item state: its mark, its words in the list and in filters. */
export const AI_STATE_WORDS: Record<'here' | 'chosen' | 'elsewhere' | 'nocommit' | 'notcompared' | 'failed' | 'nofinding' | 'notype', { mark: MarkKind; label: string; short: string }> = {
  here: { mark: 'ok', label: 'Changed in its section', short: 'Changed' },
  chosen: { mark: 'ok', label: 'Change chosen by you', short: 'Chosen' },
  elsewhere: { mark: 'warn', label: 'Changed elsewhere only', short: 'Elsewhere' },
  nocommit: { mark: 'warn', label: 'Finding has no commit', short: 'No commit' },
  notcompared: { mark: 'unknown', label: 'Not compared yet', short: 'Not compared' },
  failed: { mark: 'failed', label: 'Compare failed', short: 'Failed' },
  nofinding: { mark: 'failed', label: 'No finding in the tracker', short: 'No finding' },
  notype: { mark: 'unknown', label: 'Document type not read', short: 'Type not read' },
};

/** Why a finding's items have no document to export. */
export const EXPORT_WAITING_WORDS: Record<'notsynced' | 'nocommit' | 'notcompared' | 'failed', { mark: MarkKind; label: string }> = {
  notsynced: { mark: 'unknown', label: 'Not synced' },
  nocommit: { mark: 'none', label: 'No commits' },
  notcompared: { mark: 'none', label: 'No compared document' },
  failed: { mark: 'failed', label: 'Compare failed' },
};

/** Why a change was given to its review items, when its finding cites several. */
export const ASSIGNMENT_WORDS: Record<'only' | 'chosen' | 'section' | 'message' | 'shared', string> = {
  only: '',
  chosen: 'chosen by you',
  section: 'by its section',
  message: 'by the commit message',
  shared: 'not told apart: press the one it belongs to',
};

/** A document in the investigation. */
export const INVESTIGATED_WORDS: Record<InvestigatedDocument['state'], { mark: MarkKind; label: string }> = {
  waiting: { mark: 'none', label: 'Waiting' },
  preparing: { mark: 'running', label: 'Comparing commits' },
  asking: { mark: 'running', label: 'Asking' },
  done: { mark: 'ok', label: 'Done' },
  paused: { mark: 'warn', label: 'Paused' },
  stopped: { mark: 'warn', label: 'Stopped' },
  failed: { mark: 'failed', label: 'Failed' },
};

/** The whole investigation. */
export const RUN_WORDS: Record<InvestigationView['state'], { mark: MarkKind; label: string }> = {
  idle: { mark: 'none', label: 'Not started' },
  running: { mark: 'running', label: 'Running' },
  paused: { mark: 'warn', label: 'Paused' },
  stopped: { mark: 'warn', label: 'Stopped by you' },
  done: { mark: 'ok', label: 'Finished' },
};

/** What the model does at this moment. */
export const LIVE_WORDS: Record<InvestigationLive['kind'], { mark: MarkKind; label: string }> = {
  starting: { mark: 'running', label: 'Starting opencode' },
  asked: { mark: 'running', label: "Waiting for the model's first word" },
  reading: { mark: 'running', label: 'The model begins to answer' },
  thinking: { mark: 'running', label: 'Thinking' },
  writing: { mark: 'running', label: 'Writing its answers' },
  refused: { mark: 'warn', label: 'The provider refused' },
};

/** How sure the investigation's agent was. */
export const CONFIDENCE_WORDS: Record<'high' | 'medium' | 'low', string> = { high: 'sure', medium: 'likely', low: 'unsure' };

/** Why the rules gave a change its items, when an agent says otherwise. */
export const RULE_BASIS_WORDS: Record<string, string> = { section: 'by its section', message: 'by the commit message' };

/** How the change of a review item was found. */
export const BASIS_WORDS: Record<'caption' | 'section' | 'title' | 'none', string> = {
  caption: 'matched by table or figure caption',
  section: 'matched by section number',
  title: 'matched by heading title',
  none: 'not matched',
};
