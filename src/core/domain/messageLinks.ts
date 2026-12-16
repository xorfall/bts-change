/**
 * Code host links written in a finding's messages (description, comments, work logs), read
 * deterministically (pure).
 *
 * A link counts only when it starts with the code host's base URL from the settings (scheme,
 * host, port and any context path; letter case of scheme and host ignored). Its path then says
 * what it points to:
 *
 *   .../projects/P/repos/R/commits/<sha>                 commit
 *   .../users/u/repos/R/commits/<sha>                    commit (personal repository "~U")
 *   .../projects/P/repos/R/pull-requests/<n>[/...]       pull request
 *   .../projects/P/repos/R/browse[/path]?at=<sha>        commit
 *   .../projects/P/repos/R/browse[/path]?at=refs/heads/x branch
 *   .../projects/P/repos/R/compare/...?sourceBranch=refs/heads/x   branch
 *   .../rest/api/1.0/projects/P/repos/R/commits/<sha>    commit
 *
 * Wiki links ([text|url]), angle brackets and trailing punctuation are handled. The item numbers
 * the link is about are those written on the same line ("AI-12, 13"), else anywhere in the
 * message; the document types written next to them are kept too.
 */

import { parseItems } from './titlePattern.ts';

export type LinkKind = 'commit' | 'pull_request' | 'branch';

export interface MessageLink {
  readonly kind: LinkKind;
  readonly url: string;
  readonly projectKey: string;
  readonly slug: string;
  readonly commitId: string | null;
  readonly prNumber: number | null;
  readonly branch: string | null;
  /** The line of the message the link is on, trimmed. */
  readonly context: string;
  /** Item numbers written on the link's line, else in the whole message. */
  readonly items: readonly number[];
  /** True when the numbers came from the link's own line. */
  readonly itemsOnLine: boolean;
}

const URL_RE = /https?:\/\/[^\s<>"'|\]\[]+/gi;
const TRAILING = /[).,;:!?»”’]+$/;
const SHA = /^[0-9a-f]{7,40}$/i;
const MAX_CONTEXT = 240;

const normalizeBase = (base: string): string | null => {
  try {
    const url = new URL(base.trim());
    return `${url.protocol}//${url.host}`.toLowerCase() + url.pathname.replace(/\/+$/, '');
  } catch {
    return null; // no usable base URL: no link can belong to the code host
  }
};

/** The part of `url` after the base, or null when it is not on the code host. */
const relativeTo = (url: URL, base: string): string | null => {
  const origin = `${url.protocol}//${url.host}`.toLowerCase();
  const full = origin + url.pathname;
  if (!full.toLowerCase().startsWith(base.toLowerCase())) return null;
  const rest = full.slice(base.length);
  return rest === '' || rest.startsWith('/') ? rest : null;
};

const branchOf = (ref: string | null): string | null => {
  if (!ref) return null;
  const decoded = decodeURIComponent(ref);
  return decoded.startsWith('refs/heads/') ? decoded.slice('refs/heads/'.length) : null;
};

/** What one code host URL points to; null when it is not a commit, pull request or branch link. */
export const parseCodeHostUrl = (raw: string, baseUrl: string): Omit<MessageLink, 'context' | 'items' | 'itemsOnLine'> | null => {
  const base = normalizeBase(baseUrl);
  if (!base) return null;
  let url: URL;
  try {
    url = new URL(raw);
  } catch {
    return null; // not a URL after all
  }
  const rest = relativeTo(url, base);
  if (rest === null) return null;
  const parts = rest.split('/').filter(Boolean).map((p) => decodeURIComponent(p));
  if (parts[0] === 'rest') parts.splice(0, 3); // rest/api/1.0
  const at = parts.findIndex((p, i) => (p === 'projects' || p === 'users') && parts[i + 2] === 'repos');
  if (at < 0) return null;
  const owner = parts[at + 1] as string;
  const projectKey = parts[at] === 'projects' ? owner.toUpperCase() : `~${owner.toUpperCase()}`;
  const slug = parts[at + 3];
  if (!slug) return null;
  const section = parts[at + 4];
  const target = parts[at + 5];
  const common = { url: raw, projectKey, slug, commitId: null, prNumber: null, branch: null };
  if (section === 'commits' && target && SHA.test(target)) return { ...common, kind: 'commit', commitId: target.toLowerCase() };
  if (section === 'pull-requests' && target && /^\d+$/.test(target)) return { ...common, kind: 'pull_request', prNumber: Number(target) };
  if (section === 'browse' || section === 'commits') {
    const ref = url.searchParams.get('at') ?? url.searchParams.get('until');
    if (ref && SHA.test(ref)) return { ...common, kind: 'commit', commitId: ref.toLowerCase() };
    const branch = branchOf(ref);
    if (branch) return { ...common, kind: 'branch', branch };
  }
  if (section === 'compare') {
    const branch = branchOf(url.searchParams.get('sourceBranch'));
    if (branch) return { ...common, kind: 'branch', branch };
  }
  return null;
};

/** Item numbers written as "<prefix><n>[, <n>...]" in a text. */
export const itemsIn = (text: string, itemPrefix: string): number[] => {
  const prefix = itemPrefix.trim();
  if (!prefix) return [];
  const escaped = prefix.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  const out: number[] = [];
  for (const m of text.matchAll(new RegExp(`${escaped}\\s*(\\d+(?:\\s*(?:,|&|ve|and|-|–)\\s*(?:${escaped})?\\s*\\d+)*)`, 'gi'))) {
    out.push(...parseItems(m[1] ?? '', prefix).items);
  }
  return [...new Set(out)];
};

/** Every code host link in one message, in order, each URL once. */
export const linksInMessage = (text: string, baseUrl: string, itemPrefix: string): MessageLink[] => {
  const out: MessageLink[] = [];
  const seen = new Set<string>();
  const messageItems = itemsIn(text, itemPrefix);
  for (const line of (text ?? '').replace(/\r\n/g, '\n').split('\n')) {
    const lineItems = itemsIn(line, itemPrefix);
    for (const match of line.matchAll(URL_RE)) {
      const raw = match[0].replace(TRAILING, '');
      if (seen.has(raw)) continue;
      const parsed = parseCodeHostUrl(raw, baseUrl);
      if (!parsed) continue;
      seen.add(raw);
      const context = line.replace(/\[([^|\]]*)\|[^\]]*\]/g, '$1').replace(URL_RE, '').replace(/\s+/g, ' ').trim();
      out.push({
        ...parsed,
        context: context.length > MAX_CONTEXT ? `${context.slice(0, MAX_CONTEXT)}…` : context,
        items: lineItems.length ? lineItems : messageItems,
        itemsOnLine: lineItems.length > 0,
      });
    }
  }
  return out;
};
