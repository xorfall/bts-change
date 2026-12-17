/**
 * Use cases of "Find commits": three ways to propose commits for a finding the tracker links
 * none (or too few) to, and link or unlink one by hand. Nothing is linked until the user
 * presses Link. A link made by hand is kept apart from the tracker's links, survives every
 * sync, and takes part in document comparison like any linked commit.
 *
 *   1. lookInActivity   the code host links written in the finding's description, comments and
 *                       work logs (messageCommits.ts): deterministic.
 *   2. searchCodeHost   for each repository (by default every repository seen in any finding)
 *                       and each document path compared for findings of the same document type
 *                       (else no path), recent commits back to 30 days before the finding was
 *                       created, ranked (domain/commitCandidates.ts). With a message pattern
 *                       (domain/messagePattern.ts) the whole repository is read too, not only the
 *                       document's history, and the commits whose message matches come first.
 *   3. readPastedLinks  the links in a text the user pasted.
 *
 * Commits found without a path filter have their file list read for the best few, to tell
 * whether they changed a document of the type.
 */

import { rankCandidate, rankCandidates, type CandidateReason, type RankedCommit } from '../domain/commitCandidates.ts';
import { repoKey, type Commit, type RepoRef } from '../domain/models.ts';
import { messageMatcher } from '../domain/messagePattern.ts';
import { acceptsDocument, planRanges } from '../domain/ranges.ts';
import { followLinks, messagesOf, reasonsOfLink, type Message, type NamedLink } from './messageCommits.ts';
import { AppError, asAppError } from '../errors.ts';
import { getLogger, withBaggage } from '../observability/log.ts';
import type { FindingFacts, FindingStore } from './findingStore.ts';
import type { Clock, CodeHost } from './ports.ts';
import type { Settings } from './settings.ts';

const log = getLogger('links');
const LOOK_BACK_DAYS = 30;
const PER_QUERY = 200;
/** With a message pattern: how far one repository's history is read. */
const PATTERN_QUERY = 2000;
/** Above every other reason a search gives, so matching commits come first. */
const PATTERN_POINTS = 200;
const FILE_CHECKS = 25;
const MAX_CANDIDATES = 100;

export interface CandidateSearch {
  /** Repository keys "PROJECT/slug"; absent: every known repository. */
  readonly repos?: readonly string[] | undefined;
  /** A document path to search by; null: no path filter; absent: paths of the same document type. */
  readonly path?: string | null | undefined;
  /** Look back this many days before the finding was created (default 30). */
  readonly lookBackDays?: number | undefined;
  /** A commit message pattern; absent: the one in Settings; empty: none. */
  readonly message?: string | undefined;
}

export type { NamedLink };

export type Candidate = RankedCommit & {
  readonly touchesDocument: boolean | null;
  /** Its message matches the pattern, with an item of the finding when the pattern has items. */
  readonly matchesPattern: boolean;
};

/** What the code host search found. */
export interface CandidateResult {
  readonly key: string;
  readonly candidates: readonly Candidate[];
  readonly searched: readonly { readonly repo: string; readonly path: string | null; readonly commits: number; readonly problem: string | null }[];
  readonly notBefore: string | null;
  /** The message pattern used ('' for none) and how many of the candidates match it. */
  readonly message: string;
  readonly matching: number;
}

/** What the links of the messages (or of a pasted text) lead to. */
export interface NamedResult {
  readonly key: string;
  /** How many texts were read: the description, comments and work logs. */
  readonly messages: number;
  /** The address a link must start with to be read. */
  readonly baseUrl: string;
  readonly links: readonly NamedLink[];
  /** The links' commits that are not linked to the finding yet. */
  readonly candidates: readonly Candidate[];
}

export interface LinkDeps {
  readonly codeHost: CodeHost;
  readonly store: FindingStore;
  readonly clock: Clock;
}

