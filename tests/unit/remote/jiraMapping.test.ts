import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import { AppError } from '../../../src/core/errors.ts';
import {
  devChangeTypeOf,
  flattenFieldValue,
  jiraTime,
  mapComment,
  mapDevStatus,
  mapFinding,
  mapHistory,
  mapIssueSummary,
  mapWorklog,
  mergeDevelopment,
  prNumberOf,
  repoRefOf,
  sortActivities,
} from '../../../src/core/infrastructure/tracker/jiraMapping.ts';

const fixture = (name: string): Record<string, unknown> =>
  JSON.parse(readFileSync(new URL(`../../fixtures/remote/${name}`, import.meta.url), 'utf8')) as Record<string, unknown>;

const BASE = 'https://tracker.example.test';
const STASH_REPOSITORY = { applicationType: 'stash', dataType: 'repository' };
const STASH_PULL_REQUESTS = { applicationType: 'stash', dataType: 'pullrequest' };

const thrown = (fn: () => unknown): AppError => {
  try {
    fn();
  } catch (error) {
    if (error instanceof AppError) return error;
    throw error;
  }
  throw new Error('expected an AppError');
};

describe('jiraTime', () => {
  it('should convert to UTC ISO when the offset has no colon', () => {
    // Arrange
    const value = '2026-12-01T10:00:00.000+0300';

    // Act
    const iso = jiraTime(value, 'created');

    // Assert
    expect(iso).toBe('2026-12-01T07:00:00.000Z');
  });

  it('should cross the date line when a negative offset moves past midnight', () => {
    // Arrange
    const value = '2026-12-01T22:30:00.000-0500';

    // Act
    const iso = jiraTime(value, 'updated');

    // Assert
    expect(iso).toBe('2026-12-02T03:30:00.000Z');
  });

  it('should read epoch milliseconds when the value is a number', () => {
    // Arrange
    const value = 1796108400000;

    // Act
    const iso = jiraTime(value, 'authorTimestamp');

    // Assert
    expect(iso).toBe('2026-12-01T07:00:00.000Z');
  });

  it('should throw E-TRK-FMT naming the field when the value is not a time', () => {
    // Arrange
    const value = 'yesterday';

    // Act
    const error = thrown(() => jiraTime(value, 'fields.created'));

    // Assert
    expect(error.code).toBe('E-TRK-FMT');
    expect(error.detail).toContain('fields.created');
  });
});

describe('mapIssueSummary', () => {
  it('should map every hit with a browse url when a search page is read', () => {
    // Arrange
    const page = fixture('jira-search-page.json');

    // Act
    const hits = (page.issues as unknown[]).map((raw) => mapIssueSummary(raw, BASE));

    // Assert
    expect(hits).toEqual([
      { key: 'DEMO-1', id: '10001', summary: 'Sample Review ABC//AI-12, 13', status: 'Reviewed', updated: '2026-12-01T07:00:00.000Z', url: `${BASE}/browse/DEMO-1` },
      { key: 'DEMO-4', id: '10004', summary: 'Sample Review planning', status: 'Open', updated: '2026-12-01T06:30:00.000Z', url: `${BASE}/browse/DEMO-4` },
    ]);
  });

  it('should throw E-TRK-FMT naming the status field when a hit has no status', () => {
    // Arrange
    const raw = { id: '1', key: 'DEMO-9', fields: { summary: 'x', updated: '2026-12-01T10:00:00.000+0300' } };

    // Act
    const error = thrown(() => mapIssueSummary(raw, BASE));

    // Assert
    expect(error.code).toBe('E-TRK-FMT');
    expect(error.detail).toContain('DEMO-9.fields.status');
  });
});

