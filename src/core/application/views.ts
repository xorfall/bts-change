/**
 * Read models: the shapes the UI receives. Built by the store and the use cases; the renderer
 * imports these types (type-only) through src/shared/api.ts.
 */

import type { ErrorView } from '../errors.ts';
import type {
  Activity,
  ChangeItem,
  ChangeStats,
  Commit,
  Finding,
  PullRequest,
  RangeStrategy,
  TitleMatch,
} from '../domain/models.ts';
import type { ArtifactRef } from './ports.ts';

/** "none": never compared; "ready": compared; "failed": the last attempt failed. */
export type DocumentState = 'none' | 'ready' | 'partial' | 'failed';

export interface FindingRow {
  readonly key: string;
  readonly summary: string;
  readonly docType: string | null;
  readonly items: readonly number[];
  readonly titleNote: string | null;
  readonly status: string;
  readonly resolution: string | null;
  readonly components: readonly string[];
  readonly updated: string;
  readonly url: string;
  /** null: listed from a search but never synced in full. */
  readonly syncedAt: string | null;
  readonly commitCount: number;
  readonly pullRequestCount: number;
  readonly documentCount: number;
  readonly documentState: DocumentState;
  /** The last failure of a sync or compare of this finding, until a later success. */
  readonly lastError: ErrorView | null;
}

export interface FindingListQuery {
  readonly text?: string | undefined;
  readonly docTypes?: readonly string[] | undefined;
  readonly statuses?: readonly string[] | undefined;
  readonly synced?: 'all' | 'synced' | 'unsynced' | undefined;
  /** 'without': synced and no commit linked (by the tracker or by hand). */
  readonly commits?: 'all' | 'with' | 'without' | undefined;
  readonly documentState?: DocumentState | 'all' | undefined;
  readonly sort?: 'updated' | 'key' | 'item' | undefined;
}

export interface FindingList {
  readonly rows: readonly FindingRow[];
  readonly total: number;
  /** Facet values present in the whole list, for the filter menus. */
  readonly docTypes: readonly string[];
  readonly statuses: readonly string[];
  readonly lastDiscovery: { readonly at: string; readonly matched: number; readonly rejected: number; readonly ref: string | null } | null;
}

export interface CommitView extends Commit {
  /** Files that are documents under the settings' filter. */
  readonly documentPaths: readonly string[];
  /** Who linked it: the tracker's development panel, or the user in Find commits. */
  readonly linkedBy: 'tracker' | 'manual';
  /** For a link made by the user: why it was offered (the message that named it, the ranking reasons). */
  readonly linkReasons: readonly { readonly points: number; readonly words: string }[];
}

export interface DocumentChangeView {
  readonly id: number;
  readonly repoKey: string;
  readonly repoName: string;
  readonly path: string;
  readonly basePath: string | null;
  readonly baseCommit: string | null;
  readonly headCommit: string | null;
  readonly strategy: RangeStrategy;
  readonly linkedCommits: readonly string[];
  readonly foreignCommits: readonly string[];
  readonly engine: string | null;
  /** E.g. "Word failed (E-DOC-002); built-in engine used". */
  readonly engineNote: string | null;
  readonly status: 'ready' | 'failed';
  readonly error: ErrorView | null;
  readonly stats: ChangeStats | null;
  readonly items: readonly ChangeItem[];
  readonly redline: ArtifactRef | null;
  readonly base: ArtifactRef | null;
  readonly head: ArtifactRef | null;
  readonly createdAt: string;
  readonly ref: string | null;
}

export interface FindingDetail {
  readonly row: FindingRow;
  /** null until the first full sync. */
  readonly finding: (Finding & { readonly title: TitleMatch | null }) | null;
  readonly activities: readonly Activity[];
  readonly commits: readonly CommitView[];
  readonly pullRequests: readonly PullRequest[];
  readonly branches: readonly string[];
  readonly developmentProblems: readonly string[];
  readonly documents: readonly DocumentChangeView[];
  readonly syncRef: string | null;
}
