/**
 * Domain models. Pure data: no I/O, no Node or Electron imports (a test enforces this).
 * Times are ISO 8601 strings in UTC ("2026-12-16T10:00:00.000Z"); adapters normalise
 * whatever the servers send.
 *
 * Vocabulary (used in code, UI and docs alike):
 *   Finding         a tracked work item whose title follows the configured pattern
 *   TitleMatch      what the title pattern read from a finding's summary (document type, items)
 *   Activity        one comment, one field change or one work log on a finding
 *   RepoRef         a repository on the code host (project key + slug)
 *   Commit / PullRequest   development linked to a finding
 *   DocumentRange   which two versions of one document file are compared
 *   ChangeItem      one structured change inside a compared document
 *   DocumentChange  the result of comparing one document range
 */

// ------------------------------------------------------------------ issue tracker

export interface TitleMatch {
  readonly docType: string;
  readonly items: readonly number[];
  /** Set when the title only partly matched. Such a finding is still listed and the note is
   * shown: unknown never looks fine. */
  readonly note: string | null;
}

/** One search hit: enough to list it before its full sync. */
export interface IssueSummary {
  readonly key: string;
  readonly id: string;
  readonly summary: string;
  readonly status: string;
  readonly updated: string;
  readonly url: string;
}

/** A table found in a description (wiki markup `||head||` / `|cell|`). */
export interface WikiTable {
  readonly header: readonly string[];
  readonly rows: readonly (readonly string[])[];
}

export interface Finding {
  readonly key: string;
  readonly id: string;
  readonly summary: string;
  readonly status: string;
  readonly resolution: string | null;
  readonly priority: string | null;
  readonly issueType: string | null;
  readonly components: readonly string[];
  readonly labels: readonly string[];
  readonly fixVersions: readonly string[];
  readonly affectsVersions: readonly string[];
  readonly reporter: string | null;
  readonly assignee: string | null;
  readonly created: string;
  readonly updated: string;
  readonly url: string;
  readonly descriptionRaw: string;
  readonly descriptionHtml: string;
  /** Every other field the tracker reported, keyed by display name (custom fields included),
   * flattened to plain JSON values. Nothing is lost; the UI shows them under "All fields". */
  readonly otherFields: Readonly<Record<string, unknown>>;
  /** Filled by the application from the title pattern; adapters leave it null. */
  readonly title: TitleMatch | null;
  /** Filled by the application from `descriptionRaw`; adapters leave it empty. */
  readonly descriptionTables: readonly WikiTable[];
}

export const ACTIVITY_KINDS = ['comment', 'change', 'worklog'] as const;
export type ActivityKind = (typeof ACTIVITY_KINDS)[number];

export interface FieldChange {
  readonly field: string;
  readonly before: string | null;
  readonly after: string | null;
}

export interface Activity {
  readonly kind: ActivityKind;
  readonly sourceId: string;
  readonly author: string | null;
  readonly created: string;
  /** Comment text or work log comment (wiki markup as written). */
  readonly body: string | null;
  /** For kind "change": every field changed in that history entry. */
  readonly changes: readonly FieldChange[];
  /** For kind "worklog". */
  readonly timeSpentSeconds: number | null;
}

// ------------------------------------------------------------------ code host

export interface RepoRef {
  readonly projectKey: string;
  readonly slug: string;
  readonly name: string;
  readonly url: string;
}

export const repoKey = (repo: Pick<RepoRef, 'projectKey' | 'slug'>): string => `${repo.projectKey}/${repo.slug}`;

export const FILE_CHANGE_TYPES = ['ADD', 'MODIFY', 'DELETE', 'MOVE', 'COPY', 'UNKNOWN'] as const;
export type FileChangeType = (typeof FILE_CHANGE_TYPES)[number];

export interface FileChange {
  readonly path: string;
  readonly changeType: FileChangeType;
  /** For MOVE / COPY: where it came from. */
  readonly srcPath: string | null;
}

