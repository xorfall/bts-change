import JSZip from 'jszip';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { AppError } from '../../src/core/errors.ts';
import type { RepoRef } from '../../src/core/domain/models.ts';
import { HttpClient } from '../../src/core/infrastructure/http/httpClient.ts';
import { NodeTransport } from '../../src/core/infrastructure/http/transport.ts';
import { BitbucketServer } from '../../src/core/infrastructure/codehost/index.ts';
import { startFakeRemote, type FakeRemote, type FakeRemoteOptions } from '../../tools/fake-remote/server.ts';
import { C } from '../../tools/fake-remote/data.ts';

const hostFor = (remote: FakeRemote, token = 'demo-token'): BitbucketServer =>
  new BitbucketServer(new HttpClient({
    baseUrl: remote.bitbucketUrl, auth: { kind: 'bearer', token }, transport: new NodeTransport(), component: 'host',
    codePrefix: 'HOST', retries: 1, backoffMs: 0, sleep: async () => {},
  }));

const repoOf = (remote: FakeRemote, projectKey: string, slug: string): RepoRef =>
  ({ projectKey, slug, name: slug, url: `${remote.bitbucketUrl}/projects/${projectKey}/repos/${slug}` });

const failure = async (work: Promise<unknown>): Promise<AppError> => {
  try {
    await work;
  } catch (error) {
    if (error instanceof AppError) return error;
    throw error;
  }
  throw new Error('expected an AppError');
};

const withRemote = async <T>(options: FakeRemoteOptions, fn: (remote: FakeRemote) => Promise<T>): Promise<T> => {
  const remote = await startFakeRemote({ port: 0, ...options });
  try {
    return await fn(remote);
  } finally {
    await remote.close();
  }
};

const documentText = async (bytes: Uint8Array | null): Promise<string> => {
  if (!bytes) throw new Error('no bytes');
  const zip = await JSZip.loadAsync(bytes);
  return (await zip.file('word/document.xml')?.async('string')) ?? '';
};

describe('BitbucketServer against the fake remote', () => {
  let remote: FakeRemote;
  let host: BitbucketServer;
  let documents: RepoRef;

  beforeAll(async () => {
    remote = await startFakeRemote({ port: 0 });
    host = hostFor(remote);
    documents = repoOf(remote, 'DOC', 'documents');
  });

  afterAll(async () => {
    await remote.close();
  });

  it('should read both parents when the merge commit is read', async () => {
    // Arrange
    const id = C.c6;

    // Act
    const commit = await host.commit(documents, id);

    // Assert
    expect(commit).toMatchObject({
      id, parents: [C.c3, C.c4], merge: true, author: 'Sam Roe', timestamp: '2026-11-12T15:00:00.000Z',
      files: [], filesComplete: false, url: `${remote.bitbucketUrl}/projects/DOC/repos/documents/commits/${id}`,
    });
  });

  it('should page through every changed file when a commit changed more than a page', async () => {
    // Arrange
    const before = remote.requests.length;

    // Act
    const changes = await host.changes(documents, C.c4);

    // Assert
    expect(changes).toHaveLength(12);
    expect(changes[0]).toEqual({ path: 'docs/DEF.docx', changeType: 'ADD', srcPath: null });
    expect(remote.requests.slice(before).filter((r) => r.route === 'bb-changes')).toHaveLength(3);
  });

  it('should give different document versions when the file is read at two commits', async () => {
    // Arrange
    const path = 'docs/ABC.docx';

    // Act
    const base = await documentText(await host.fileAt(documents, path, C.c0));
    const head = await documentText(await host.fileAt(documents, path, C.c3));

    // Assert
    expect(base).toContain('Note: this paragraph describes an obsolete practice');
    expect(head).not.toContain('Note: this paragraph describes an obsolete practice');
    expect(head).toContain('2.3 Records');
    expect(head).toContain('üç iş günü');
  });

  it('should return null when the file does not exist at that commit', async () => {
    // Arrange
    const path = 'docs/DEF.docx';

    // Act
    const bytes = await host.fileAt(documents, path, C.c3);

    // Assert
    expect(bytes).toBeNull();
  });

  it('should find the foreign commit when the commits touching a document are listed', async () => {
    // Arrange
    const path = 'docs/ABC.docx';

    // Act
    const ids = await host.commitsTouching(documents, path, C.c0, C.c3);

    // Assert
    expect(ids).toEqual([C.c3, C.c2, C.c1]);
  });

  it('should list every commit since the start when no since is given', async () => {
    // Arrange
    const path = 'docs/ABC.docx';
    const before = remote.requests.length;

    // Act
    const ids = await host.commitsTouching(documents, path, null, 'main');

    // Assert
    expect(ids).toEqual([C.c3, C.c2, C.c1, C.c0]);
    const sent = remote.requests.slice(before).filter((r) => r.route === 'bb-commits');
    expect(sent.length).toBeGreaterThan(0);
    expect(sent.every((r) => !r.path.includes('since='))).toBe(true);
  });

  it('should list pull request commits newest first when a pull request is read', async () => {
    // Arrange
    const number = 2;

    // Act
    const commits = await host.pullRequestCommits(documents, number);

    // Assert
    expect(commits.map((c) => c.id)).toEqual([C.c7, C.c5]);
    expect(commits[0]?.parents).toEqual([C.c5]);
  });

  it('should read what a pull request says, and an empty description as empty', async () => {
    // Act / Assert
    expect(await host.pullRequestText(documents, 2)).toEqual({ title: 'DEMO-3 Update the GHI guide', description: 'AI-7: the table names every input.\nAI-8: the steps are numbered.' });
    expect((await host.pullRequestText(documents, 1)).description).toBe('');
  });

  it('should read a personal repository when its project key starts with a tilde', async () => {
    // Arrange
    const notes = repoOf(remote, '~ADOE', 'notes');

    // Act
    const commit = await host.commit(notes, C.p0);
    const changes = await host.changes(notes, C.p0);

    // Assert
    expect(commit.url).toBe(`${remote.bitbucketUrl}/users/adoe/repos/notes/commits/${C.p0}`);
    expect(changes).toEqual([{ path: 'notes/todo.txt', changeType: 'ADD', srcPath: null }]);
  });

  it('should name the version and the user when the connection is checked', async () => {
    // Arrange
    const expected = { version: '8.19.0', user: 'adoe' };

    // Act
    const result = await host.check();

    // Assert
    expect(result).toEqual(expected);
  });

  it('should throw E-HOST-404 when the commit does not exist', async () => {
    // Arrange
    const id = 'f'.repeat(40);

    // Act
    const error = await failure(host.commit(documents, id));

    // Assert
    expect(error.code).toBe('E-HOST-404');
  });
});

describe('BitbucketServer failures', () => {
  it('should throw E-HOST-401 when the token is wrong', async () => {
    await withRemote({}, async (remote) => {
      // Arrange
      const host = hostFor(remote, 'wrong-token');

      // Act
      const error = await failure(host.check());

      // Assert
      expect(error.code).toBe('E-HOST-401');
      expect(error.detail).toContain('Authentication failed');
    });
  });

  it('should retry once then throw E-HOST-500 when the server is unavailable', async () => {
    await withRemote({ fail: { 'bb-raw': 503 } }, async (remote) => {
      // Arrange
      const host = hostFor(remote);

      // Act
      const error = await failure(host.fileAt(repoOf(remote, 'DOC', 'documents'), 'docs/ABC.docx', C.c1));

      // Assert
      expect(error.code).toBe('E-HOST-500');
      expect(remote.requests.filter((r) => r.route === 'bb-raw')).toHaveLength(2);
    });
  });
});
