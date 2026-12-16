import { describe, expect, it } from 'vitest';
import type { Commit, FileChange, RepoRef } from '../../../src/core/domain/models.ts';
import { acceptsDocument, DEFAULT_DOCUMENT_FILTER, planRanges } from '../../../src/core/domain/ranges.ts';

const repo: RepoRef = { projectKey: 'DOC', slug: 'documents', name: 'documents', url: '' };
const commit = (id: string, timestamp: string, files: FileChange[], merge = false): Commit => ({
  repo, id, displayId: id.slice(0, 7), message: id, author: null, timestamp, files, filesComplete: true, parents: [], merge, url: '',
});
const change = (path: string, changeType: FileChange['changeType'] = 'MODIFY', srcPath: string | null = null): FileChange => ({ path, changeType, srcPath });

describe('planRanges', () => {
  it('should span from the earliest to the latest linked commit when a document is changed twice', () => {
    // Arrange
    const commits = [commit('c2', '2026-12-02T00:00:00.000Z', [change('docs/A.docx')]), commit('c1', '2026-12-01T00:00:00.000Z', [change('docs/A.docx'), change('src/x.c')])];
    // Act
    const plans = planRanges(commits, DEFAULT_DOCUMENT_FILTER);
    // Assert
    expect(plans).toHaveLength(1);
    expect(plans[0]).toMatchObject({ path: 'docs/A.docx', firstCommit: 'c1', lastCommit: 'c2', linkedCommits: ['c1', 'c2'], addedInFirst: false });
  });

  it('should mark the document as added when the first linked commit adds it', () => {
    // Arrange / Act
    const plans = planRanges([commit('c1', '2026-12-01T00:00:00.000Z', [change('B.docx', 'ADD')])], DEFAULT_DOCUMENT_FILTER);
    // Assert
    expect(plans[0]?.addedInFirst).toBe(true);
  });

  it('should ignore merge commits and lock files when planning', () => {
    // Arrange
    const commits = [commit('m', '2026-12-01T00:00:00.000Z', [change('A.docx')], true), commit('c', '2026-12-01T00:00:00.000Z', [change('docs/~$A.docx')])];
    // Act / Assert
    expect(planRanges(commits, DEFAULT_DOCUMENT_FILTER)).toEqual([]);
  });

  it('should leave no head when the last linked change deletes the document', () => {
    // Arrange
    const commits = [commit('c1', '2026-12-01T00:00:00.000Z', [change('A.docx')]), commit('c2', '2026-12-02T00:00:00.000Z', [change('A.docx', 'DELETE')])];
    // Act / Assert
    expect(planRanges(commits, DEFAULT_DOCUMENT_FILTER)[0]?.lastCommit).toBeNull();
  });

  it('should match globs against path and name case-insensitively', () => {
    // Arrange / Act / Assert
    expect(acceptsDocument({ include: ['docs/**/*.docx'], exclude: [] }, 'docs/sub/X.DOCX')).toBe(true);
    expect(acceptsDocument({ include: ['docs/*.docx'], exclude: [] }, 'other/X.docx')).toBe(false);
  });
});
