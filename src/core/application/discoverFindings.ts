/**
 * Use case: list the findings from the issue tracker.
 *
 * Runs the configured query (or the one built from the title prefix), keeps the hits whose
 * summary matches the title pattern and stores them as rows. Hits that do not match are
 * counted and named in the log (debug) and in the discovery record, never silently dropped.
 */

import { defaultJql, explainTitle, REJECTION_WORDS, type TitlePattern } from '../domain/titlePattern.ts';
import type { IssueSummary, TitleMatch } from '../domain/models.ts';
import { AppError } from '../errors.ts';
import { currentRef, getLogger } from '../observability/log.ts';
import type { FindingStore, SkippedHit } from './findingStore.ts';
import type { Clock, IssueTracker } from './ports.ts';
import type { Settings } from './settings.ts';

const log = getLogger('discover');

export interface DiscoveryResult {
  readonly jql: string;
  readonly scanned: number;
  readonly matched: number;
  readonly rejected: readonly SkippedHit[];
  readonly ref: string | null;
}

export interface DiscoverDeps {
  readonly tracker: IssueTracker;
  readonly store: FindingStore;
  readonly clock: Clock;
}

export const titlePatternOf = (settings: Settings): TitlePattern => ({
  prefix: settings.titlePattern.prefix,
  docTypes: settings.titlePattern.docTypes,
  separator: settings.titlePattern.separator,
  itemPrefix: settings.titlePattern.itemPrefix,
});

export const discoverFindings = async (deps: DiscoverDeps, settings: Settings): Promise<DiscoveryResult> => {
  const pattern = titlePatternOf(settings);
  if (!pattern.prefix.trim() || !pattern.docTypes.length) throw new AppError('E-CFG-001', 'title prefix and document types are not set');
  const jql = settings.tracker.jql.trim() || defaultJql(pattern);
  return log.span('discover', { jql }, async (sp) => {
    const matched: { summary: IssueSummary; title: TitleMatch }[] = [];
    const rejected: SkippedHit[] = [];
    let scanned = 0;
    for await (const hit of deps.tracker.search(jql)) {
      scanned++;
      const result = explainTitle(pattern, hit.summary);
      if ('match' in result) matched.push({ summary: hit, title: result.match });
      else {
        const words = REJECTION_WORDS[result.rejection.reason];
        const reason = result.rejection.reason === 'doc_type' ? `${words}: "${result.rejection.found}"` : words;
        rejected.push({ key: hit.key, summary: hit.summary, status: hit.status, url: hit.url, reason });
      }
    }
    for (const r of rejected) log.info('discover.rejected', r.reason, { key: r.key, summary: r.summary });
    for (const m of matched) if (m.title.note) log.warn('discover.partial', m.title.note, { finding: m.summary.key, summary: m.summary.summary });
    const at = deps.clock.nowIso();
    deps.store.upsertSummaries(matched, at);
    const result: DiscoveryResult = { jql, scanned, matched: matched.length, rejected, ref: currentRef() };
    deps.store.recordDiscovery({ at, ...result });
    sp.note({ scanned, matched: matched.length, rejected: rejected.length });
    return result;
  });
};
