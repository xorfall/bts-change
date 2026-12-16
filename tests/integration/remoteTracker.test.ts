import { afterAll, afterEach, beforeAll, describe, expect, it } from 'vitest';
import { AppError } from '../../src/core/errors.ts';
import type { IssueSummary } from '../../src/core/domain/models.ts';
import { HttpClient } from '../../src/core/infrastructure/http/httpClient.ts';
import { NodeTransport } from '../../src/core/infrastructure/http/transport.ts';
import { configureLogging, type LogRecord } from '../../src/core/observability/log.ts';
import { JiraDataCenter } from '../../src/core/infrastructure/tracker/index.ts';
import { startFakeRemote, type FakeRemote, type FakeRemoteOptions } from '../../tools/fake-remote/server.ts';
import { C } from '../../tools/fake-remote/data.ts';

const trackerFor = (remote: FakeRemote, token = 'demo-token'): JiraDataCenter =>
  new JiraDataCenter(new HttpClient({
    baseUrl: remote.jiraUrl, auth: { kind: 'bearer', token }, transport: new NodeTransport(), component: 'tracker',
    codePrefix: 'TRK', retries: 1, backoffMs: 0, sleep: async () => {},
  }));

const collect = async (items: AsyncIterable<IssueSummary>): Promise<IssueSummary[]> => {
  const out: IssueSummary[] = [];
  for await (const item of items) out.push(item);
  return out;
};

const failure = async (work: Promise<unknown>): Promise<AppError> => {
  try {
    await work;
  } catch (error) {
    if (error instanceof AppError) return error;
    throw error;
  }
  throw new Error('expected an AppError');
};

const records: LogRecord[] = [];
configureLogging([(record) => records.push(record)]);
afterEach(() => {
  records.length = 0;
});

/** Runs `fn` against a fake started with `options`, closing it afterwards. */
const withRemote = async <T>(options: FakeRemoteOptions, fn: (remote: FakeRemote) => Promise<T>): Promise<T> => {
  const remote = await startFakeRemote({ port: 0, ...options });
  try {
    return await fn(remote);
  } finally {
    await remote.close();
  }
};

describe('JiraDataCenter against the fake remote', () => {
  let remote: FakeRemote;
  let tracker: JiraDataCenter;

  beforeAll(async () => {
    remote = await startFakeRemote({ port: 0 });
    tracker = trackerFor(remote);
  });

  afterAll(async () => {
    await remote.close();
  });

  it('should yield every hit over several pages when the search is paged', async () => {
    // Arrange
    const before = remote.requests.length;

    // Act
    const hits = await collect(tracker.search('project = DEMO ORDER BY key'));

    // Assert
    expect(hits.map((hit) => hit.key)).toEqual(['DEMO-1', 'DEMO-2', 'DEMO-3', 'DEMO-4', 'DEMO-5']);
    expect(hits[0]).toEqual({
      key: 'DEMO-1', id: '10001', summary: 'Sample Review ABC//AI-12, 13', status: 'Reviewed',
      updated: '2026-11-08T09:00:00.000Z', url: `${remote.jiraUrl}/browse/DEMO-1`,
    });
    expect(remote.requests.slice(before).filter((r) => r.route === 'search')).toHaveLength(3);
  });

  it('should map components, custom fields by display name and both descriptions when a finding is read', async () => {
    // Arrange
    const key = 'DEMO-1';

    // Act
    const finding = await tracker.finding(key);

    // Assert
    expect(finding).toMatchObject({
      key: 'DEMO-1', id: '10001', status: 'Reviewed', resolution: 'Done', components: ['DOC-ABC-001'], labels: ['review', 'abc'],
      fixVersions: ['1.1'], affectsVersions: ['1.0'], reporter: 'Sam Roe', assignee: 'Alex Doe', created: '2026-11-02T06:00:00.000Z',
    });
    expect(finding.otherFields).toMatchObject({
      Severity: 'Major', 'Cause of Change': 'Review finding', 'Derived Requirement': 'No', 'Safety Related': ['Yes'],
      Reviewers: ['Sam Roe'], Project: 'Demo Project', 'Document Area': 'Requirements / Inputs',
    });
    expect(finding.descriptionRaw).toContain('|12|Sam Roe|2.1|');
    expect(finding.descriptionHtml).toContain('<table class="wiki-table">');
  });

  it('should read every comment, change and work log when activities are paged', async () => {
    // Arrange
    const key = 'DEMO-1';

    // Act
    const activities = await tracker.activities(key);

    // Assert
    expect(activities.filter((a) => a.kind === 'comment')).toHaveLength(3);
    expect(activities.filter((a) => a.kind === 'worklog').map((a) => a.timeSpentSeconds)).toEqual([7200, 5400]);
    const statuses = activities.flatMap((a) => a.changes).filter((c) => c.field === 'status');
    expect(statuses.map((c) => `${c.before}->${c.after}`)).toEqual(['Open->In Progress', 'In Progress->Resolved', 'Resolved->Reviewed']);
    expect(activities.map((a) => a.created)).toEqual([...activities.map((a) => a.created)].sort());
  });

  it('should list truncated commits, the merge and the merged pull request when DEMO-2 development is read', async () => {
    // Arrange
    const issueId = '10002';

    // Act
    const development = await tracker.development(issueId);

    // Assert
    expect(development.commits.map((c) => c.id)).toEqual([C.c6, C.c4]);
    expect(development.commits.every((c) => !c.filesComplete && c.files.length === 10)).toBe(true);
    expect(development.commits[0]?.merge).toBe(true);
    expect(development.commits[0]?.repo).toMatchObject({ projectKey: 'DOC', slug: 'documents' });
    expect(development.pullRequests).toEqual([expect.objectContaining({ number: 1, status: 'MERGED', sourceBranch: 'feature/DEMO-2-def' })]);
    expect(development.branches).toEqual(['feature/DEMO-2-def']);
    expect(development.problems).toEqual([]);
  });

  it('should list complete commits and the open pull request when DEMO-3 development is read', async () => {
    // Arrange
    const issueId = '10003';

    // Act
    const development = await tracker.development(issueId);

    // Assert
    expect(development.commits.map((c) => c.id)).toEqual([C.c7, C.c5]);
    expect(development.commits.every((c) => c.filesComplete)).toBe(true);
    expect(development.pullRequests.map((pr) => `${pr.number}:${pr.status}`)).toEqual(['2:OPEN']);
  });

  it('should name the user and the version when the connection is checked', async () => {
    // Arrange
    const expected = { user: 'Alex Doe', version: '9.12.0' };

    // Act
    const result = await tracker.check();

    // Assert
    expect(result).toEqual(expected);
  });

  it('should throw E-TRK-400 when the query names an unknown field', async () => {
    // Arrange
    const jql = 'badfield = 1';

    // Act
    const error = await failure(collect(tracker.search(jql)));

    // Assert
    expect(error.code).toBe('E-TRK-400');
    expect(error.detail).toContain('badfield');
  });

  it('should throw E-TRK-404 when the issue does not exist', async () => {
    // Arrange
    const key = 'DEMO-99';

    // Act
    const error = await failure(tracker.finding(key));

    // Assert
    expect(error.code).toBe('E-TRK-404');
  });
});