describe('mapFinding', () => {
  it('should map the named fields when a full issue is read', () => {
    // Arrange
    const raw = fixture('jira-issue.json');

    // Act
    const finding = mapFinding(raw, BASE);

    // Assert
    expect(finding).toMatchObject({
      key: 'DEMO-1', id: '10001', summary: 'Sample Review ABC//AI-12, 13', status: 'Reviewed', resolution: 'Done',
      priority: 'Major', issueType: 'Task', components: ['DOC-ABC-001'], labels: ['review', 'abc'], fixVersions: ['1.1'],
      affectsVersions: ['1.0'], reporter: 'Sam Roe', assignee: 'Alex Doe', created: '2026-12-01T07:00:00.000Z',
      updated: '2026-12-02T20:30:00.000Z', url: `${BASE}/browse/DEMO-1`, title: null, descriptionTables: [],
    });
    expect(finding.descriptionRaw).toContain('||No||Reviewer||');
    expect(finding.descriptionHtml).toContain('<table>');
  });

  it('should key other fields by display name and flatten them when names are given', () => {
    // Arrange
    const raw = fixture('jira-issue.json');

    // Act
    const { otherFields } = mapFinding(raw, BASE);

    // Assert
    expect(otherFields).toEqual({
      Project: 'Demo Project',
      Watchers: { watchCount: 1, isWatching: false },
      Severity: 'Major',
      'Cause of Change': 'Review finding',
      'Derived Requirement': 'No',
      'Safety Related': ['Yes', 'Partly'],
      Reviewers: ['Sam Roe'],
      'Effort Points': 3,
      'Document Area': 'Requirements / Inputs',
      'Severity (customfield_10108)': 'duplicate display name',
      customfield_10199: { originalEstimate: '1d', remainingEstimate: '2h' },
    });
  });

  it('should leave out null fields and the comment and worklog fields when other fields are built', () => {
    // Arrange
    const raw = fixture('jira-issue.json');

    // Act
    const keys = Object.keys(mapFinding(raw, BASE).otherFields);

    // Assert
    expect(keys).not.toContain('Target Date');
    expect(keys).not.toContain('environment');
    expect(keys).not.toContain('comment');
    expect(keys).not.toContain('worklog');
  });

  it('should give empty descriptions when the issue has none', () => {
    // Arrange
    const raw = { id: '1', key: 'DEMO-9', fields: { summary: 's', status: { name: 'Open' }, created: '2026-12-01T10:00:00.000+0300', updated: '2026-12-01T10:00:00.000+0300', description: null } };

    // Act
    const finding = mapFinding(raw, BASE);

    // Assert
    expect(finding.descriptionRaw).toBe('');
    expect(finding.descriptionHtml).toBe('');
    expect(finding.components).toEqual([]);
    expect(finding.assignee).toBeNull();
  });
});

describe('flattenFieldValue', () => {
  it('should keep an unknown object as it is when it has no display value', () => {
    // Arrange
    const value = { a: 1, b: [1, 2] };

    // Act
    const flat = flattenFieldValue(value);

    // Assert
    expect(flat).toEqual({ a: 1, b: [1, 2] });
  });

  it('should prefer the display name when a user object is flattened', () => {
    // Arrange
    const value = { name: 'adoe', displayName: 'Alex Doe' };

    // Act
    const flat = flattenFieldValue(value);

    // Assert
    expect(flat).toBe('Alex Doe');
  });
});

describe('activities', () => {
  it('should map comments, changes and work logs with nulls for missing parts when an issue has them', () => {
    // Arrange
    const raw = fixture('jira-activities.json');

    // Act
    const comments = (raw.comments as unknown[]).map(mapComment);
    const changes = (raw.histories as unknown[]).map(mapHistory);
    const worklogs = (raw.worklogs as unknown[]).map(mapWorklog);

    // Assert
    expect(comments[2]).toEqual({ kind: 'comment', sourceId: '20003', author: null, created: '2026-12-01T09:00:00.000Z', body: 'No author.', changes: [], timeSpentSeconds: null });
    expect(changes[0]?.changes).toEqual([
      { field: 'status', before: 'Open', after: 'In Progress' },
      { field: 'resolution', before: null, after: 'Done' },
    ]);
    expect(worklogs[0]).toMatchObject({ kind: 'worklog', body: 'Updated the inputs.', created: '2026-12-01T05:00:00.000Z', timeSpentSeconds: 7200 });
    expect(worklogs[1]).toMatchObject({ author: null, body: null, created: '2026-12-01T10:00:00.000Z', timeSpentSeconds: null });
  });

  it('should order by time, then kind, then id when activities share a time', () => {
    // Arrange
    const raw = fixture('jira-activities.json');
    const all = [
      ...(raw.worklogs as unknown[]).map(mapWorklog),
      ...(raw.histories as unknown[]).map(mapHistory),
      ...(raw.comments as unknown[]).map(mapComment),
    ];

    // Act
    const sorted = sortActivities(all);

    // Assert
    expect(sorted.map((a) => `${a.kind}:${a.sourceId}`)).toEqual([
      'worklog:40001', 'comment:20001', 'comment:20002', 'comment:20003', 'change:30001', 'worklog:40002',
    ]);
  });
});

