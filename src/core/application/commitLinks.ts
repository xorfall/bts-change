/**
 * Use cases: propose commits for a finding the tracker links none (or too few) to, and link or
 * unlink one by hand. A link made by hand is kept apart from the tracker's links, survives
 * every sync, and takes part in document comparison like any linked commit.
 *
 * Search: for each repository (by default every repository seen in any finding) and each
 * document path compared for findings of the same document type (else no path), list recent
 * commits back to 30 days before the finding was created, then rank them
 * (domain/commitCandidates.ts). Commits found without a path filter have their file list read
 * for the best few, to tell whether they changed a document of the type.
 */

import { rankCandidate, rankCandidates, type CandidateReason, type RankedCommit } from '../domain/commitCandidates.ts';
import { repoKey, type Commit, type RepoRef } from '../domain/models.ts';
import { acceptsDocument } from '../domain/ranges.ts';
import { reasonsOfLink, resolveNamedLinks, type NamedLink } from './messageCommits.ts';
import { AppError, asAppError } from '../errors.ts';
import { getLogger, withBaggage } from '../observability/log.ts';
import type { FindingStore } from './findingStore.ts';
import type { Clock, CodeHost } from './ports.ts';
import type { Settings } from './settings.ts';

const log = getLogger('links');
const LOOK_BACK_DAYS = 30;
const PER_QUERY = 200;
const FILE_CHECKS = 25;

export interface CandidateSearch {
  /** Repository keys "PROJECT/slug"; absent: every known repository. */
  readonly repos?: readonly string[] | undefined;
  /** A document path to search by; null: no path filter; absent: paths of the same document type. */
  readonly path?: string | null | undefined;
  /** Look back this many days before the finding was created (default 30). */
  readonly lookBackDays?: number | undefined;
}

export type { NamedLink };

export interface CandidateResult {
  readonly key: string;
  /** Links to the code host written in the finding's description, comments and work logs. */
  readonly named: readonly NamedLink[];
  readonly candidates: readonly (RankedCommit & { readonly touchesDocument: boolean | null })[];
  readonly searched: readonly { readonly repo: string; readonly path: string | null; readonly commits: number; readonly problem: string | null }[];
  readonly notBefore: string | null;
}

export interface LinkDeps {
  readonly codeHost: CodeHost;
  readonly store: FindingStore;
  readonly clock: Clock;
}

const documentOfType = (path: string, docType: string | null, settings: Settings): boolean =>
  acceptsDocument(settings.documents, path) && (!docType || (path.split('/').pop() ?? path).toUpperCase().includes(docType.toUpperCase()));

