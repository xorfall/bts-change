/**
 * Ports: the interfaces use cases depend on. Infrastructure implements them; tests fake them.
 *
 * Every adapter throws `AppError` (src/core/errors.ts) with a catalogued code for any failure
 * the user may see; it never lets a raw network, file system or SQLite error escape.
 */

import type {
  Activity,
  ChangeItem,
  Commit,
  Development,
  FileChange,
  Finding,
  IssueSummary,
  RepoRef,
} from '../domain/models.ts';

/** The issue tracker (a Jira Data Center compatible REST API). */
export interface IssueTracker {
  /** All hits, every page. Throws E-TRK-400 for a query the server rejects. */
  search(jql: string): AsyncIterable<IssueSummary>;
  /** Full issue with rendered description and every field by display name.
   * `title` and `descriptionTables` are left empty: the application fills them. */
  finding(key: string): Promise<Finding>;
  /** Every comment, every changelog entry and every work log, oldest first. */
  activities(key: string): Promise<Activity[]>;
  /** Commits and pull requests the development panel links. A partial answer lists what the
   * endpoint reported in `Development.problems`. */
  development(issueId: string): Promise<Development>;
  /** Who am I / server info; throws on failure. Used by the connection test. */
  check(): Promise<Record<string, unknown>>;
}

/** The code host (a Bitbucket Server / Data Center compatible REST API). */
export interface CodeHost {
  /** One commit with its parents (`files` empty, `filesComplete` false: use `changes`). */
  commit(repo: RepoRef, commitId: string): Promise<Commit>;
  /** Every file one commit changed against its first parent. */
  changes(repo: RepoRef, commitId: string): Promise<FileChange[]>;
  /** The file's bytes at that commit; null when it does not exist there. */
  fileAt(repo: RepoRef, path: string, commitId: string): Promise<Uint8Array | null>;
  /** Ids of commits reachable from `until` and not from `sinceExclusive` that changed `path`,
   * newest first. */
  commitsTouching(repo: RepoRef, path: string, sinceExclusive: string | null, until: string): Promise<string[]>;
  /** Recent commits of a repository (optionally only those that changed `path`), newest first,
   * at most `limit`, none older than `notBefore`, from `until` (a branch or commit; default the
   * repository's default branch). Full commit data except the file list. */
  listCommits(repo: RepoRef, options: { path?: string | null; limit: number; notBefore?: string | null; until?: string | null }): Promise<Commit[]>;
  /** Commits of one pull request, newest first. */
  pullRequestCommits(repo: RepoRef, prNumber: number): Promise<Commit[]>;
  /** What one pull request says about itself, as written (Markdown). */
  pullRequestText(repo: RepoRef, prNumber: number): Promise<{ readonly title: string; readonly description: string }>;
  /** Server info / who am I; throws on failure. */
  check(): Promise<Record<string, unknown>>;
}

export interface EngineAvailability {
  readonly available: boolean;
  /** Words for the UI: "Word 16.0 found", "Not on Windows"... */
  readonly reason: string;
  readonly version: string | null;
}

/**
 * Writes a .docx whose body shows `head` against `base` as tracked changes
 * (w:ins / w:del / w:moveFrom / w:moveTo / formatting changes).
 */
export interface RedlineEngine {
  /** Stable id stored with every result: "word", "openxml". */
  readonly name: string;
  availability(): Promise<EngineAvailability>;
  /** Throws AppError E-DOC-001..005. Paths are absolute. */
  compare(basePath: string, headPath: string, outPath: string, author: string): Promise<void>;
}

export interface TrackedChangeReader {
  /** Every tracked change in the document as structured items, in document order. */
  read(redlinePath: string): Promise<ChangeItem[]>;
}

/** The text of a tracked-changes .docx with every change accepted. */
export interface DocumentTextReader {
  /** Markdown: headings with their numbers, paragraphs, table rows as "| a | b |". */
  read(redlinePath: string): Promise<string>;
}

/** A sign of life of the agent, in words for the user. */
export interface InvestigatorEvent {
  /** model: a request to the model began; tool: it read or searched; thought: an excerpt of its
   * reasoning; refused: the model's provider refused a request (the agent tries again itself). */
  readonly kind: 'model' | 'tool' | 'thought' | 'refused';
  readonly text: string;
  /** The whole of what `text` says in short; null: there is no more. */
  readonly detail: string | null;
}

/**
 * What the agent does at this very moment:
 *   starting  the agent itself starts            asked     the model has not begun to answer
 *   reading   the model began, no word yet       thinking  its thoughts, as far as written
 *   writing   its answer, as far as written      refused   the provider refused; tried again at `until`
 */
