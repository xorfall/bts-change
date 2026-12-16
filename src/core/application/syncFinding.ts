/**
 * Use case: sync one finding in full.
 *
 * 1. The issue with every field, its description tables, and every activity.
 * 2. The development panel: commits and pull requests.
 * 3. For every linked commit whose file list is incomplete or whose parents are unknown, the
 *    code host is asked (the panel lists at most a few files per commit and no parents).
 *
 * A failure of step 3 for one commit does not lose steps 1–2: it is logged with its code,
 * kept as a development problem, and the sync reports it.
 */

import type { Commit, Development } from '../domain/models.ts';
import { parseWikiTables } from '../domain/wikiTables.ts';
import { matchTitle } from '../domain/titlePattern.ts';
import { asAppError } from '../errors.ts';
import { currentRef, getLogger, withBaggage } from '../observability/log.ts';
import { titlePatternOf } from './discoverFindings.ts';
import { autoLinkable, reasonsOfLink, resolveNamedLinks } from './messageCommits.ts';
import type { CandidateReason } from '../domain/commitCandidates.ts';
import type { FindingStore } from './findingStore.ts';
import type { Clock, CodeHost, IssueTracker } from './ports.ts';
import type { Settings } from './settings.ts';

const log = getLogger('sync');

export interface SyncDeps {
  readonly tracker: IssueTracker;
  readonly codeHost: CodeHost;
  readonly store: FindingStore;
  readonly clock: Clock;
}

export interface SyncResult {
  readonly key: string;
  readonly activities: number;
  readonly commits: number;
  readonly pullRequests: number;
  /** Commits linked from links written in the finding's messages. */
  readonly fromMessages: number;
  readonly problems: readonly string[];
  readonly ref: string | null;
}

export const syncFinding = (deps: SyncDeps, settings: Settings, key: string): Promise<SyncResult> =>
  withBaggage({ finding: key }, () => log.span('finding', { key }, async (sp) => {
    const raw = await deps.tracker.finding(key);
    const finding = {
      ...raw,
      title: matchTitle(titlePatternOf(settings), raw.summary),
      descriptionTables: parseWikiTables(raw.descriptionRaw),
    };
    const activities = await deps.tracker.activities(key);
    const at = deps.clock.nowIso();
    deps.store.saveFinding(finding, activities, at, currentRef());

    const development = await deps.tracker.development(finding.id);
    const completed = await completeCommits(deps.codeHost, development.commits);
    const problems = [...development.problems, ...completed.problems];
    const full: Development = { ...development, commits: completed.commits, problems };
    deps.store.saveDevelopment(key, full, deps.clock.nowIso());

    // Deterministic, like the development panel: commits and pull requests linked in the messages.
    const fromMessages = await linkFromMessages(deps, settings, key, finding.title?.items ?? [], new Set(full.commits.map((c) => c.id)));
    problems.push(...fromMessages.problems);

    sp.note({ activities: activities.length, commits: full.commits.length, pullRequests: full.pullRequests.length, fromMessages: fromMessages.linked, problems: problems.length });
    return { key, activities: activities.length, commits: full.commits.length, pullRequests: full.pullRequests.length, fromMessages: fromMessages.linked, problems, ref: currentRef() };
  }));

const completeCommits = async (codeHost: CodeHost, commits: readonly Commit[]): Promise<{ commits: Commit[]; problems: string[] }> => {
  const out: Commit[] = [];
  const problems: string[] = [];
  for (const commit of commits) {
    if (commit.filesComplete && commit.parents.length) {
      out.push(commit);
      continue;
    }
    try {
      const detail = await codeHost.commit(commit.repo, commit.id);
      const files = commit.filesComplete ? commit.files : await codeHost.changes(commit.repo, commit.id);
      out.push({ ...commit, parents: detail.parents, merge: detail.merge, files, filesComplete: true, url: commit.url || detail.url });
    } catch (error) {
      const app = asAppError(error);
      log.warn('sync.commit_incomplete', 'Commit details could not be read from the code host', { commit: commit.id, repo: commit.repo.slug, detail: app.detail }, app.code);
      problems.push(`Commit ${commit.displayId}: ${app.spec.title} (${app.code})`);
      out.push(commit);
    }
  }
  return { commits: out, problems };
};

/** Follows the code host links of the finding's messages and links the deterministic ones. */
const linkFromMessages = async (deps: SyncDeps, settings: Settings, key: string, items: readonly number[], tracker: ReadonlySet<string>): Promise<{ linked: number; problems: string[] }> => {
  const { links, commits } = await resolveNamedLinks(deps, settings, key, deps.store.knownRepos(), null);
  const problems = links.filter((l) => l.problem).map((l) => `Link in ${l.source.kind === 'description' ? 'the description' : `a ${l.source.kind} by ${l.source.author ?? 'someone'}`}: ${l.problem}`);
  const chosen = new Map<string, { commit: Commit; reasons: CandidateReason[] }>();
  for (const link of links) {
    if (!autoLinkable(link, items)) {
      if (link.commitIds.length) log.info('sync.message_link_left', 'A link in the messages is left to Find commits', { url: link.url, kind: link.kind, items: link.items });
      continue;
    }
    for (const id of link.commitIds) {
      const commit = commits.get(id);
      if (!commit || tracker.has(id)) continue;
      const prior = chosen.get(id);
      chosen.set(id, { commit, reasons: [...(prior?.reasons ?? []), ...reasonsOfLink(link, items, settings.titlePattern.itemPrefix, key)] });
    }
  }
  const complete: { commit: Commit; reasons: CandidateReason[] }[] = [];
  for (const entry of chosen.values()) {
    try {
      const files = entry.commit.filesComplete ? entry.commit.files : await deps.codeHost.changes(entry.commit.repo, entry.commit.id);
      complete.push({ commit: { ...entry.commit, files, filesComplete: true }, reasons: entry.reasons });
    } catch (error) {
      const app = asAppError(error);
      problems.push(`Commit ${entry.commit.displayId} named in the messages: ${app.spec.title} (${app.code})`);
    }
  }
  deps.store.saveMessageLinks(key, complete, deps.clock.nowIso());
  if (complete.length) log.info('sync.message_links', 'Commits linked from the messages', { key, commits: complete.map((c) => c.commit.displayId) });
  return { linked: complete.length, problems };
};