const documentOfType = (path: string, docType: string | null, settings: Settings): boolean =>
  acceptsDocument(settings.documents, path) && (!docType || (path.split('/').pop() ?? path).toUpperCase().includes(docType.toUpperCase()));

const factsOf = (deps: LinkDeps, key: string): FindingFacts => {
  const finding = deps.store.findingFacts().find((f) => f.key === key);
  if (!finding) throw new AppError('E-APP-404', `finding ${key}`);
  return finding;
};

const notBeforeOf = (finding: FindingFacts, days: number): string | null =>
  (finding.created ? new Date(Date.parse(finding.created) - days * 86_400_000).toISOString() : null);

interface Found {
  readonly commit: Commit;
  readonly byPath: boolean;
  /** Reasons that are known before ranking (the message that names the commit, the pattern). */
  readonly named: readonly CandidateReason[];
  readonly matchesPattern?: boolean;
}

/** Ranks commits not linked to the finding yet, reading the file lists of the best ones. */
const rankFound = async (deps: LinkDeps, settings: Settings, finding: FindingFacts, found: readonly Found[]): Promise<Candidate[]> => {
  const owners = deps.store.linkedCommitOwners();
  const already = new Set(deps.store.findingCommits(finding.key).map((c) => c.id));
  const facts = { key: finding.key, docType: finding.docType, items: finding.items, itemPrefix: settings.titlePattern.itemPrefix, created: finding.created, updated: finding.updated, people: finding.people };
  const ranked = found
    .filter(({ commit }) => !already.has(commit.id))
    .map(({ commit, byPath, named }) => ({
      named,
      ranked: withNamed(rankCandidate(commit, facts, { touchesDocument: byPath, linkedTo: (owners.get(commit.id) ?? []).filter((k) => k !== finding.key) }), named),
      touchesDocument: byPath ? true : null as boolean | null,
    }));
  const unknown = ranked.filter((r) => r.touchesDocument === null).sort((a, b) => b.ranked.score - a.ranked.score).slice(0, FILE_CHECKS);
  for (const entry of unknown) {
    try {
      const files = await deps.codeHost.changes(entry.ranked.commit.repo, entry.ranked.commit.id);
      const touches = files.some((f) => documentOfType(f.path, finding.docType, settings));
      entry.touchesDocument = touches;
      if (touches) {
        entry.ranked = withNamed(rankCandidate({ ...entry.ranked.commit, files, filesComplete: true }, facts, { touchesDocument: true, linkedTo: entry.ranked.linkedTo }), entry.named);
      }
    } catch (error) {
      log.warn('candidates.files_failed', 'File list could not be read', { commit: entry.ranked.commit.displayId }, asAppError(error).code);
    }
  }
  const matching = new Set(found.filter((f) => f.matchesPattern).map((f) => f.commit.id));
  const touches = new Map(ranked.map((r) => [r.ranked.commit.id, r.touchesDocument]));
  return rankCandidates(ranked.map((r) => r.ranked), MAX_CANDIDATES).map((r) => ({ ...r, touchesDocument: touches.get(r.commit.id) ?? null, matchesPattern: matching.has(r.commit.id) }));
};

/** Adds the reasons of the messages that name a commit. */
const withNamed = (ranked: RankedCommit, reasons: readonly CandidateReason[]): RankedCommit =>
  reasons.length ? { ...ranked, reasons: [...reasons, ...ranked.reasons], score: ranked.score + reasons.reduce((n, r) => n + r.points, 0) } : ranked;

// ------------------------------------------------------------------ 1 and 3: links

