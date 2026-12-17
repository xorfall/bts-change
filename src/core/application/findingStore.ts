/**
 * The persistence port for findings and everything synced for them.
 * Implemented by src/core/infrastructure/store/sqliteStore.ts.
 */

import type { ErrorView } from '../errors.ts';
import type { Activity, ChangeItem, ChangeStats, Commit, Development, Finding, IssueSummary, RangeStrategy, RepoRef, TitleMatch } from '../domain/models.ts';
import type { CandidateReason } from '../domain/commitCandidates.ts';
import type { ColumnMapping, ItemChange, ParsedReviewItem, ParseProblem } from '../domain/reviewItems.ts';
import type { ArtifactRef } from './ports.ts';
import type { FindingDetail, FindingList, FindingListQuery } from './views.ts';

export interface DiscoveryRecord {
  readonly at: string;
  readonly jql: string;
  readonly scanned: number;
  readonly matched: number;
  readonly rejected: readonly SkippedHit[];
  readonly ref: string | null;
}

/** A search hit the title pattern did not accept, with the reason in words. */
export interface SkippedHit {
  readonly key: string;
  readonly summary: string;
  readonly status: string;
  readonly url: string;
  readonly reason: string;
}

export interface ReviewImportRecord {
  readonly at: string;
  readonly fileName: string;
  readonly fileDigest: string;
  readonly sheet: string;
  readonly docType: string;
  readonly headerRow: number;
  readonly mapping: ColumnMapping;
  /** Items with the document type read from their row ('' when not known). */
  readonly items: readonly (ParsedReviewItem & { readonly docType: string })[];
  readonly changes: readonly ItemChange[];
  readonly problems: readonly ParseProblem[];
  readonly ref: string | null;
}

export interface ReviewImportSummary {
  readonly id: number;
  readonly at: string;
  readonly fileName: string;
  readonly fileDigest: string;
  readonly sheet: string;
  readonly docType: string;
  readonly itemCount: number;
  readonly changes: readonly ItemChange[];
  readonly problems: readonly ParseProblem[];
  readonly current: boolean;
  readonly ref: string | null;
}

export interface StoredReviewItem extends ParsedReviewItem {
  readonly importId: number;
  readonly docType: string;
}

/** What matching and candidate search need to know of a finding. */
export interface FindingFacts {
  readonly key: string;
  readonly summary: string;
  readonly docType: string | null;
  readonly items: readonly number[];
  readonly status: string;
  readonly url: string;
  readonly syncedAt: string | null;
  readonly created: string | null;
  readonly updated: string | null;
  readonly people: readonly string[];
  readonly commitCount: number;
  readonly documentState: 'none' | 'ready' | 'partial' | 'failed';
}

export interface ManualLink {
  readonly repoKey: string;
  readonly commitId: string;
  readonly linkedAt: string;
  readonly score: number | null;
  readonly reasons: readonly CandidateReason[];
}

/** The items the user chose for one change (domain/itemAssignment.ts `changeKey`). */
export interface ChangeAssignment {
  readonly findingKey: string;
  readonly repoKey: string;
  readonly path: string;
  readonly changeKey: string;
  /** Numbers among the finding's items; empty: none of them. */
  readonly items: readonly number[];
}

export interface StoreCounts {
  readonly findings: number;
  readonly reviewImports: number;
  readonly reviewItems: number;
  readonly linkedByHand: number;
  readonly documentChanges: number;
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
  /** The search hits the newest discovery skipped. */
  skippedHits(): SkippedHit[];

  saveReviewImport(record: ReviewImportRecord): number;
  /** Items of the newest import (it holds every document type of the project), or of one type. */
  currentReviewItems(docType?: string): StoredReviewItem[];
  reviewImports(): ReviewImportSummary[];
  findingFacts(): FindingFacts[];

  /** Links a commit by hand; the commit row is stored or completed first. */
  linkCommit(key: string, commit: Commit, linkedAt: string, score: number | null, reasons: readonly CandidateReason[]): void;
  /** Removes a link made by hand, with every compare that holds the commit, so the document's
   * compare from before the link is the current one again. A commit the tracker links too keeps
   * its compares. Returns how many compares were removed. */
  unlinkCommit(key: string, repoKey: string, commitId: string): number;
  manualLinks(key: string): ManualLink[];
  /** Every commit linked to any finding (tracker or by hand): commit id -> finding keys. */
  linkedCommitOwners(): Map<string, string[]>;
  /** Repositories seen in any finding's development. */
  knownRepos(): RepoRef[];
  /** Document paths compared for findings of each document type. */
  documentPathsByType(): Map<string, string[]>;
  /** Remembers which of the finding's items a change of its document belongs to; null forgets it. */
  saveChangeAssignment(assignment: Omit<ChangeAssignment, 'items'> & { readonly items: readonly number[] | null }, at: string): void;
  /** The user's choices for one finding. */
  changeAssignments(key: string): ChangeAssignment[];
  /** How much work is stored, said before a reset. */
  counts(): StoreCounts;
  /** Deletes every finding, review import and all that belongs to them. Cannot be undone. */
  clearAll(): void;
  close(): void;
}
