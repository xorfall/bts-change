/**
 * Commits named in a finding's messages (description, comments, work logs): the links to the
 * code host are read (domain/messageLinks.ts) and followed on the code host.
 *
 * Two users:
 *   - sync links the deterministic ones by itself (`autoLinkable`): commit and pull request links
 *     whose line does not name only items of other findings;
 *   - Find commits shows them all, branch links and doubtful ones included, as the strongest
 *     reasons of its ranking.
 */

import type { CandidateReason } from '../domain/commitCandidates.ts';
import { linksInMessage, type MessageLink } from '../domain/messageLinks.ts';
import type { Commit, RepoRef } from '../domain/models.ts';
import { asAppError } from '../errors.ts';
import { getLogger } from '../observability/log.ts';
import type { FindingStore } from './findingStore.ts';
import type { CodeHost } from './ports.ts';
import type { Settings } from './settings.ts';

const log = getLogger('links');
const BRANCH_COMMITS = 30;
/** Points for a commit a message names; above every search reason so it ranks first. */
const NAMED_POINTS = { commit: 150, pull_request: 120, branch: 80 } as const;

/** A code host link written in one of the finding's messages, and what it led to. */
export interface NamedLink extends MessageLink {
  readonly source: { readonly kind: 'description' | 'comment' | 'worklog'; readonly author: string | null; readonly created: string | null };
  /** Ids of the commits the link led to (a commit, a pull request's commits, a branch's recent commits). */
  readonly commitIds: readonly string[];
  /** Why it led to nothing (the code host's answer), when it did. */
  readonly problem: string | null;
}


/** True when sync may link the link's commits by itself (see the module comment). */
export const autoLinkable = (link: NamedLink, findingItems: readonly number[]): boolean =>
  (link.kind === 'commit' || link.kind === 'pull_request')
  && !link.problem
  && !(link.itemsOnLine && link.items.length > 0 && link.items.every((n) => !findingItems.includes(n)));

/** The reasons a link gives its commits, in words, with points for the ranking. */
export const reasonsOfLink = (link: NamedLink, findingItems: readonly number[], itemPrefix: string, key: string): CandidateReason[] => {
  const who = `${link.source.author ?? 'someone'}${link.source.created ? ` on ${link.source.created.slice(0, 10)}` : ''}`;
  const where = link.source.kind === 'description' ? 'the description' : `a ${link.source.kind === 'worklog' ? 'work log' : 'comment'} by ${who}`;
  const base: CandidateReason = link.kind === 'commit' ? { points: NAMED_POINTS.commit, words: `Named in ${where}` }
    : link.kind === 'pull_request' ? { points: NAMED_POINTS.pull_request, words: `In pull request #${link.prNumber} named in ${where}` }
      : { points: NAMED_POINTS.branch, words: `On branch ${link.branch} named in ${where}` };
  const own = link.items.filter((n) => findingItems.includes(n));
  const others = link.items.filter((n) => !findingItems.includes(n));
  const extra: CandidateReason[] = own.length ? [{ points: 40, words: `The message names ${own.map((n) => `${itemPrefix}${n}`).join(', ')}` }]
    : others.length ? [{ points: -40, words: `The message names ${others.map((n) => `${itemPrefix}${n}`).join(', ')}, not items of ${key}` }] : [];
  return [base, ...extra];
};

export interface NamedDeps {
  readonly codeHost: CodeHost;
  readonly store: FindingStore;
}

/** Reads every code host link of the finding's messages and asks the code host what it points to. */
export const resolveNamedLinks = async (deps: NamedDeps, settings: Settings, key: string, known: readonly RepoRef[], notBefore: string | null): Promise<{ links: NamedLink[]; commits: Map<string, Commit> }> => {
  const detail = deps.store.findingDetail(key);
  const commits = new Map<string, Commit>();
  if (!detail?.finding || !settings.codeHost.baseUrl) return { links: [], commits };
  const messages: { text: string; source: NamedLink['source'] }[] = [
    { text: detail.finding.descriptionRaw, source: { kind: 'description', author: detail.finding.reporter, created: detail.finding.created } },
    ...detail.activities.filter((a) => a.body && (a.kind === 'comment' || a.kind === 'worklog')).map((a) => ({
      text: a.body as string, source: { kind: a.kind as 'comment' | 'worklog', author: a.author, created: a.created },
    })),
  ];
  const links: NamedLink[] = [];
  const seen = new Set<string>();
  for (const message of messages) {
    for (const link of linksInMessage(message.text, settings.codeHost.baseUrl, settings.titlePattern.itemPrefix)) {
      const id = `${link.kind}:${link.projectKey}/${link.slug}:${link.commitId ?? link.prNumber ?? link.branch}`;
      if (seen.has(id)) continue;
      seen.add(id);
      const repo = known.find((r) => r.projectKey.toUpperCase() === link.projectKey && r.slug.toLowerCase() === link.slug.toLowerCase())
        ?? { projectKey: link.projectKey, slug: link.slug, name: link.slug, url: '' };
      try {
        const found = link.kind === 'commit' ? [await deps.codeHost.commit(repo, link.commitId as string)]
          : link.kind === 'pull_request' ? await deps.codeHost.pullRequestCommits(repo, link.prNumber as number)
            : await deps.codeHost.listCommits(repo, { until: `refs/heads/${link.branch}`, limit: BRANCH_COMMITS, notBefore });
        for (const commit of found) commits.set(commit.id, commit);
        links.push({ ...link, source: message.source, commitIds: found.map((c) => c.id), problem: found.length ? null : 'It leads to no commit' });
      } catch (error) {
        const app = asAppError(error);
        log.warn('candidates.link_failed', app.spec.title, { url: link.url, kind: link.kind, detail: app.detail }, app.code);
        links.push({ ...link, source: message.source, commitIds: [], problem: `${app.code} ${app.spec.title}` });
      }
    }
  }
  log.info('candidates.named', 'Code host links read from the messages', { key, links: links.length, commits: commits.size, failed: links.filter((l) => l.problem).length });
  return { links, commits };
};

