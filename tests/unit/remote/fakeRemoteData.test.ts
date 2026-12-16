import { describe, expect, it } from 'vitest';
import {
  C,
  CONTENTS,
  DOCUMENTS_REPO,
  ISSUES,
  PULL_REQUESTS,
  commitsBetween,
  jiraTimeOf,
  treeAt,
} from '../../../tools/fake-remote/data.ts';

const TITLE = /^Sample Review (ABC|DEF|GHI)\/\/AI-/;

describe('fake remote story', () => {
  it('should list exactly the declared changes when each commit is compared with its first parent', () => {
    // Arrange
    const commits = DOCUMENTS_REPO.commits;

    // Act
    const mismatches = commits.filter((commit) => {
      const before = commit.parents[0] ? treeAt(DOCUMENTS_REPO, commit.parents[0]) : new Map<string, string>();
      const after = treeAt(DOCUMENTS_REPO, commit.id);
      const changed = [...new Set([...before.keys(), ...after.keys()])].filter((path) => before.get(path) !== after.get(path)).sort();
      return changed.join('|') !== commit.changes.map((change) => change.path).sort().join('|');
    });

    // Assert
    expect(mismatches.map((commit) => commit.message)).toEqual([]);
  });

  it('should include the foreign commit when the commits between the first and last ABC change are asked', () => {
    // Arrange
    const path = 'docs/ABC.docx';

    // Act
    const ids = commitsBetween(DOCUMENTS_REPO, C.c3, C.c0, path).map((commit) => commit.id);

    // Assert
    expect(ids).toEqual([C.c3, C.c2, C.c1]);
    expect(DOCUMENTS_REPO.commits.find((commit) => commit.id === C.c2)?.issues).toEqual([]);
  });

  it('should hide the merge that took one side unchanged when the DEF history is asked', () => {
    // Arrange
    const path = 'docs/DEF.docx';

    // Act
    const ids = commitsBetween(DOCUMENTS_REPO, C.c6, null, path).map((commit) => commit.id);

    // Assert
    expect(ids).toEqual([C.c4]);
  });

  it('should keep three matching and two other issues when titles are read', () => {
    // Arrange
    const summaries = ISSUES.map((issue) => issue.summary);

    // Act
    const matching = summaries.filter((summary) => TITLE.test(summary));

    // Assert
    expect(matching).toEqual(['Sample Review ABC//AI-12, 13', 'Sample Review DEF//AI-4', 'Sample Review GHI//AI-7-9']);
    expect(summaries).toHaveLength(5);
  });

  it('should make every document version different when consecutive versions are compared', () => {
    // Arrange
    const chains = [['abc-v1', 'abc-v2', 'abc-v3', 'abc-v4'], ['ghi-v1', 'ghi-v2', 'ghi-v3']];

    // Act
    const same = chains.flatMap((chain) => chain.slice(1).filter((key, i) =>
      JSON.stringify(CONTENTS[key]) === JSON.stringify(CONTENTS[chain[i] as string])));

    // Assert
    expect(same).toEqual([]);
    expect(PULL_REQUESTS.map((pr) => pr.status)).toEqual(['MERGED', 'OPEN']);
  });

  it('should write times with a +0300 offset without a colon when a Jira time is made', () => {
    // Arrange
    const ms = Date.parse('2026-12-01T07:00:00Z');

    // Act
    const text = jiraTimeOf(ms);

    // Assert
    expect(text).toBe('2026-12-01T10:00:00.000+0300');
  });
});