export const findCommitCandidates = (deps: LinkDeps, settings: Settings, key: string, search: CandidateSearch): Promise<CandidateResult> =>
  withBaggage({ finding: key }, () => log.span('candidates', { key, ...search }, async (sp) => {
    const finding = deps.store.findingFacts().find((f) => f.key === key);
    if (!finding) throw new AppError('E-APP-404', `finding ${key}`);
    const known = deps.store.knownRepos();
    const repos: RepoRef[] = search.repos?.length
      ? search.repos.map((k) => known.find((r) => repoKey(r) === k) ?? { projectKey: k.split('/')[0] ?? k, slug: k.split('/')[1] ?? '', name: '', url: '' })
      : known;
    // With no repository known yet, only the links written in the messages can be followed.
    const paths: (string | null)[] = search.path !== undefined ? [search.path]
      : (finding.docType ? deps.store.documentPathsByType().get(finding.docType) : undefined) ?? [null];
    const days = search.lookBackDays ?? LOOK_BACK_DAYS;
    const notBefore = finding.created ? new Date(Date.parse(finding.created) - days * 86_400_000).toISOString() : null;
    const owners = deps.store.linkedCommitOwners();
    const already = new Set(deps.store.findingCommits(key).map((c) => c.id));

    const found = new Map<string, { commit: Commit; byPath: boolean }>();
    const searched: CandidateResult['searched'][number][] = [];
    for (const repo of repos) {
      for (const path of paths) {
        try {
          const commits = await deps.codeHost.listCommits(repo, { path, limit: PER_QUERY, notBefore });
          for (const commit of commits) {
            const id = `${repoKey(repo)}#${commit.id}`;
            const prior = found.get(id);
            found.set(id, { commit, byPath: Boolean(path) || Boolean(prior?.byPath) });
          }
          searched.push({ repo: repoKey(repo), path, commits: commits.length, problem: null });
        } catch (error) {
          const app = asAppError(error);
          log.warn('candidates.repo_failed', app.spec.title, { repo: repoKey(repo), path, detail: app.detail }, app.code);
          searched.push({ repo: repoKey(repo), path, commits: 0, problem: `${app.code} ${app.spec.title}` });
        }
      }
    }

    // Links written in the finding's messages: deterministic, so they come first.
    const { links: named, commits: namedCommits } = await resolveNamedLinks(deps, settings, key, known, notBefore);
    const namedReasons = new Map<string, CandidateReason[]>();
    for (const link of named) {
      const reasons = reasonsOfLink(link, finding.items, settings.titlePattern.itemPrefix, key);
      for (const id of link.commitIds) namedReasons.set(id, [...(namedReasons.get(id) ?? []), ...reasons]);
    }
    for (const link of named) {
      for (const id of link.commitIds) {
        if ([...found.values()].some((f) => f.commit.id === id)) continue;
        const commit = namedCommits.get(id);
        if (commit) found.set(`${repoKey(commit.repo)}#${id}`, { commit, byPath: false });
      }
    }

    const facts = { key, docType: finding.docType, items: finding.items, itemPrefix: settings.titlePattern.itemPrefix, created: finding.created, updated: finding.updated, people: finding.people };
    const ranked = [...found.values()]
      .filter(({ commit }) => !already.has(commit.id))
      .map(({ commit, byPath }) => ({
        ranked: withNamed(rankCandidate(commit, facts, { touchesDocument: byPath, linkedTo: (owners.get(commit.id) ?? []).filter((k) => k !== key) }), namedReasons.get(commit.id)),
        touchesDocument: byPath ? true : null as boolean | null,
      }));
    // Read the file lists of the best commits found without a path, to credit document changes.
    const unknown = ranked.filter((r) => r.touchesDocument === null).sort((a, b) => b.ranked.score - a.ranked.score).slice(0, FILE_CHECKS);
    for (const entry of unknown) {
      try {
        const files = await deps.codeHost.changes(entry.ranked.commit.repo, entry.ranked.commit.id);
        const touches = files.some((f) => documentOfType(f.path, finding.docType, settings));
        entry.touchesDocument = touches;
        if (touches) {
          entry.ranked = withNamed(rankCandidate({ ...entry.ranked.commit, files, filesComplete: true }, facts, { touchesDocument: true, linkedTo: entry.ranked.linkedTo }), namedReasons.get(entry.ranked.commit.id));
        }
      } catch (error) {
        log.warn('candidates.files_failed', 'File list could not be read', { commit: entry.ranked.commit.displayId }, asAppError(error).code);
      }
    }
    const byId = new Map(ranked.map((r) => [r.ranked.commit.id, r.touchesDocument]));
    const candidates = rankCandidates(ranked.map((r) => r.ranked), 100).map((r) => ({ ...r, touchesDocument: byId.get(r.commit.id) ?? null }));
    sp.note({ repos: repos.length, paths: paths.length, listed: found.size, candidates: candidates.length, best: candidates[0]?.score ?? null, named: named.length });
    return { key, named, candidates, searched, notBefore };
  }));

/** Adds the reasons of the messages that name a commit; a named commit is never dropped. */
const withNamed = (ranked: RankedCommit, reasons: readonly CandidateReason[] | undefined): RankedCommit =>
  reasons?.length ? { ...ranked, reasons: [...reasons, ...ranked.reasons], score: ranked.score + reasons.reduce((n, r) => n + r.points, 0) } : ranked;

export const linkCommit = (deps: LinkDeps, key: string, repo: RepoRef, commitId: string, score: number | null, reasons: readonly CandidateReason[]): Promise<void> =>
  withBaggage({ finding: key }, () => log.span('link', { key, repo: repoKey(repo), commit: commitId }, async () => {
    if (!deps.store.findingFacts().some((f) => f.key === key)) throw new AppError('E-APP-404', `finding ${key}`);
    const commit = await deps.codeHost.commit(repo, commitId);
    const files = await deps.codeHost.changes(repo, commitId);
    deps.store.linkCommit(key, { ...commit, repo: { ...repo, ...(commit.repo.name ? { name: commit.repo.name } : {}) }, files, filesComplete: true }, deps.clock.nowIso(), score, reasons);
  }));

export const unlinkCommit = (deps: Pick<LinkDeps, 'store'>, key: string, repo: string, commitId: string): Promise<void> =>
  withBaggage({ finding: key }, () => log.span('unlink', { key, repo, commit: commitId }, async () => {
    deps.store.unlinkCommit(key, repo, commitId);
  }));
