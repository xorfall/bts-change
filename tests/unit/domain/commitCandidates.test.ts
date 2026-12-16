import { describe, expect, it } from 'vitest';
import { rankCandidate, rankCandidates, type CandidateFinding } from '../../../src/core/domain/commitCandidates.ts';
import type { Commit } from '../../../src/core/domain/models.ts';

const finding: CandidateFinding = {
  key: 'DEMO-1', docType: 'ABC', items: [12, 13], itemPrefix: 'AI-', created: '2026-11-01T00:00:00.000Z', updated: '2026-11-10T00:00:00.000Z', people: ['Alex Doe'],
};
const commit = (message: string, extra: Partial<Commit> = {}): Commit => ({
  repo: { projectKey: 'DOC', slug: 'documents', name: '', url: '' }, id: message.length.toString(16).padStart(8, '0'), displayId: 'x',
  message, author: 'Sam Roe', timestamp: '2026-11-05T00:00:00.000Z', files: [], filesComplete: false, parents: [], merge: false, url: '', ...extra,
});

describe('rankCandidate', () => {
  it('should rank a commit naming the key highest and say why', () => {
    // Arrange / Act
    const ranked = rankCandidate(commit('DEMO-1: fix AI-12 wording in ABC'), finding, { touchesDocument: true, linkedTo: [] });
    // Assert
    expect(ranked.score).toBe(100 + 40 + 15 + 30 + 10);
    expect(ranked.reasons.map((r) => r.words)).toContain('Message names DEMO-1');
  });

  it('should not read DEMO-10 as DEMO-1 or AI-120 as AI-12', () => {
    // Arrange / Act
    const ranked = rankCandidate(commit('DEMO-10 AI-120'), finding, { touchesDocument: false, linkedTo: [] });
    // Assert
    expect(ranked.reasons.some((r) => r.words.includes('DEMO-1') || r.words.includes('AI-12'))).toBe(false);
  });

  it('should lower commits outside the open period, merges and those linked elsewhere', () => {
    // Arrange / Act
    const ranked = rankCandidate(commit('AI-12', { timestamp: '2025-01-01T00:00:00.000Z', merge: true, author: 'Alex Doe' }), finding, { touchesDocument: false, linkedTo: ['DEMO-7'] });
    // Assert
    expect(ranked.score).toBe(40 + 15 - 20 - 25 - 30);
  });
});

describe('rankCandidates', () => {
  it('should drop commits whose only plus is the period and order the rest by score', () => {
    // Arrange
    const a = rankCandidate(commit('unrelated'), finding, { touchesDocument: false, linkedTo: [] });
    const b = rankCandidate(commit('ABC tweak'), finding, { touchesDocument: false, linkedTo: [] });
    const c = rankCandidate(commit('DEMO-1 done'), finding, { touchesDocument: false, linkedTo: [] });
    // Act / Assert
    expect(rankCandidates([a, b, c]).map((r) => r.commit.message)).toEqual(['DEMO-1 done', 'ABC tweak']);
  });
});
