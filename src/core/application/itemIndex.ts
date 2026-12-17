/**
 * What the spreadsheet and the findings say about review items, looked up by the review item
 * screen and the export alike: which item a finding's number means, which section it is about,
 * and whether a document is the one the item was written for.
 */

import { matchChanges, parseSectionRef, type MatchBasis } from '../domain/aiMatch.ts';
import type { ItemRef } from '../domain/itemAssignment.ts';
import { itemId } from '../domain/itemAssignment.ts';
import type { ChangeItem } from '../domain/models.ts';
import { citationResolver } from '../domain/reviewItems.ts';
import type { FindingFacts, FindingStore, StoredReviewItem } from './findingStore.ts';

export const fileNameOf = (path: string): string => path.split('/').pop() ?? path;

export class ItemIndex {
  readonly items: readonly StoredReviewItem[];
  readonly findings: readonly FindingFacts[];
  private readonly byId: ReadonlyMap<string, StoredReviewItem>;
  private readonly types: readonly string[];
  private readonly resolve: ReturnType<typeof citationResolver>;

  constructor(store: FindingStore) {
    this.items = store.currentReviewItems();
    this.findings = store.findingFacts();
    this.byId = new Map(this.items.filter((i) => i.docType).map((i) => [itemId(i), i]));
    this.types = [...new Set([...this.items.map((i) => i.docType), ...this.findings.map((f) => f.docType ?? '')].filter(Boolean).map((t) => t.toUpperCase()))];
    this.resolve = citationResolver(this.items);
  }

  /** The review items a finding's title cites. */
  itemsOf(finding: FindingFacts): ItemRef[] {
    return finding.items.map((itemNo) => ({ docType: this.resolve(finding.docType ?? '', itemNo), itemNo }));
  }

  known(ref: ItemRef): boolean {
    return this.byId.has(itemId(ref));
  }

  /** The item a bare number means in a document of type `own`: its own, else the only one with
   * that number, else (unknown) its own. */
  refOf(itemNo: number, own: string): ItemRef {
    const ref = { docType: own, itemNo };
    if (this.known(ref)) return ref;
    const others = this.items.filter((i) => i.docType && i.itemNo === itemNo);
    return others.length === 1 ? { docType: (others[0] as StoredReviewItem).docType, itemNo } : ref;
  }

  /** The spreadsheet's row for an item; null when it has none. */
  item(ref: ItemRef): StoredReviewItem | null {
    return this.byId.get(itemId(ref)) ?? null;
  }

  /** The document type a file name holds (the longest, when several do). */
  typeOfFile(path: string): string | null {
    const name = fileNameOf(path).toUpperCase();
    return this.types.filter((t) => name.includes(t)).sort((a, b) => b.length - a.length)[0] ?? null;
  }

  /** True when the file is the document the items of this type are about: its name holds the
   * type, or no file of the finding does and this one holds no other type either. */
  isDocumentOf(docType: string, path: string, pathsOfFinding: readonly string[]): boolean {
    const type = docType.toUpperCase();
    const holds = (p: string): boolean => Boolean(type) && fileNameOf(p).toUpperCase().includes(type);
    return holds(path) || (!pathsOfFinding.some(holds) && this.typeOfFile(path) === null);
  }

  /** The changes in the item's section, and how they were found. */
  inSection<T extends Pick<ChangeItem, 'location' | 'caption'>>(ref: ItemRef, changes: readonly T[]): { readonly basis: MatchBasis; readonly items: readonly T[] } {
    const item = this.byId.get(itemId(ref));
    return item ? matchChanges(parseSectionRef(item.section), changes) : { basis: 'none', items: [] };
  }
}
