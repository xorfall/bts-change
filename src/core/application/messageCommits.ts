/**
 * Commits behind code host links: the links written in a finding's messages (description,
 * comments, work logs) or pasted by the user are read (domain/messageLinks.ts) and followed on
 * the code host. Nothing is linked here: Find commits shows what each link leads to.
 *
 * `clear` marks the deterministic links, the ones "Link all" takes: a commit or pull request
 * link whose line does not name only items of other findings. A branch link is never clear
 * (later commits of the branch may belong to other work).
 */

import type { CandidateReason } from '../domain/commitCandidates.ts';
import { linksInMessage, type MessageLink } from '../domain/messageLinks.ts';
import type { Commit, RepoRef } from '../domain/models.ts';
import { asAppError } from '../errors.ts';
import { getLogger } from '../observability/log.ts';
import type { CodeHost } from './ports.ts';
import type { Settings } from './settings.ts';
import type { FindingDetail } from './views.ts';

const log = getLogger('links');
const BRANCH_COMMITS = 30;
/** Points for a commit a link names; above every search reason so it ranks first. */
const NAMED_POINTS = { commit: 150, pull_request: 120, branch: 80 } as const;

export interface LinkSource {
  readonly kind: 'description' | 'comment' | 'worklog' | 'pasted';
  readonly author: string | null;
  readonly created: string | null;
}

/** A code host link, where it was written, and what it led to. */
export interface NamedLink extends MessageLink {
  readonly source: LinkSource;
  /** Ids of the commits the link led to (a commit, a pull request's commits, a branch's recent commits). */
  readonly commitIds: readonly string[];
  /** Why it led to nothing (the code host's answer), when it did. */
  readonly problem: string | null;
  /** Deterministic (see the module comment). */
  readonly clear: boolean;
}

export interface Message {
  readonly text: string;
  readonly source: LinkSource;
}

/** The finding's texts that may hold links: description, comments, work logs. */
export const messagesOf = (detail: FindingDetail): Message[] => (detail.finding ? [
  { text: detail.finding.descriptionRaw, source: { kind: 'description', author: detail.finding.reporter, created: detail.finding.created } },
  ...detail.activities.filter((a) => a.body && (a.kind === 'comment' || a.kind === 'worklog')).map((a): Message => ({
    text: a.body as string, source: { kind: a.kind as 'comment' | 'worklog', author: a.author, created: a.created },
  })),
] : []);

const isClear = (link: MessageLink, source: LinkSource, findingItems: readonly number[]): boolean =>
  link.kind !== 'branch'
  && (source.kind === 'pasted' || !(link.itemsOnLine && link.items.length > 0 && link.items.every((n) => !findingItems.includes(n))));

/** The reasons a link gives its commits, in words, with points for the ranking. */
export const reasonsOfLink = (link: NamedLink, findingItems: readonly number[], itemPrefix: string, key: string): CandidateReason[] => {
  const who = `${link.source.author ?? 'someone'}${link.source.created ? ` on ${link.source.created.slice(0, 10)}` : ''}`;
  const where = link.source.kind === 'pasted' ? 'a link you pasted'
    : link.source.kind === 'description' ? 'the description' : `a ${link.source.kind === 'worklog' ? 'work log' : 'comment'} by ${who}`;
  const base: CandidateReason = link.kind === 'commit' ? { points: NAMED_POINTS.commit, words: `Named in ${where}` }
    : link.kind === 'pull_request' ? { points: NAMED_POINTS.pull_request, words: `In pull request #${link.prNumber} named in ${where}` }
      : { points: NAMED_POINTS.branch, words: `On branch ${link.branch} named in ${where}` };
  const own = link.items.filter((n) => findingItems.includes(n));
  const others = link.items.filter((n) => !findingItems.includes(n));
  const extra: CandidateReason[] = own.length ? [{ points: 40, words: `The message names ${own.map((n) => `${itemPrefix}${n}`).join(', ')}` }]
    : others.length ? [{ points: -40, words: `The message names ${others.map((n) => `${itemPrefix}${n}`).join(', ')}, not items of ${key}` }] : [];
  return [base, ...extra];
};

/** Reads every code host link of the messages and asks the code host what it points to. */
export const followLinks = async (codeHost: CodeHost, settings: Settings, messages: readonly Message[], options: {
  readonly findingItems: readonly number[];
  readonly known: readonly RepoRef[];
  /** Branch links: commits older than this are left out. */
  readonly notBefore: string | null;
}): Promise<{ links: NamedLink[]; commits: Map<string, Commit> }> => {
  const commits = new Map<string, Commit>();
  const links: NamedLink[] = [];
  const seen = new Set<string>();
  for (const message of messages) {
    for (const link of linksInMessage(message.text, settings.codeHost.baseUrl, settings.titlePattern.itemPrefix)) {
      const id = `${link.kind}:${link.projectKey}/${link.slug}:${link.commitId ?? link.prNumber ?? link.branch}`;
      if (seen.has(id)) continue;
      seen.add(id);
      const repo = options.known.find((r) => r.projectKey.toUpperCase() === link.projectKey && r.slug.toLowerCase() === link.slug.toLowerCase())
        ?? { projectKey: link.projectKey, slug: link.slug, name: link.slug, url: '' };
      try {
        const found = link.kind === 'commit' ? [await codeHost.commit(repo, link.commitId as string)]
          : link.kind === 'pull_request' ? await codeHost.pullRequestCommits(repo, link.prNumber as number)
            : await codeHost.listCommits(repo, { until: `refs/heads/${link.branch}`, limit: BRANCH_COMMITS, notBefore: options.notBefore });
        for (const commit of found) commits.set(commit.id, commit);
        links.push({
          ...link, source: message.source, commitIds: found.map((c) => c.id), problem: found.length ? null : 'It leads to no commit',
          clear: found.length > 0 && isClear(link, message.source, options.findingItems),
        });
      } catch (error) {
        const app = asAppError(error);
        log.warn('candidates.link_failed', app.spec.title, { url: link.url, kind: link.kind, detail: app.detail }, app.code);
        links.push({ ...link, source: message.source, commitIds: [], problem: `${app.code} ${app.spec.title}`, clear: false });
      }
    }
  }
  log.info('candidates.named', 'Code host links read', { messages: messages.length, links: links.length, clear: links.filter((l) => l.clear).length, commits: commits.size, failed: links.filter((l) => l.problem).length });
  return { links, commits };
};