describe('JiraDataCenter failures', () => {
  it('should throw E-TRK-401 when the token is wrong', async () => {
    await withRemote({}, async (remote) => {
      // Arrange
      const tracker = trackerFor(remote, 'wrong-token');

      // Act
      const error = await failure(collect(tracker.search('project = DEMO')));

      // Assert
      expect(error.code).toBe('E-TRK-401');
      expect(error.detail).toContain('not authenticated');
    });
  });

  it('should retry once then throw E-TRK-500 when the server is unavailable', async () => {
    await withRemote({ fail: { search: 503 } }, async (remote) => {
      // Arrange
      const tracker = trackerFor(remote);

      // Act
      const error = await failure(collect(tracker.search('project = DEMO')));

      // Assert
      expect(error.code).toBe('E-TRK-500');
      expect(remote.requests.filter((r) => r.route === 'search')).toHaveLength(2);
    });
  });

  it('should throw E-TRK-500 without a retry when the server reports an internal error', async () => {
    await withRemote({ fail: { issue: 500 } }, async (remote) => {
      // Arrange
      const tracker = trackerFor(remote);

      // Act
      const error = await failure(tracker.finding('DEMO-1'));

      // Assert
      expect(error.code).toBe('E-TRK-500');
      expect(remote.requests.filter((r) => r.route === 'issue')).toHaveLength(1);
    });
  });

  it('should keep the embedded changes and warn how many are missing when the changelog cannot be paged', async () => {
    await withRemote({ fail: { changelog: 404 } }, async (remote) => {
      // Arrange
      const tracker = trackerFor(remote);

      // Act
      const activities = await tracker.activities('DEMO-1');

      // Assert
      expect(activities.filter((a) => a.kind === 'change')).toHaveLength(2);
      const warning = records.find((r) => r.event === 'activities.changelog_incomplete');
      expect(warning?.fields).toMatchObject({ received: 2, total: 4, missing: 2 });
    });
  });

  it('should keep the commits and record a problem when only the pull request call fails', async () => {
    await withRemote({ fail: { 'dev-status:pullrequest': 500 } }, async (remote) => {
      // Arrange
      const tracker = trackerFor(remote);

      // Act
      const development = await tracker.development('10002');

      // Assert
      expect(development.commits).toHaveLength(2);
      expect(development.pullRequests).toEqual([]);
      expect(development.problems).toHaveLength(1);
      expect(development.problems[0]).toContain('pullrequest');
      expect(records.some((r) => r.event === 'development.partial' && r.code === 'E-TRK-500')).toBe(true);
    });
  });

  it('should throw E-TRK-DEV when every development call fails', async () => {
    await withRemote({ fail: { 'dev-status': 500 } }, async (remote) => {
      // Arrange
      const tracker = trackerFor(remote);

      // Act
      const error = await failure(tracker.development('10001'));

      // Assert
      expect(error.code).toBe('E-TRK-DEV');
      expect(error.detail).toContain('stash/repository');
      expect(error.cause).toBeInstanceOf(AppError);
    });
  });
});
