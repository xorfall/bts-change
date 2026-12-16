import { describe, expect, it } from 'vitest';
import { itemsIn, linksInMessage, parseCodeHostUrl } from '../../../src/core/domain/messageLinks.ts';

const BASE = 'https://code.example.test:8443';
const SHA = '0123456789abcdef0123456789abcdef01234567';

describe('parseCodeHostUrl', () => {
  it('should read commit, pull request and branch links of the code host', () => {
    // Arrange / Act / Assert
    expect(parseCodeHostUrl(`${BASE}/projects/doc/repos/documents/commits/${SHA}`, BASE)).toMatchObject({ kind: 'commit', projectKey: 'DOC', slug: 'documents', commitId: SHA });
    expect(parseCodeHostUrl(`${BASE}/projects/DOC/repos/documents/pull-requests/12/overview`, BASE)).toMatchObject({ kind: 'pull_request', prNumber: 12 });
    expect(parseCodeHostUrl(`${BASE}/projects/DOC/repos/documents/browse/docs/A.docx?at=refs%2Fheads%2Ffeature%2Fx`, BASE)).toMatchObject({ kind: 'branch', branch: 'feature/x' });
    expect(parseCodeHostUrl(`${BASE}/projects/DOC/repos/documents/browse?at=${SHA.slice(0, 12)}`, BASE)).toMatchObject({ kind: 'commit', commitId: SHA.slice(0, 12) });
    expect(parseCodeHostUrl(`${BASE}/projects/DOC/repos/documents/compare/commits?sourceBranch=refs%2Fheads%2Fdev&targetBranch=refs%2Fheads%2Fmain`, BASE)).toMatchObject({ kind: 'branch', branch: 'dev' });
    expect(parseCodeHostUrl(`${BASE}/users/jdoe/repos/notes/commits/${SHA}`, BASE)).toMatchObject({ projectKey: '~JDOE', slug: 'notes' });
    expect(parseCodeHostUrl(`${BASE}/rest/api/1.0/projects/DOC/repos/documents/commits/${SHA}`, BASE)).toMatchObject({ kind: 'commit' });
  });

  it('should ignore links of other hosts, other ports and pages that name no commit', () => {
    // Arrange / Act / Assert
    expect(parseCodeHostUrl(`https://other.test:8443/projects/DOC/repos/documents/commits/${SHA}`, BASE)).toBeNull();
    expect(parseCodeHostUrl(`https://code.example.test/projects/DOC/repos/documents/commits/${SHA}`, BASE)).toBeNull();
    expect(parseCodeHostUrl(`${BASE}/projects/DOC/repos/documents/browse`, BASE)).toBeNull();
    expect(parseCodeHostUrl(`${BASE}/plugins/servlet/x`, BASE)).toBeNull();
  });

  it('should honour a context path in the base URL', () => {
    // Arrange / Act / Assert
    expect(parseCodeHostUrl(`https://host.test/bitbucket/projects/DOC/repos/d/commits/${SHA}`, 'https://HOST.test/bitbucket/')).toMatchObject({ kind: 'commit' });
    expect(parseCodeHostUrl(`https://host.test/other/projects/DOC/repos/d/commits/${SHA}`, 'https://host.test/bitbucket')).toBeNull();
  });
});

describe('linksInMessage', () => {
  it('should read wiki links and plain links with the item numbers of their line', () => {
    // Arrange
    const text = `Genel not AI-3.\nAI-12, 13 için düzeltme: ${BASE}/projects/DOC/repos/documents/commits/${SHA}.\n[PR for AI-7|${BASE}/projects/DOC/repos/documents/pull-requests/4]`;
    // Act
    const links = linksInMessage(text, BASE, 'AI-');
    // Assert
    expect(links.map((l) => [l.kind, l.items, l.itemsOnLine])).toEqual([['commit', [12, 13], true], ['pull_request', [7], true]]);
    expect(links[0]?.context).toBe('AI-12, 13 için düzeltme:');
    expect(links[1]?.context).toBe('PR for AI-7');
  });

  it('should take the message\'s item numbers when the link\'s line names none', () => {
    // Arrange
    const text = `Bu yorum AI-9 hakkında.\n${BASE}/projects/DOC/repos/documents/commits/${SHA}`;
    // Act / Assert
    expect(linksInMessage(text, BASE, 'AI-')[0]).toMatchObject({ items: [9], itemsOnLine: false });
  });

  it('should list a link once when it is written twice', () => {
    // Arrange
    const url = `${BASE}/projects/DOC/repos/documents/commits/${SHA}`;
    // Act / Assert
    expect(linksInMessage(`${url} ve tekrar ${url}`, BASE, 'AI-')).toHaveLength(1);
  });

  it('should read item lists with a repeated prefix', () => {
    // Arrange / Act / Assert
    expect(itemsIn('AI-4, AI-5 ve 6; ai-10', 'AI-')).toEqual([4, 5, 6, 10]);
  });
});
