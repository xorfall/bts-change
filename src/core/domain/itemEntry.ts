/**
 * Item numbers as a person types them (pure): "63", "AI-63", "AI-63, 68", "63 ve 68", and with a
 * document type where another document's item is meant: "ABC AI-7".
 */

export interface ItemEntry {
  /** Upper case; null: the document's own type. */
  readonly docType: string | null;
  readonly itemNo: number;
}

const SEPARATORS = /[,;&\n]|\s(?:ve|and)\s/i;
const MAX_ITEM_NO = 1_000_000;

export const readItemEntry = (text: string, itemPrefix: string): { readonly entries: readonly ItemEntry[]; readonly unread: readonly string[] } => {
  const prefix = itemPrefix.trim().replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  const token = new RegExp(`^(?:([\\p{L}][\\p{L}\\p{N}_]*)\\s+)?${prefix ? `(?:${prefix}\\s*)?` : ''}(\\d+)$`, 'iu');
  const entries: ItemEntry[] = [];
  const unread: string[] = [];
  for (const part of text.split(SEPARATORS).map((p) => p.trim()).filter(Boolean)) {
    const match = token.exec(part);
    const itemNo = Number(match?.[2]);
    if (match && itemNo <= MAX_ITEM_NO) entries.push({ docType: match[1]?.toUpperCase() ?? null, itemNo });
    else unread.push(part);
  }
  return { entries, unread };
};
