/**
 * "Reset…": deletes every finding, review item, imported spreadsheet and stored document
 * version. Says exactly what goes and what stays; the button waits until the counts are known
 * (OVR-03, CHR-11).
 */

import { useState } from 'react';
import type { ErrorView } from '../../shared/api.ts';
import { ErrorNotice } from '../components/ErrorNotice.tsx';
import { Mark } from '../components/Mark.tsx';
import { Modal } from '../components/Modal.tsx';
import { Button, Facts } from '../components/ui.tsx';
import { call, useCall } from '../lib/api.ts';
import { plural } from '../lib/format.ts';

export const ResetDialog = ({ running, onClose, onDone }: { running: boolean; onClose: () => void; onDone: () => void }) => {
  const counts = useCall('storeCounts', [], []);
  const [error, setError] = useState<ErrorView | null>(null);
  const [busy, setBusy] = useState(false);
  const [filesLeft, setFilesLeft] = useState(0);
  const c = counts.data;
  const run = async (): Promise<void> => {
    setBusy(true);
    const answer = await call('reset');
    setBusy(false);
    if (!answer.ok) setError(answer.error);
    else if (answer.value.filesLeft) setFilesLeft(answer.value.filesLeft);
    else onDone();
  };
  if (filesLeft) {
    return (
      <Modal title="Everything was deleted" onClose={onDone} footer={<><span /><Button kind="primary" onClick={onDone}>Close</Button></>}>
        <Mark kind="warn" label={`${plural(filesLeft, 'stored document')} open in another program (Word?) could not be deleted. Close it; the file goes at the next start.`} />
      </Modal>
    );
  }
  return (
    <Modal title="Delete all findings and review items?" subtitle="This cannot be undone. Findings can be listed and synced again; spreadsheets must be imported again and commits linked by hand are lost." onClose={onClose}
      footer={(
        <>
          <span className="ui-muted">{running ? 'A job is running; wait for it to finish' : 'Nothing is deleted in the tracker or the code host'}</span>
          <span className="toolbar-group">
            <Button onClick={onClose}>Cancel</Button>
            <Button kind="danger" disabled={!c || busy || running} onClick={() => void run()}>{busy ? 'Deleting…' : 'Delete all'}</Button>
          </span>
        </>
      )}>
      {error ?? counts.error ? <ErrorNotice error={(error ?? counts.error) as ErrorView} /> : null}
      <Facts rows={[
        ['Findings', c ? c.findings : '…'],
        ['Spreadsheets', c ? c.reviewImports : '…'],
        ['Review items', c ? `${c.reviewItems} in all imports` : '…'],
        ['Compared documents', c ? c.documentChanges : '…'],
        ['Commits linked by you', c ? c.linkedByHand : '…'],
        ['Kept', 'Settings, access tokens, logs'],
      ]} />
    </Modal>
  );
};