export interface LiveState {
  readonly kind: 'starting' | 'asked' | 'reading' | 'thinking' | 'writing' | 'refused';
  readonly text: string;
  readonly until: string | null;
  readonly attempt: number;
}

export interface InvestigatorUsage {
  readonly modelCalls: number;
  /** null: not reported. */
  readonly tokens: number | null;
}

export interface InvestigatorReply {
  /** Everything the agent wrote, in order. */
  readonly text: string;
  /** The agent's conversation, to go on with it or to have it forgotten. */
  readonly session: string | null;
  readonly usage: InvestigatorUsage;
}

/** A local coding agent that reads a prepared folder and answers (infrastructure/agent/). */
export interface Investigator {
  availability(): Promise<EngineAvailability>;
  /** `instructions`: the agent's standing orders. The agent may only read inside `folder`.
   * Throws E-AGT-001..004; E-AGT-005 when `signal` stopped it; E-AGT-006 when the model's
   * provider refuses for its quota. */
  ask(request: { readonly folder: string; readonly instructions: string; readonly prompt: string; readonly session: string | null; readonly signal: AbortSignal;
    readonly onEvent: (event: InvestigatorEvent) => void; readonly onLive: (state: LiveState) => void;
    /** Everything answered so far, at every new word: an answer counts as soon as it is written. */
    readonly onText: (text: string) => void }): Promise<InvestigatorReply>;
  /** Deletes the agent's own record of a conversation. Never throws: a failure is logged. */
  forget(folder: string, session: string): Promise<void>;
  /** Ends the agent's own program. */
  close(): void;
}

/** Keeps the latest investigation over a restart. Never throws: a failure is logged. */
export interface InvestigationFile {
  /** What was written last, or null. */
  read(): unknown;
  write(data: unknown): void;
  clear(): void;
}

export interface ChangeActivityResult {
  /** Comments written: one per run of neighbouring changes with the same label. */
  readonly comments: number;
  /** Changes that stay marked, and changes accepted into the text. */
  readonly marked: number;
  readonly accepted: number;
}

/** Between the items of one label: "AI-63, AI-68". */
export const LABEL_SEPARATOR = ', ';

/** Turns a tracked-changes .docx into a labelled one. */
export interface ChangeActivityWriter {
  /** `labels`: for each change item's `seq` (as `TrackedChangeReader` numbers them) the words of
   * its comment and the author of its marks, or null to accept the change into the text. No
   * other name or date is written. Throws E-DOC-001 or E-DOC-006. */
  write(redlinePath: string, outPath: string, labels: ReadonlyMap<number, string | null>): Promise<ChangeActivityResult>;
}

/** Writes files into a folder the user chose. */
export interface ExportFolder {
  /** Copies a file into the folder under `name`, or "name (2)"... when it exists: nothing is
   * overwritten. Returns the name used. Throws E-STO-003. */
  save(folder: string, name: string, sourcePath: string): Promise<string>;
}

export interface ArtifactRef {
  /** SHA-256 of the bytes, hex. */
  readonly digest: string;
  readonly size: number;
  /** ".docx" */
  readonly suffix: string;
}

/** Content-addressed file store for document versions and redlines. */
export interface ArtifactStore {
  put(data: Uint8Array, suffix: string): Promise<ArtifactRef>;
  putFile(sourcePath: string, suffix: string): Promise<ArtifactRef>;
  pathOf(ref: ArtifactRef): string;
  /** A fresh empty folder for one operation's temporary files; removed by `release`. */
  scratch(): Promise<string>;
  release(scratchPath: string): Promise<void>;
  /** Writes one file into a scratch folder; returns its absolute path. */
  writeScratch(scratchPath: string, name: string, data: Uint8Array): Promise<string>;
  /** Deletes every stored file; returns how many could not be (open in another program). */
  clear(): Promise<number>;
  /** Absolute path of a file (not yet written) inside a scratch folder. */
  scratchPath(scratchPath: string, name: string): string;
}

export interface WorkbookSheet {
  readonly name: string;
  readonly hidden: boolean;
  /** rows[r][c]: displayed text, '' when empty; row 0 is spreadsheet row 1. */
  readonly rows: readonly (readonly string[])[];
}

/** Reads .xlsx workbooks. Throws E-IMP-001 (not a workbook) or E-IMP-003 (unreadable). */
export interface WorkbookReader {
  read(bytes: Uint8Array): Promise<readonly WorkbookSheet[]>;
}

export interface Clock {
  nowIso(): string;
}
