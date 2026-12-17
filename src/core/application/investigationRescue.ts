/**
 * Rebuilds an investigation from what the window was shown (pure).
 *
 * The app's first two versions kept an investigation in memory only, so updating the app lost it.
 * A newer window opened inside such a running app (Settings › Theme loads the window again from
 * disk) copies what that app shows (src/renderer/lib/rescue.ts), and the new app takes the copy
 * in here. The shown form lacks the changes' ids and, in the first version, the items' types:
 *   - an id is made again from the change itself, without the findings (documentExport.ts `byChange`);
 *   - a name without a type means the document's own item, else the only one with that number.
 * Can be removed once nobody runs those versions.
 */

import { readItemEntry } from '../domain/itemEntry.ts';
import { changeKey, uniqueItems, type ItemRef } from '../domain/itemAssignment.ts';
import { AppError } from '../errors.ts';
import { SAVED_FORMAT, type KeptSuggestion, type NamedItem, type SavedInvestigation, type Suggestion } from './investigationBoard.ts';
import type { ItemIndex } from './itemIndex.ts';

type ShownItem = string | NamedItem;
type ShownSuggestion = Pick<Suggestion, 'change' | 'basis' | 'confidence' | 'why' | 'against' | 'used'> & { readonly rule: readonly ShownItem[]; readonly proposed: readonly ShownItem[] };

interface Shown {
  readonly documents: readonly { readonly documentId: string; readonly name: string; readonly state?: string; readonly suggestions: readonly ShownSuggestion[] }[];
}

const isShown = (value: unknown): value is Shown => {
  const documents = (value as Partial<Shown> | null)?.documents;
  return Array.isArray(documents) && documents.every((d) => typeof d?.documentId === 'string' && Array.isArray(d.suggestions)
    && d.suggestions.every((s: Partial<ShownSuggestion>) => typeof s?.change?.after === 'string' && Array.isArray(s.rule) && Array.isArray(s.proposed)));
};

export const rescuedInvestigation = (text: string, index: ItemIndex, itemPrefix: string, at: string): SavedInvestigation => {
  let shown: unknown;
  try {
    shown = JSON.parse(text);
  } catch (error) {
    throw new AppError('E-APP-400', 'the saved investigation is not readable', {}, { cause: error });
  }
  if (!isShown(shown)) throw new AppError('E-APP-400', 'the saved investigation does not have the expected shape');

  const refOf = (item: ShownItem, own: string): ItemRef | null => {
    if (typeof item !== 'string' && item.itemKey) {
      const at_ = item.itemKey.lastIndexOf('#');
      return { docType: item.itemKey.slice(0, at_), itemNo: Number(item.itemKey.slice(at_ + 1)) };
    }
    const entry = readItemEntry(typeof item === 'string' ? item : item.label, itemPrefix).entries[0];
    if (!entry) return null;
    return entry.docType ? { docType: entry.docType, itemNo: entry.itemNo } : index.refOf(entry.itemNo, own);
  };

  return {
    format: SAVED_FORMAT, state: 'done', reason: null, startedAt: at, endedAt: at, ref: null, usage: { modelCalls: 0, tokens: null },
    steps: [{ no: 1, at, documentId: null, kind: 'work', text: 'Taken over from the app before its update' }],
    documents: shown.documents.map((d) => {
      const own = index.typeOfFile(d.documentId.split('\n')[1] ?? d.name) ?? '';
      const seen = new Map<string, number>();
      const refs = (items: readonly ShownItem[]): ItemRef[] => items.flatMap((i) => refOf(i, own) ?? []);
      const named = (items: readonly ShownItem[]): NamedItem[] => items.map((i) => {
        const ref = refOf(i, own);
        const known = ref ? index.item(ref) : null;
        return { label: typeof i === 'string' ? i : i.label, itemKey: known ? `${known.docType}#${known.itemNo}` : null };
      });
      return {
        documentId: d.documentId, name: d.name, state: d.state === 'done' ? 'done' as const : 'stopped' as const, total: d.suggestions.length, batch: null, error: null, entered: [],
        decisions: d.suggestions.map((s, n) => {
          const key = changeKey(s.change);
          const nth = (seen.get(key) ?? 0) + 1;
          seen.set(key, nth);
          const kept: KeptSuggestion = {
            change: s.change, basis: s.basis, confidence: s.confidence, why: s.why, against: s.against, used: s.used, settled: false,
            rule: named(s.rule), proposed: named(s.proposed), items: refs(s.proposed),
            candidates: named([...s.rule, ...s.proposed]).filter((c, i, all) => all.findIndex((x) => x.label === c.label) === i), candidateRefs: uniqueItems(refs([...s.rule, ...s.proposed])),
          };
          return [`*\n${key}\n${nth}`, { no: n + 1, order: n + 1, kept }] as const;
        }),
      };
    }),
  };
};
