/**
 * Read models of the primary place: the list of review items (AIs) with their state, and one
 * item in focus with what was asked and what changed for it.
 *
 * Computed every time from the current spreadsheet import, the findings, their compared
 * documents and the user's choices (never stored), so it follows new imports, syncs and
 * compares at once.
 *
 * An item may be answered by several findings, and a finding may answer several items. Every
 * change of every covering finding's documents is given to items by domain/itemAssignment.ts:
 *   matched   this item's: in its section, or chosen by the user
 *   open      of a finding opened for several items and not clearly this one's, or of a finding
 *             that changed another document than the item's: shown apart, for the user to judge
 *   others    the rest of the findings' changes: only counted
 */

import { aiStateOf, nearestChanges, parseSectionRef, type AiState, type MatchBasis, type SectionRef } from '../domain/aiMatch.ts';
import { assignItems, changeKey, itemId, uniqueItems, type Assignment, type ItemRef } from '../domain/itemAssignment.ts';
import { itemsIn } from '../domain/messageLinks.ts';
import type { ChangeItem } from '../domain/models.ts';
import { coverItems, findingsCitingMissingItems } from '../domain/reviewItems.ts';
import { AppError } from '../errors.ts';
import type { FindingFacts, FindingStore, ReviewImportSummary, StoredReviewItem } from './findingStore.ts';
import { ItemIndex } from './itemIndex.ts';
import type { Citation, CoveringFinding } from './reviewList.ts';
import type { CommitView, DocumentChangeView, FindingDetail } from './views.ts';

/** A finding that cites the item, with every item it cites. */
export interface AiFinding extends CoveringFinding {
  readonly docType: string | null;
  readonly items: readonly ItemRef[];
}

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
  readonly findings: readonly AiFinding[];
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
  /** The covering findings whose comparison holds the change. */
  readonly findings: readonly string[];
  /** The items those findings cite, and which of them the change was given to. */
  readonly candidates: readonly ItemRef[];
  readonly assignment: Assignment;
  /** The document is not the one the item was written for. */
  readonly otherDocument: boolean;
}

export interface AiFocus {
  readonly row: AiRow;
  readonly item: StoredReviewItem;
  readonly ref: SectionRef;
  readonly documents: readonly Omit<DocumentChangeView, 'items'>[];
  readonly matched: readonly MatchedChange[];
  readonly open: readonly MatchedChange[];
  /** When nothing matched: the changes nearest to the item's section. */
  readonly nearest: readonly MatchedChange[];
  /** Changes of the findings' documents that are neither matched nor open. */
  readonly otherCount: number;
  /** The covering findings' commits, each with the finding it is linked to. */
  readonly commits: readonly (CommitView & { readonly findingKey: string })[];
  /** The other items the same findings cite, with their state. */
  readonly siblings: readonly Pick<AiRow, 'id' | 'itemNo' | 'state'>[];
}

const firstLine = (text: string): string => text.split('\n').find((l) => l.trim())?.trim() ?? '';

interface GivenChange {
  readonly change: ChangeItem;
  readonly assignment: Assignment;
}

class Context {
  readonly index: ItemIndex;
  readonly covers: ReturnType<typeof coverItems<FindingFacts>>;
  private readonly store: FindingStore;
  private readonly itemPrefix: string;
  private readonly details = new Map<string, FindingDetail | null>();
  private readonly given = new Map<number, readonly GivenChange[]>();
  private readonly sections = new Map<string, ReturnType<ItemIndex['inSection']>>();

  constructor(store: FindingStore, itemPrefix: string) {
    this.store = store;
    this.itemPrefix = itemPrefix;
    this.index = new ItemIndex(store);
    this.covers = coverItems(this.index.items.map((i) => ({ docType: i.docType || '\u0000', itemNo: i.itemNo })), this.index.findings);
  }

  detail(key: string): FindingDetail | null {
    if (!this.details.has(key)) this.details.set(key, this.store.findingDetail(key));
    return this.details.get(key) ?? null;
  }

  documents(key: string): readonly DocumentChangeView[] {
    return this.detail(key)?.documents ?? [];
  }

  isOwn(ref: ItemRef, finding: FindingFacts, document: DocumentChangeView): boolean {
    return this.index.isDocumentOf(ref.docType, document.path, this.documents(finding.key).map((d) => d.path));
  }