describe('mapDevStatus', () => {
  it('should mark a commit incomplete when the panel lists fewer files than fileCount', () => {
    // Arrange
    const raw = fixture('dev-status-repository.json');

    // Act
    const part = mapDevStatus(raw, STASH_REPOSITORY);

    // Assert
    const truncated = part.commits[0];
    expect(truncated?.files).toHaveLength(10);
    expect(truncated?.filesComplete).toBe(false);
    expect(truncated?.parents).toEqual([]);
    expect(truncated?.timestamp).toBe('2026-12-01T07:00:00.000Z');
    expect(truncated?.files[0]).toEqual({ path: 'docs/DEF.docx', changeType: 'ADD', srcPath: null });
  });

  it('should mark a commit complete and map change words when every file is listed', () => {
    // Arrange
    const raw = fixture('dev-status-repository.json');

    // Act
    const merge = mapDevStatus(raw, STASH_REPOSITORY).commits[1];

    // Assert
    expect(merge?.filesComplete).toBe(true);
    expect(merge?.merge).toBe(true);
    expect(merge?.timestamp).toBe('2026-12-01T07:00:00.000Z');
    expect(merge?.files.map((f) => f.changeType)).toEqual(['MODIFY', 'DELETE', 'MOVE']);
  });

  it('should read a personal repository key when the repository url is under users', () => {
    // Arrange
    const raw = fixture('dev-status-repository.json');

    // Act
    const personal = mapDevStatus(raw, STASH_REPOSITORY).commits.find((c) => c.message === 'Personal note');

    // Assert
    expect(personal?.repo).toMatchObject({ projectKey: '~ADOE', slug: 'notes', name: 'notes' });
    expect(personal?.files.map((f) => f.changeType)).toEqual(['COPY', 'UNKNOWN']);
    expect(personal?.filesComplete).toBe(false);
    expect(personal?.displayId).toBe('c1b2c3d4e5f');
  });

  it('should record a problem and skip the repository when its url is not a code host url', () => {
    // Arrange
    const raw = fixture('dev-status-repository.json');

    // Act
    const part = mapDevStatus(raw, STASH_REPOSITORY);

    // Assert
    expect(part.problems).toHaveLength(1);
    expect(part.problems[0]).toContain('Elsewhere');
  });

  it('should read pull request numbers from the url or else the id when pull requests are listed', () => {
    // Arrange
    const raw = fixture('dev-status-pullrequest.json');

    // Act
    const part = mapDevStatus(raw, STASH_PULL_REQUESTS);

    // Assert
    expect(part.pullRequests.map((pr) => pr.number)).toEqual([12, 7, 12]);
    expect(part.pullRequests[0]).toMatchObject({
      repo: { projectKey: 'DOC', slug: 'documents', name: 'Documents' }, title: 'DEMO-2 Create the DEF document', status: 'MERGED',
      sourceBranch: 'feature/DEMO-2-def', destinationBranch: 'main', author: 'Sam Roe', updated: '2026-12-01T07:00:00.000Z',
      reviewers: [{ name: 'Alex Doe', approved: true }, { name: 'Sam Roe', approved: false }],
    });
    expect(part.pullRequests[1]).toMatchObject({ repo: { projectKey: '~ADOE', slug: 'notes' }, author: null, reviewers: [], sourceBranch: '' });
  });

  it('should turn errors entries into plain problem words when the panel reports them', () => {
    // Arrange
    const raw = fixture('dev-status-errors.json');

    // Act
    const part = mapDevStatus(raw, STASH_REPOSITORY);

    // Assert
    expect(part.problems).toEqual([
      'Code Host reported a problem with repository data: Unable to connect to the linked server.',
      'Linked stash server reported a problem with repository data: A plain text problem',
    ]);
    expect(part.commits).toEqual([]);
  });

  it('should throw E-TRK-FMT naming the field when a repository has no url', () => {
    // Arrange
    const raw = { errors: [], detail: [{ repositories: [{ name: 'x', commits: [] }] }] };

    // Act
    const error = thrown(() => mapDevStatus(raw, STASH_REPOSITORY));

    // Assert
    expect(error.code).toBe('E-TRK-FMT');
    expect(error.detail).toContain('detail[0].repositories[0].url');
  });
});

describe('mergeDevelopment', () => {
  it('should dedupe commits by repository and id and pull requests by repository and number when parts overlap', () => {
    // Arrange
    const parts = [
      mapDevStatus(fixture('dev-status-repository.json'), STASH_REPOSITORY),
      mapDevStatus(fixture('dev-status-pullrequest.json'), STASH_PULL_REQUESTS),
      { commits: [], pullRequests: [], branches: ['feature/DEMO-2-def', 'feature/DEMO-2-def'], problems: [] },
    ];

    // Act
    const development = mergeDevelopment(parts);

    // Assert
    expect(development.commits).toHaveLength(3);
    expect(development.commits[0]?.message).toBe('DEMO-2 Create the DEF document');
    expect(development.pullRequests.map((pr) => `${pr.repo.projectKey}#${pr.number}`)).toEqual(['DOC#12', '~ADOE#7']);
    expect(development.branches).toEqual(['feature/DEMO-2-def']);
    expect(development.problems).toHaveLength(1);
  });
});

describe('small readers', () => {
  it('should find no number when neither url nor id carries one', () => {
    // Arrange
    const url = 'https://code.example.test/projects/DOC/repos/documents/pull-requests';

    // Act
    const number = prNumberOf(url, 'PR-x');

    // Assert
    expect(number).toBeNull();
  });

  it('should return null when a url is not a repository url', () => {
    // Arrange
    const url = 'https://code.example.test/dashboard';

    // Act
    const repo = repoRefOf('x', url);

    // Assert
    expect(repo).toBeNull();
  });

  it('should map unknown change words to UNKNOWN when the panel sends one', () => {
    // Arrange
    const words = ['ADDED', 'modified', 'COPIED', 'SOMETHING', undefined];

    // Act
    const types = words.map(devChangeTypeOf);

    // Assert
    expect(types).toEqual(['ADD', 'MODIFY', 'COPY', 'UNKNOWN', 'UNKNOWN']);
  });
});
