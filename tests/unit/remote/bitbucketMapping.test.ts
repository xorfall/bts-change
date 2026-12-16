import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import { AppError } from '../../../src/core/errors.ts';
import type { RepoRef } from '../../../src/core/domain/models.ts';
import {
  bitbucketTime,
  changeTypeOf,
  encodeFilePath,
  mapChange,
  mapCommit,
  readPage,
  repoApiPath,
  repoWebPath,
} from '../../../src/core/infrastructure/codehost/bitbucketMapping.ts';

const fixture = (name: string): Record<string, unknown> =>
  JSON.parse(readFileSync(new URL(`../../fixtures/remote/${name}`, import.meta.url), 'utf8')) as Record<string, unknown>;

const BASE = 'https://code.example.test';
const DOCUMENTS: RepoRef = { projectKey: 'DOC', slug: 'documents', name: 'Documents', url: `${BASE}/projects/DOC/repos/documents` };
const NOTES: RepoRef = { projectKey: '~ADOE', slug: 'notes', name: 'notes', url: `${BASE}/users/adoe/repos/notes` };

const thrown = (fn: () => unknown): AppError => {
  try {
    fn();
  } catch (error) {
    if (error instanceof AppError) return error;
    throw error;
  }
  throw new Error('expected an AppError');
};

describe('mapCommit', () => {
  it('should read parents, author and epoch time when a merge commit is read', () => {
    // Arrange
    const raw = fixture('bitbucket-commit.json');

    // Act
    const commit = mapCommit(raw, DOCUMENTS, BASE);

    // Assert
    expect(commit).toEqual({
      repo: DOCUMENTS,
      id: 'd1b2c3d4e5f60718293a4b5c6d7e8f9012345678',
      displayId: 'd1b2c3d4e5f',
      message: 'Merge pull request #1 in DOC/documents from feature/DEMO-2-def to main',
      author: 'Sam Roe',
      timestamp: '2026-12-01T07:00:00.000Z',
      files: [],
      filesComplete: false,
      parents: ['e1b2c3d4e5f60718293a4b5c6d7e8f9012345678', 'f1b2c3d4e5f60718293a4b5c6d7e8f9012345678'],
      merge: true,
      url: `${BASE}/projects/DOC/repos/documents/commits/d1b2c3d4e5f60718293a4b5c6d7e8f9012345678`,
    });
  });

  it('should link the users web path when the repository is personal', () => {
    // Arrange
    const raw = { ...fixture('bitbucket-commit.json'), author: { name: 'adoe' }, parents: [] };

    // Act
    const commit = mapCommit(raw, NOTES, BASE);

    // Assert
    expect(commit.url).toBe(`${BASE}/users/adoe/repos/notes/commits/d1b2c3d4e5f60718293a4b5c6d7e8f9012345678`);
    expect(commit.author).toBe('adoe');
    expect(commit.merge).toBe(false);
  });

  it('should throw E-HOST-FMT naming the field when parents are missing', () => {
    // Arrange
    const raw = { id: 'abc', authorTimestamp: 1 };

    // Act
    const error = thrown(() => mapCommit(raw, DOCUMENTS, BASE));

    // Assert
    expect(error.code).toBe('E-HOST-FMT');
    expect(error.detail).toContain('commit.parents');
  });
});

describe('mapChange', () => {
  it('should read paths, source paths and change types when a changes page is read', () => {
    // Arrange
    const page = readPage(fixture('bitbucket-changes.json'), 'changes');

    // Act
    const changes = page.values.map((value) => mapChange(value));

    // Assert
    expect(changes).toEqual([
      { path: 'docs/ABC.docx', changeType: 'MODIFY', srcPath: null },
      { path: 'docs/NEW.docx', changeType: 'MOVE', srcPath: 'docs/OLD.docx' },
      { path: 'docs/GONE.docx', changeType: 'DELETE', srcPath: null },
      { path: 'docs/ODD.bin', changeType: 'UNKNOWN', srcPath: null },
    ]);
    expect(page.nextPageStart).toBe(4);
  });

  it('should throw E-HOST-FMT naming the path field when a change has no path string', () => {
    // Arrange
    const raw = { path: { name: 'x' }, type: 'ADD' };

    // Act
    const error = thrown(() => mapChange(raw, 'changes.values[3]'));

    // Assert
    expect(error.code).toBe('E-HOST-FMT');
    expect(error.detail).toContain('changes.values[3].path.toString');
  });
});

describe('readPage', () => {
  it('should end paging when the page says it is the last', () => {
    // Arrange
    const raw = { values: [1], isLastPage: true, nextPageStart: 9 };

    // Act
    const page = readPage(raw, 'commits');

    // Assert
    expect(page.nextPageStart).toBeNull();
  });

  it('should throw E-HOST-FMT when a page is not the last and has no next start', () => {
    // Arrange
    const raw = { values: [1], isLastPage: false };

    // Act
    const error = thrown(() => readPage(raw, 'commits'));

    // Assert
    expect(error.code).toBe('E-HOST-FMT');
    expect(error.detail).toContain('commits.nextPageStart');
  });
});

describe('paths', () => {
  it('should keep a personal project key as it is when the API path is built', () => {
    // Arrange
    const repo = NOTES;

    // Act
    const path = repoApiPath(repo);

    // Assert
    expect(path).toBe('/rest/api/1.0/projects/~ADOE/repos/notes');
    expect(repoWebPath(repo)).toBe('/users/adoe/repos/notes');
  });

  it('should escape each segment and keep the slashes when a file path is encoded', () => {
    // Arrange
    const path = 'docs/Çalışma planı #2/ABC v1.docx';

    // Act
    const encoded = encodeFilePath(path);

    // Assert
    expect(encoded).toBe('docs/%C3%87al%C4%B1%C5%9Fma%20plan%C4%B1%20%232/ABC%20v1.docx');
  });

  it('should map known types and fall back to UNKNOWN when change types are read', () => {
    // Arrange
    const types = ['ADD', 'COPY', 'MOVE', 'RENAME', 3];

    // Act
    const mapped = types.map(changeTypeOf);

    // Assert
    expect(mapped).toEqual(['ADD', 'COPY', 'MOVE', 'UNKNOWN', 'UNKNOWN']);
  });

  it('should throw E-HOST-FMT when a time is not epoch milliseconds', () => {
    // Arrange
    const value = '2026-12-01';

    // Act
    const error = thrown(() => bitbucketTime(value, 'commit.authorTimestamp'));

    // Assert
    expect(error.code).toBe('E-HOST-FMT');
  });
});
