/**
 * The persistence port for findings and everything synced for them.
 * Implemented by src/core/infrastructure/store/sqliteStore.ts.
 */

import type { ErrorView } from '../errors.ts';
import type { Activity, ChangeItem, ChangeStats, Commit, Development, Finding, IssueSummary, RangeStrategy, TitleMatch } from '../domain/models.ts';
import type { ArtifactRef } from './ports.ts';
import type { FindingDetail, FindingList, FindingListQuery } from './views.ts';

export interface DiscoveryRecord {
  readonly at: string;
  readonly jql: string;
  readonly scanned: number;
  readonly matched: number;
  readonly rejected: readonly { readonly key: string; readonly summary: string }[];
  readonly ref: string | null;
}

export interface DocumentChangeRecord {
  readonly findingKey: string;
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

export interface FindingStore {
  upsertSummaries(hits: readonly { readonly summary: IssueSummary; readonly title: TitleMatch }[], seenAt: string): void;
  recordDiscovery(record: DiscoveryRecord): void;
  saveFinding(finding: Finding, activities: readonly Activity[], syncedAt: string, ref: string | null): void;
  /** Replaces the finding's links to commits and pull requests; commits are shared rows. */
  saveDevelopment(key: string, development: Development, syncedAt: string): void;
  /** Stores parents and complete file lists learnt from the code host. */
  saveCommitDetails(commit: Commit): void;
  findingCommits(key: string): Commit[];
  /** Keeps every compare; the newest per (finding, repo, path) is the current one. */
  saveDocumentChange(record: DocumentChangeRecord): number;
  /** Remembers the last failure of a finding's operation (null clears it). */
  setLastError(key: string, error: ErrorView | null): void;
  listFindings(query: FindingListQuery): FindingList;
  findingDetail(key: string): FindingDetail | null;
  findingKeys(): string[];
  /** Earlier compares of one document, newest first (without items). */
  documentHistory(findingKey: string, repoKey: string, path: string): { id: number; createdAt: string; engine: string | null; status: string; headCommit: string | null }[];
  documentChange(id: number): DocumentChangeRecord & { id: number } | null;
  close(): void;
}
