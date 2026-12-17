/**
 * Read models of the primary place: the list of review items (AIs) with their state, and one
 * item in focus with what was asked and what changed in its section.
 *
 * Computed every time from the current spreadsheet import, the findings and their compared
 * documents (never stored), so it follows new imports, syncs and compares at once.
 *
 * Documents considered for an item: the compared documents of the findings that cite it whose
 * file name contains the item's document type; when none does, all their documents.
 */

import { aiStateOf, matchChanges, nearestChanges, parseSectionRef, type AiState, type MatchBasis, type SectionRef } from '../domain/aiMatch.ts';
import type { ChangeItem } from '../domain/models.ts';
import { coverItems, findingsCitingMissingItems } from '../domain/reviewItems.ts';
import type { FindingFacts, FindingStore, ReviewImportSummary, StoredReviewItem } from './findingStore.ts';
import type { Citation, CoveringFinding } from './reviewList.ts';
import type { CommitView, DocumentChangeView, FindingDetail } from './views.ts';

export interface AiRow {
  /** "<docType>#<itemNo>" */
  readonly id: string;
  readonly docType: string;
  readonly itemNo: number;
  readonly section: string;
  readonly documentName: string;
  readonly firstComment: string;
  readonly commentCount: number;
  readonly state: AiState;
  readonly basis: MatchBasis;
  readonly matched: number;
  readonly findings: readonly CoveringFinding[];
}

export interface AiList {
  readonly rows: readonly AiRow[];
  readonly citations: readonly Citation[];
  readonly imports: readonly ReviewImportSummary[];
  readonly docTypes: readonly string[];
  readonly statuses: readonly string[];
}

export interface MatchedChange {
  readonly documentId: number;
  readonly path: string;
  readonly item: ChangeItem;
}

export interface AiFocus {
  readonly row: AiRow;
  readonly item: StoredReviewItem;
  readonly ref: SectionRef;
  readonly documents: readonly Omit<DocumentChangeView, 'items'>[];
  readonly matched: readonly MatchedChange[];
  /** When nothing matched: the changes nearest to the item's section. */
  readonly nearest: readonly MatchedChange[];
  /** Changes of the considered documents outside the matched ones. */
  readonly otherCount: number;
  /** The covering findings' commits, each with the finding it is linked to. */
  readonly commits: readonly (CommitView & { readonly findingKey: string })[];
  /** The other items the same findings cite, with their state. */
  readonly siblings: readonly Pick<AiRow, 'id' | 'itemNo' | 'state'>[];
}

const pick = (f: FindingFacts): CoveringFinding => ({
  key: f.key, summary: f.summary, status: f.status, url: f.url, syncedAt: f.syncedAt, commitCount: f.commitCount, documentState: f.documentState,
});

const firstLine = (text: string): string => text.split('\n').find((l) => l.trim())?.trim() ?? '';

interface Context {
  readonly items: readonly StoredReviewItem[];
  readonly covers: ReturnType<typeof coverItems<FindingFacts>>;
  readonly detail: (key: string) => FindingDetail | null;
}

const contextOf = (store: FindingStore): Context => {
  const items = store.currentReviewItems();
  const findings = store.findingFacts();
  const cache = new Map<string, FindingDetail | null>();
  return {
    items,
    covers: coverItems(items.map((i) => ({ docType: i.docType || '\u0000', itemNo: i.itemNo })), findings),
    detail: (key) => {
      if (!cache.has(key)) cache.set(key, store.findingDetail(key));
      return cache.get(key) ?? null;
    },
  };
};

const documentsFor = (ctx: Context, docType: string, findingKeys: readonly string[]): DocumentChangeView[] => {
  const all = findingKeys.flatMap((key) => ctx.detail(key)?.documents ?? []);
  const ofType = all.filter((d) => (d.path.split('/').pop() ?? d.path).toUpperCase().includes(docType.toUpperCase()));
  return ofType.length ? ofType : all;
};

const rowOf = (ctx: Context, item: StoredReviewItem, index: number): { row: AiRow; documents: DocumentChangeView[]; matched: MatchedChange[]; ref: SectionRef } => {
  const findings = ctx.covers[index]?.findings ?? [];
  const documents = item.docType ? documentsFor(ctx, item.docType, findings.map((f) => f.key)) : [];
  const ref = parseSectionRef(item.section);
  const all = documents.flatMap((d) => d.items.map((change) => ({ documentId: d.id, path: d.path, item: change })));
  const match = matchChanges(ref, all.map((m) => ({ ...m, location: m.item.location, caption: m.item.caption ?? null })));
  const matched = match.items.map(({ documentId, path, item: change }) => ({ documentId, path, item: change }));
  const state = aiStateOf({ docType: item.docType, findings, documents, matched: matched.length });
  return {
    ref,
    documents,
    matched,
    row: {
      id: `${item.docType}#${item.itemNo}`,
      docType: item.docType,
      itemNo: item.itemNo,
      section: item.section.split('\n')[0] ?? '',
      documentName: item.documentName.split('\n')[0] ?? '',
      firstComment: firstLine(item.parts[0]?.comment ?? item.comment),
      commentCount: item.parts.length,
      state,
      basis: match.basis,
      matched: matched.length,
      findings: findings.map(pick),
    },
  };
};

export const aiList = (store: FindingStore): AiList => {
  const ctx = contextOf(store);
  const rows = ctx.items.map((item, i) => rowOf(ctx, item, i).row);
  const findings = store.findingFacts();
  const citations = findingsCitingMissingItems(findings, ctx.items.filter((i) => i.docType)).map(({ finding, missing }) => ({
    key: finding.key, summary: finding.summary, status: finding.status, docType: finding.docType ?? '', missing,
  }));
  return {
    rows,
    citations,
    imports: store.reviewImports(),
    docTypes: [...new Set(rows.map((r) => r.docType).filter(Boolean))].sort(),
    statuses: [...new Set(rows.flatMap((r) => r.findings.map((f) => f.status)))].sort(),
  };
};

export const aiFocus = (store: FindingStore, docType: string, itemNo: number): AiFocus | null => {
  const ctx = contextOf(store);
  const index = ctx.items.findIndex((i) => i.docType === docType && i.itemNo === itemNo);
  const item = ctx.items[index];
  if (!item) return null;
  const { row, documents, matched, ref } = rowOf(ctx, item, index);
  const all = documents.flatMap((d) => d.items.map((change) => ({ documentId: d.id, path: d.path, item: change })));
  const matchedSet = new Set(matched.map((m) => `${m.documentId}#${m.item.seq}`));
  const others = all.filter((m) => !matchedSet.has(`${m.documentId}#${m.item.seq}`));
  const nearest = matched.length ? [] : nearestChanges(ref, others.map((m) => ({ ...m, location: m.item.location }))).map(({ documentId, path, item: change }) => ({ documentId, path, item: change }));
  const findingKeys = row.findings.map((f) => f.key);
  const commits = findingKeys.flatMap((key) => (ctx.detail(key)?.commits ?? []).map((c) => ({ ...c, findingKey: key })));
  const siblings = ctx.items
    .map((other, i) => ({ other, i }))
    .filter(({ other, i }) => i !== index && other.docType === docType && (ctx.covers[i]?.findings ?? []).some((f) => findingKeys.includes(f.key)))
    .map(({ other, i }) => {
      const r = rowOf(ctx, other, i).row;
      return { id: r.id, itemNo: r.itemNo, state: r.state };
    });
  return {
    row, item, ref,
    documents: documents.map(({ items: _items, ...rest }) => rest),
    matched, nearest, otherCount: others.length, commits, siblings,
  };
};
