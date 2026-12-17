/**
 * The team's commit message pattern, e.g. "KEY-123 [AI-63, AI-68] what changed" (pure).
 *
 * A template in the settings (and editable in Find commits) describes it:
 *   <KEY>     any issue key
 *   <ITEMS>   one or more item numbers with their prefix: "AI-63, AI-68", "AI-63, 68", "AI-7-9"
 *   *         anything
 * All other text is taken as it is, ignoring case and the amount of spaces. The pattern may
 * stand anywhere in the message. A template without <ITEMS> is a plain text search.
 */

import { itemsIn } from './messageLinks.ts';

export const DEFAULT_MESSAGE_PATTERN = '<KEY> [<ITEMS>]';

export interface PatternMatch {
  /** The issue key at <KEY>; null when the template has none. */
  readonly key: string | null;
  /** The item numbers at <ITEMS>; null when the template has none. */
  readonly items: readonly number[] | null;
}

const escape = (text: string): string => text.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
const KEY = '[A-Z][A-Z0-9_]*-\\d+';

/** Null for an empty template: no filter. */
export const messageMatcher = (template: string, itemPrefix: string): ((message: string) => PatternMatch | null) | null => {
  if (!template.trim()) return null;
  const prefix = escape(itemPrefix.trim());
  const number = `${prefix}\\s*\\d+`;
  const items = `${number}(?:\\s*(?:,|;|&|/|-|–|\\bve\\b|\\band\\b)\\s*(?:${prefix}\\s*)?\\d+)*`;
  let groups = 0;
  let keyGroup = 0;
  let itemsGroup = 0;
  const source = template.trim().split(/(<KEY>|<ITEMS>|\*|\s+)/i).filter(Boolean).map((part) => {
    const token = part.toUpperCase();
    if (token === '<KEY>' || token === '<ITEMS>') {
      groups++;
      if (token === '<KEY>') keyGroup ||= groups;
      else itemsGroup ||= groups;
      return token === '<KEY>' ? `(${KEY})` : `(${items})`;
    }
    if (part === '*') return '.*?';
    if (!part.trim()) return '\\s*';
    // Brackets may have spaces inside: "[ AI-63 ]".
    return escape(part).replace(/\\\[/g, '\\[\\s*').replace(/\\\]/g, '\\s*\\]');
  }).join('');
  const pattern = new RegExp(source, 'i');
  return (message) => {
    const m = pattern.exec(message);
    if (!m) return null;
    return { key: keyGroup ? (m[keyGroup] ?? '').toUpperCase() : null, items: itemsGroup ? itemsIn((m[itemsGroup] ?? '').replace(/[;/]/g, ','), itemPrefix) : null };
  };
};