export interface Commit {
  readonly repo: RepoRef;
  readonly id: string;
  readonly displayId: string;
  readonly message: string;
  readonly author: string | null;
  readonly timestamp: string;
  /** May be empty when the source did not list them completely: ask the code host. */
  readonly files: readonly FileChange[];
  /** True when `files` is known to be the complete list. */
  readonly filesComplete: boolean;
  readonly parents: readonly string[];
  readonly merge: boolean;
  readonly url: string;
}

export interface Reviewer {
  readonly name: string;
  readonly approved: boolean;
}

export interface PullRequest {
  readonly repo: RepoRef;
  readonly number: number;
  readonly title: string;
  /** OPEN, MERGED, DECLINED as the server says. */
  readonly status: string;
  readonly sourceBranch: string;
  readonly destinationBranch: string;
  readonly author: string | null;
  readonly reviewers: readonly Reviewer[];
  readonly updated: string;
  readonly url: string;
}

/** What the tracker's development panel links to one issue. */
export interface Development {
  readonly commits: readonly Commit[];
  readonly pullRequests: readonly PullRequest[];
  readonly branches: readonly string[];
  /** Messages the development endpoint itself reported (e.g. an unreachable instance).
   * Shown beside the data so a partial answer never looks complete. */
  readonly problems: readonly string[];
}

// ------------------------------------------------------------------ documents

export const RANGE_STRATEGIES = ['commits', 'pull_request', 'manual'] as const;
export type RangeStrategy = (typeof RANGE_STRATEGIES)[number];

export interface DocumentRange {
  readonly repo: RepoRef;
  readonly path: string;
  /** null: the document did not exist before the work (it was added). */
  readonly baseCommit: string | null;
  /** null: the work deleted the document. */
  readonly headCommit: string | null;
  readonly strategy: RangeStrategy;
  /** The finding's own commits that touched this path. */
  readonly linkedCommits: readonly string[];
  /** Commits between base and head that touched the path but are NOT linked to the finding.
   * Their changes are inside the comparison too; the UI must say so. */
  readonly foreignCommits: readonly string[];
  /** Differs from `path` when the file was moved. */
  readonly basePath: string | null;
}

export const CHANGE_KINDS = ['inserted', 'deleted', 'modified', 'moved', 'format'] as const;
export type ChangeKind = (typeof CHANGE_KINDS)[number];

export const CHANGE_CONTAINERS = ['body', 'table', 'header', 'footer', 'footnote', 'endnote', 'comment'] as const;
export type ChangeContainer = (typeof CHANGE_CONTAINERS)[number];

export type SegmentOp = 'equal' | 'insert' | 'delete';

export interface Segment {
  readonly op: SegmentOp;
  readonly text: string;
}

/** What `ChangeItem.note` says when a paragraph gained or lost a drawing, picture or object. */
export const OBJECT_INSERTED = 'Object inserted';
export const OBJECT_DELETED = 'Object deleted';

/**
 * One changed paragraph (or table-cell paragraph, header, footnote...).
 * `location` is the heading path above it ("3 Scope > 3.1 Rules"); `cell` is "T2 R3 C1" for
 * tables; `before`/`after` are the full paragraph texts; `segments` is the word-level edit
 * script turning one into the other.
 */
export interface ChangeItem {
  readonly seq: number;
  readonly kind: ChangeKind;
  readonly location: string;
  readonly container: ChangeContainer;
  readonly cell: string | null;
  readonly before: string;
  readonly after: string;
  readonly segments: readonly Segment[];
  readonly authors: readonly string[];
  readonly note: string | null;
  /** "Table 8.3" / "Figure 5.1": the caption of the table or figure the change is in or next to. */
  readonly caption?: string | null;
  /** The unchanged paragraph just before / after the change in the same section (context). */
  readonly contextBefore?: string | null;
  readonly contextAfter?: string | null;
  /** For text in a text box of a drawing: `seq` of the change of the paragraph that holds the
   * drawing. Absent when that paragraph itself did not change. */
  readonly holder?: number;
}

export interface ChangeStats {
  readonly inserted: number;
  readonly deleted: number;
  readonly modified: number;
  readonly moved: number;
  readonly format: number;
  readonly wordsInserted: number;
  readonly wordsDeleted: number;
}