  /** The document's changes in the item's section; none in a document that is not the item's. */
  inSection(ref: ItemRef, finding: FindingFacts, document: DocumentChangeView): { readonly basis: MatchBasis; readonly items: readonly ChangeItem[] } {
    const key = `${itemId(ref)}@${document.id}`;
    const cached = this.sections.get(key);
    if (cached) return cached as { basis: MatchBasis; items: readonly ChangeItem[] };
    const found = this.isOwn(ref, finding, document) ? this.index.inSection(ref, document.items) : { basis: 'none' as const, items: [] };
    this.sections.set(key, found as ReturnType<ItemIndex['inSection']>);
    return found;
  }

  /** Every change of one finding's document with the items it belongs to. */
  changes(finding: FindingFacts, document: DocumentChangeView): readonly GivenChange[] {
    const cached = this.given.get(document.id);
    if (cached) return cached;
    const candidates = this.index.itemsOf(finding);
    const hits = new Map(candidates.map((c) => [itemId(c), new Set(this.inSection(c, finding, document).items)]));
    const chosen = new Map(this.store.changeAssignments(finding.key).filter((a) => a.repoKey === document.repoKey && a.path === document.path).map((a) => [a.changeKey, a.items]));
    // The messages tell items apart only when each of the document's commits names some.
    const messages = document.linkedCommits.map((id) => itemsIn(this.detail(finding.key)?.commits.find((c) => c.id === id)?.message ?? '', this.itemPrefix));
    const named = messages.every((m) => m.some((n) => finding.items.includes(n))) ? messages.flat() : [];
    const given = document.items.map((change): GivenChange => {
      const choice = chosen.get(changeKey(change));
      return { change, assignment: assignItems(candidates, {
        chosen: choice ? candidates.filter((c) => choice.includes(c.itemNo)) : undefined,
        inSection: (c) => hits.get(itemId(c))?.has(change) ?? false,
        named,
      }) };
    });
    this.given.set(document.id, given);
    return given;
  }
}

/** The same change seen in two findings' comparisons (their ranges overlap) is one change. */
const merge = (changes: readonly MatchedChange[]): MatchedChange[] => {
  const out = new Map<string, MatchedChange>();
  for (const c of changes) {
    const key = `${c.path}\n${changeKey(c.item)}`;
    const prior = out.get(key);
    if (!prior) {
      out.set(key, c);
      continue;
    }
    // Two equal changes of one finding (the same words twice in a section) stay two.
    if (prior.findings.some((f) => c.findings.includes(f))) {
      out.set(`${key}\n${c.documentId}#${c.item.seq}`, c);
      continue;
    }
    const strong = prior.assignment.basis === 'chosen' || c.assignment.basis !== 'chosen' ? prior.assignment : c.assignment;
    out.set(key, {
      ...prior, findings: [...prior.findings, ...c.findings], candidates: uniqueItems([...prior.candidates, ...c.candidates]),
      assignment: { basis: strong.basis, items: uniqueItems([...prior.assignment.items, ...c.assignment.items]) },
    });
  }
  return [...out.values()];
};

const BASIS_ORDER: readonly MatchBasis[] = ['caption', 'section', 'title', 'none'];

interface RowParts {
  readonly row: AiRow;
  readonly ref: SectionRef;
  readonly documents: readonly DocumentChangeView[];
  readonly matched: readonly MatchedChange[];
  readonly open: readonly MatchedChange[];
  /** Changes of the item's own document that are not matched. */
  readonly rest: readonly MatchedChange[];
  readonly total: number;
}