const namedResult = async (deps: LinkDeps, settings: Settings, finding: FindingFacts, messages: readonly Message[]): Promise<NamedResult> => {
  if (!settings.codeHost.baseUrl) throw new AppError('E-CFG-001', 'code host URL is not set');
  const { links, commits } = await followLinks(deps.codeHost, settings, messages, {
    findingItems: finding.items, known: deps.store.knownRepos(), notBefore: notBeforeOf(finding, LOOK_BACK_DAYS),
  });
  const reasons = new Map<string, CandidateReason[]>();
  for (const link of links) {
    for (const id of link.commitIds) reasons.set(id, [...(reasons.get(id) ?? []), ...reasonsOfLink(link, finding.items, settings.titlePattern.itemPrefix, finding.key)]);
  }
  const candidates = await rankFound(deps, settings, finding, [...commits.values()].map((commit) => ({ commit, byPath: false, named: reasons.get(commit.id) ?? [] })));
  return { key: finding.key, messages: messages.length, baseUrl: settings.codeHost.baseUrl, links, candidates };
};

export const lookInActivity = (deps: LinkDeps, settings: Settings, key: string): Promise<NamedResult> =>
  withBaggage({ finding: key }, () => log.span('activity', { key }, async (sp) => {
    const finding = factsOf(deps, key);
    const detail = deps.store.findingDetail(key);
    const result = await namedResult(deps, settings, finding, detail ? messagesOf(detail) : []);
    sp.note({ messages: result.messages, links: result.links.length, candidates: result.candidates.length });
    return result;
  }));

export const readPastedLinks = (deps: LinkDeps, settings: Settings, key: string, text: string): Promise<NamedResult> =>
  withBaggage({ finding: key }, () => log.span('pasted', { key, chars: text.length }, async (sp) => {
    const result = await namedResult(deps, settings, factsOf(deps, key), [{ text, source: { kind: 'pasted', author: null, created: null } }]);
    sp.note({ links: result.links.length, candidates: result.candidates.length });
    return result;
  }));

// ------------------------------------------------------------------ 2: code host search

export const searchCodeHost = (deps: LinkDeps, settings: Settings, key: string, search: CandidateSearch): Promise<CandidateResult> =>
  withBaggage({ finding: key }, () => log.span('candidates', { key, ...search }, async (sp) => {
    const finding = factsOf(deps, key);
    const known = deps.store.knownRepos();
    const repos: RepoRef[] = search.repos?.length
      ? search.repos.map((k) => known.find((r) => repoKey(r) === k) ?? { projectKey: k.split('/')[0] ?? k, slug: k.split('/')[1] ?? '', name: '', url: '' })
      : known;
    const paths: (string | null)[] = search.path !== undefined ? [search.path]
      : (finding.docType ? deps.store.documentPathsByType().get(finding.docType) : undefined) ?? [null];
    const notBefore = notBeforeOf(finding, search.lookBackDays ?? LOOK_BACK_DAYS);

    const message = (search.message ?? settings.titlePattern.commitMessage).trim();
    const matcher = messageMatcher(message, settings.titlePattern.itemPrefix);
    const { itemPrefix } = settings.titlePattern;
    /** The reason a matching message gives; null when it does not match or names other items only. */
    const patternReason = (commit: Commit): CandidateReason | null => {
      const match = matcher?.(commit.message);
      if (!match) return null;
      if (match.items === null) return { points: PATTERN_POINTS, words: `Message has "${message}"` };
      if (!match.items.some((n) => finding.items.includes(n))) return null;
      return { points: PATTERN_POINTS, words: `Message pattern names ${match.items.map((n) => `${itemPrefix}${n}`).join(', ')}` };
    };

    const found = new Map<string, Found>();
    const searched: CandidateResult['searched'][number][] = [];
    for (const repo of repos) {
      for (const path of paths) {
        try {
          const commits = await deps.codeHost.listCommits(repo, { path, limit: PER_QUERY, notBefore });
          for (const commit of commits) {
            const id = `${repoKey(repo)}#${commit.id}`;
            const reason = patternReason(commit);
            found.set(id, { commit, byPath: Boolean(path) || Boolean(found.get(id)?.byPath), named: reason ? [reason] : [], matchesPattern: reason !== null });
          }
          searched.push({ repo: repoKey(repo), path, commits: commits.length, problem: null });
        } catch (error) {
          const app = asAppError(error);
          log.warn('candidates.repo_failed', app.spec.title, { repo: repoKey(repo), path, detail: app.detail }, app.code);
          searched.push({ repo: repoKey(repo), path, commits: 0, problem: `${app.code} ${app.spec.title}` });
        }
      }
    }
    if (matcher) {
      for (const repo of repos) {
        try {
          const commits = await deps.codeHost.listCommits(repo, { path: null, limit: PATTERN_QUERY, notBefore });
          let matches = 0;
          for (const commit of commits) {
            const reason = patternReason(commit);
            if (!reason) continue;
            matches++;
            const id = `${repoKey(repo)}#${commit.id}`;
            if (!found.has(id)) found.set(id, { commit, byPath: false, named: [reason], matchesPattern: true });
          }
          log.info('candidates.pattern', 'Commit messages matched against the pattern', { repo: repoKey(repo), message, read: commits.length, matches });
        } catch (error) {
          const app = asAppError(error);
          log.warn('candidates.repo_failed', app.spec.title, { repo: repoKey(repo), path: null, detail: app.detail }, app.code);
          searched.push({ repo: repoKey(repo), path: null, commits: 0, problem: `${app.code} ${app.spec.title}` });
        }
      }
    }
    const candidates = await rankFound(deps, settings, finding, [...found.values()]);
    const matching = candidates.filter((c) => c.matchesPattern).length;
    sp.note({ message, matching, repos: repos.length, paths: paths.length, listed: found.size, candidates: candidates.length, best: candidates[0]?.score ?? null });
    return { key, candidates, searched, notBefore, message, matching };
  }));

