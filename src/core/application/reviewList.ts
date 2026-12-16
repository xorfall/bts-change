/**
 * Read model: the current review items and the findings that cover them, computed every time
 * (never stored), plus findings that cite item numbers no import has.
 */

import { coverItems, findingsCitingMissingItems, type CoverState } from '../domain/reviewItems.ts';
import type { FindingFacts, FindingStore, ReviewImportSummary, StoredReviewItem } from './findingStore.ts';

export type CoveringFinding = Pick<FindingFacts, 'key' | 'summary' | 'status' | 'url' | 'syncedAt' | 'commitCount' | 'documentState'>;

export interface ReviewRow extends StoredReviewItem {
  readonly state: CoverState;
  readonly findings: readonly CoveringFinding[];
}

export interface Citation {
  readonly key: string;
  readonly summary: string;
  readonly status: string;
  readonly docType: string;
  readonly missing: readonly number[];
}

export interface ReviewList {
  readonly rows: readonly ReviewRow[];
  readonly citations: readonly Citation[];
  readonly imports: readonly ReviewImportSummary[];
  readonly docTypes: readonly string[];
  readonly statuses: readonly string[];
}

const pick = (f: FindingFacts): CoveringFinding => ({
  key: f.key, summary: f.summary, status: f.status, url: f.url, syncedAt: f.syncedAt, commitCount: f.commitCount, documentState: f.documentState,
});

export const reviewList = (store: FindingStore): ReviewList => {
  const items = store.currentReviewItems();
  const findings = store.findingFacts();
  const covers = coverItems(items, findings);
  const rows = items.map((item, i) => ({ ...item, state: covers[i]?.state ?? 'uncovered', findings: (covers[i]?.findings ?? []).map(pick) }));
  const citations = findingsCitingMissingItems(findings, items).map(({ finding, missing }) => ({
    key: finding.key, summary: finding.summary, status: finding.status, docType: finding.docType ?? '', missing,
  }));
  return {
    rows,
    citations,
    imports: store.reviewImports(),
    docTypes: [...new Set(items.map((i) => i.docType))].sort(),
    statuses: [...new Set(rows.flatMap((r) => r.findings.map((f) => f.status)))].sort(),
  };
};