const rowOf = (ctx: Context, item: StoredReviewItem, index: number): RowParts => {
  const findings = item.docType ? ctx.covers[index]?.findings ?? [] : [];
  const self: ItemRef = { docType: item.docType, itemNo: item.itemNo };
  const matched: MatchedChange[] = [];
  const open: MatchedChange[] = [];
  const rest: MatchedChange[] = [];
  const documents: DocumentChangeView[] = [];
  let basis: MatchBasis = 'none';
  let total = 0;
  for (const finding of findings) {
    const candidates = uniqueItems(ctx.index.itemsOf(finding));
    for (const document of ctx.documents(finding.key)) {
      documents.push(document);
      const own = ctx.isOwn(self, finding, document);
      const section = ctx.inSection(self, finding, document);
      const inSection = new Set(section.items);
      for (const { change, assignment } of ctx.changes(finding, document)) {
        total++;
        const entry: MatchedChange = { documentId: document.id, path: document.path, item: change, findings: [finding.key], candidates, assignment, otherDocument: !own };
        const mine = assignment.items.some((i) => itemId(i) === itemId(self));
        if (mine && (assignment.basis === 'chosen' || inSection.has(change))) {
          matched.push(entry);
          if (inSection.has(change) && BASIS_ORDER.indexOf(section.basis) < BASIS_ORDER.indexOf(basis)) basis = section.basis;
          continue;
        }
        if (mine && (!own || candidates.length > 1)) open.push(entry);
        if (own) rest.push(entry);
      }
    }
  }
  const mergedMatched = merge(matched);
  const matchedKeys = new Set(mergedMatched.map((m) => `${m.path}\n${changeKey(m.item)}`));
  const mergedOpen = merge(open).filter((m) => !matchedKeys.has(`${m.path}\n${changeKey(m.item)}`));
  return {
    ref: parseSectionRef(item.section), documents, matched: mergedMatched, open: mergedOpen, rest, total,
    row: {
      id: `${item.docType}#${item.itemNo}`,
      docType: item.docType,
      itemNo: item.itemNo,
      section: item.section.split('\n')[0] ?? '',
      documentName: item.documentName.split('\n')[0] ?? '',
      firstComment: firstLine(item.parts[0]?.comment ?? item.comment),
      commentCount: item.parts.length,
      state: aiStateOf({ docType: item.docType, findings, documents, matched: mergedMatched.length, chosen: basis === 'none' ? mergedMatched.length : 0 }),
      basis,
      matched: mergedMatched.length,
      findings: findings.map((f) => ({
        key: f.key, summary: f.summary, status: f.status, url: f.url, syncedAt: f.syncedAt, commitCount: f.commitCount, documentState: f.documentState,
        docType: f.docType, items: ctx.index.itemsOf(f),
      })),
    },
  };
};

export const aiList = (store: FindingStore, itemPrefix: string): AiList => {
  const ctx = new Context(store, itemPrefix);
  const rows = ctx.index.items.map((item, i) => rowOf(ctx, item, i).row);
  const citations = findingsCitingMissingItems(ctx.index.findings, ctx.index.items.filter((i) => i.docType)).map(({ finding, missing }) => ({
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

export const aiFocus = (store: FindingStore, itemPrefix: string, docType: string, itemNo: number): AiFocus | null => {
  const ctx = new Context(store, itemPrefix);
  const { items } = ctx.index;
  const index = items.findIndex((i) => i.docType === docType && i.itemNo === itemNo);
  const item = items[index];
  if (!item) return null;
  const { row, ref, documents, matched, open, rest, total } = rowOf(ctx, item, index);
  const findingKeys = row.findings.map((f) => f.key);
  return {
    row, item, ref,
    documents: documents.map(({ items: _items, ...view }) => view),
    matched, open,
    nearest: matched.length ? [] : nearestChanges(ref, rest.map((m) => ({ ...m, location: m.item.location }))).map(({ location: _location, ...m }) => m),
    otherCount: Math.max(0, total - matched.length - open.length),
    commits: findingKeys.flatMap((key) => (ctx.detail(key)?.commits ?? []).map((c) => ({ ...c, findingKey: key }))),
    siblings: items
      .map((other, i) => ({ other, i }))
      .filter(({ other, i }) => i !== index && (ctx.covers[i]?.findings ?? []).some((f) => findingKeys.includes(f.key)))
      .map(({ other, i }) => {
        const r = rowOf(ctx, other, i).row;
        return { id: r.id, itemNo: r.itemNo, state: r.state };
      }),
  };
};

/**
 * Remembers the user's choice for one change, for every finding whose comparison holds it.
 * `items` null forgets the choice. A finding none of whose items was chosen keeps "none".
 */
export const assignChange = (store: FindingStore, at: string, documentId: number, seq: number, findingKeys: readonly string[], items: readonly ItemRef[] | null): void => {
  const document = store.documentChange(documentId);
  const change = document?.items.find((i) => i.seq === seq);
  if (!document || !change) throw new AppError('E-APP-404', `change ${documentId}#${seq}; the documents were compared again`);
  const index = new ItemIndex(store);
  const chosen = new Set(items?.map(itemId));
  for (const key of findingKeys) {
    const finding = index.findings.find((f) => f.key === key);
    if (!finding) throw new AppError('E-APP-404', `finding ${key}`);
    store.saveChangeAssignment({
      findingKey: key, repoKey: document.repoKey, path: document.path, changeKey: changeKey(change),
      items: items === null ? null : index.itemsOf(finding).filter((i) => chosen.has(itemId(i))).map((i) => i.itemNo),
    }, at);
  }
};