// ------------------------------------------------------------------ link, unlink

export const linkCommit = (deps: LinkDeps, key: string, repo: RepoRef, commitId: string, score: number | null, reasons: readonly CandidateReason[]): Promise<void> =>
  withBaggage({ finding: key }, () => log.span('link', { key, repo: repoKey(repo), commit: commitId }, async () => {
    factsOf(deps, key);
    const commit = await deps.codeHost.commit(repo, commitId);
    const files = await deps.codeHost.changes(repo, commitId);
    deps.store.linkCommit(key, { ...commit, repo: { ...repo, ...(commit.repo.name ? { name: commit.repo.name } : {}) }, files, filesComplete: true }, deps.clock.nowIso(), score, reasons);
  }));

export interface UnlinkResult {
  /** Compares that held a commit and were removed with its link. */
  readonly removedCompares: number;
  /** True when no stored compare shows what the finding's remaining commits did. */
  readonly compareNeeded: boolean;
}

export interface CommitId {
  /** "PROJECT/slug" */
  readonly repo: string;
  readonly id: string;
}

/** Takes back links made by hand and what they brought into the finding's documents. */
export const unlinkCommits = (deps: Pick<LinkDeps, 'store'>, settings: Settings, key: string, commits: readonly CommitId[]): Promise<UnlinkResult> =>
  withBaggage({ finding: key }, () => log.span('unlink', { key, commits: commits.map((c) => `${c.repo}#${c.id}`) }, async (sp) => {
    const removedCompares = commits.reduce((n, c) => n + deps.store.unlinkCommit(key, c.repo, c.id), 0);
    const result = { removedCompares, compareNeeded: removedCompares > 0 && !comparesAreCurrent(deps.store, settings, key) };
    sp.note({ ...result });
    return result;
  }));

/** True when every document the linked commits changed has a compare of exactly those commits. */
const comparesAreCurrent = (store: FindingStore, settings: Settings, key: string): boolean => {
  const documents = store.findingDetail(key)?.documents ?? [];
  return planRanges(store.findingCommits(key), settings.documents).every((plan) => {
    const current = documents.find((d) => d.repoKey === repoKey(plan.repo) && d.path === plan.path);
    return current !== undefined && (current.strategy === 'manual' || [...current.linkedCommits].sort().join() === [...plan.linkedCommits].sort().join());
  });
};
