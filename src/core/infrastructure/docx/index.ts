/**
 * Word documents: compare engines (Word through COM, and a built-in OOXML engine), the reader
 * that turns a tracked-changes .docx into change items, and the empty start document for
 * documents the work added. See each module's comment for the OOXML concepts it uses.
 */

export { OpenXmlRedlineEngine, redlineDocx, type OpenXmlEngineOptions, type RedlineCounts, type RedlineOptions, type RedlineResult } from './openxmlEngine.ts';
export {
  WordRedlineEngine,
  parseCurVer,
  parseResultLine,
  spawnRunner,
  WORD_TIMEOUT_MS,
  type ProcessRunner,
  type RunOptions,
  type RunResult,
  type WordEngineOptions,
  type WordResultLine,
} from './wordEngine.ts';
export { DocxTrackedChangeReader, readTrackedChanges, statsOf } from './trackedChanges.ts';
export { DocxChangeActivityWriter, writeChangeActivity, type ChangeActivityCounts } from './changeActivity.ts';
export { DocxTextReader, documentText } from './documentText.ts';
export { makeEmptyBase } from './emptyBase.ts';
export { loadDocx, DocxPackage, MAX_UNCOMPRESSED_BYTES, type LoadLimits } from './ooxml.ts';
