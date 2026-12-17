/**
 * Use case: export a document's change activity. For each chosen document, one Word file that
 * shows start -> end of all the review items' work as tracked changes; every change carries the
 * number of the review item that made it as its comment, and nothing else. How one document is
 * read and labelled: documentExport.ts.
 */

import { asAppError, type ErrorView } from '../errors.ts';
import { currentRef, getLogger } from '../observability/log.ts';
import { DocumentExport, groupsOf, numbers, unique, withItems, type ExportDeps, type ExportFile, type Group, type Source, type SuggestedItems } from './documentExport.ts';
import type { FindingStore } from './findingStore.ts';
import { fileNameOf, ItemIndex } from './itemIndex.ts';
import type { JobContext } from './jobs.ts';
import { repoKey } from '../domain/models.ts';
import type { Settings } from './settings.ts';

export type { ExportDeps, ExportFile };

const log = getLogger('export');
const FILE_WORDS = 'change activity';

export interface ExportDocument {
  /** "<repoKey>\n<path>" */
  readonly id: string;
  readonly name: string;
  readonly path: string;
  readonly repoKey: string;
  readonly items: readonly number[];
  readonly findings: readonly string[];
  /** Findings with commits linked after their last compare: compare again to export those too. */
  readonly stale: readonly string[];
}

export interface ExportList {
  readonly documents: readonly ExportDocument[];
  /** Findings whose work is in no listed document, with why. */
  readonly waiting: readonly { readonly key: string; readonly docType: string; readonly items: readonly number[]; readonly reason: 'notsynced' | 'nocommit' | 'notcompared' | 'failed' }[];
}

export interface ExportResult {
  readonly folder: string;
  readonly files: readonly ExportFile[];
  readonly ref: string | null;
}

// ------------------------------------------------------------------ what can be exported

const isStale = (store: FindingStore, { finding, record }: Source): boolean =>
  record.strategy !== 'manual' && store.findingCommits(finding.key).some((c) => !c.merge && repoKey(c.repo) === record.repoKey && c.files.some((f) => f.path === record.path) && !record.linkedCommits.includes(c.id));

export const exportList = (store: FindingStore): ExportList => {
  const findings = withItems(store);
  const groups = groupsOf(store, findings);
  const listed = new Set(groups.flatMap((g) => g.sources.map((s) => s.finding.key)));
  return {
    documents: groups.map((g) => ({
      id: g.id, name: fileNameOf(g.path), path: g.path, repoKey: g.repoKey,
      items: numbers(g.sources.flatMap((s) => s.finding.items)),
      findings: unique(g.sources.map((s) => s.finding.key)),
      stale: unique(g.sources.filter((s) => isStale(store, s)).map((s) => s.finding.key)),
    })),
    waiting: findings.filter((f) => !listed.has(f.key)).map((f) => ({
      key: f.key, docType: f.docType ?? '', items: f.items,
      reason: !f.syncedAt ? 'notsynced' as const : f.commitCount === 0 ? 'nocommit' as const : f.documentState === 'failed' ? 'failed' as const : 'notcompared' as const,
    })),
  };
};

// ------------------------------------------------------------------ the use case

const failedFile = (group: Group, error: unknown): ExportFile => ({
  documentId: group.id, name: fileNameOf(group.path), file: null, error: asAppError(error).view(currentRef()), findings: unique(group.sources.map((s) => s.finding.key)),
  items: [], without: [], changes: 0, comments: 0, untied: 0, suggested: 0, otherWork: 0, note: null,
});

/** `suggestions`: by document id, the investigation's items the user lets through. */
export const exportActivity = (deps: ExportDeps, settings: Settings, ids: readonly string[], folder: string, ctx: JobContext, suggestions: ReadonlyMap<string, SuggestedItems> = new Map()): Promise<ExportResult> =>
  log.span('export', { documents: ids.length }, async (sp) => {
    const groups = groupsOf(deps.store, withItems(deps.store)).filter((g) => ids.includes(g.id));
    const index = new ItemIndex(deps.store);
    ctx.step('Exporting', groups.length);
    const files: ExportFile[] = [];
    for (const group of groups) {
      const name = fileNameOf(group.path);
      const stem = name.replace(/\.docx$/i, '');
      try {
        const work = new DocumentExport(deps, settings, group, index);
        const plans = await work.plans();
        for (const [n, plan] of plans.entries()) {
          const own = n === 0 ? '' : ` - ${plan.sources.map((s) => s.finding.key).join(', ')}`;
          const scratch = await deps.artifacts.scratch();
          try {
            const target = { writer: deps.writer, folder: deps.folder, path: folder, fileName: `${stem} - ${FILE_WORDS}${own}.docx` };
            files.push(await work.write(await work.prepare(plan, scratch), scratch, target, suggestions.get(group.id) ?? new Map()));
          } finally {
            await deps.artifacts.release(scratch);
          }
        }
      } catch (error) {
        ctx.fail(name, error);
        files.push(failedFile(group, error));
      }
      ctx.advance(name);
    }
    sp.note({ files: files.length, failed: files.filter((f) => f.error).length });
    return { folder, files, ref: currentRef() };
  });
