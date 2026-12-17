import { describe, expect, it } from 'vitest';
import { DEFAULT_MESSAGE_PATTERN, messageMatcher } from '../../../src/core/domain/messagePattern.ts';

const match = (template: string, message: string) => messageMatcher(template, 'AI-')?.(message) ?? null;

describe('messageMatcher', () => {
  it('should read the key and every item when the message follows the default pattern', () => {
    expect(match(DEFAULT_MESSAGE_PATTERN, 'DEMO16-512 [AI-63, AI-68] Fix the table')).toEqual({ key: 'DEMO16-512', items: [63, 68] });
    expect(match(DEFAULT_MESSAGE_PATTERN, 'demo16-512[ ai-63 ]: fix')).toEqual({ key: 'DEMO16-512', items: [63] });
    expect(match(DEFAULT_MESSAGE_PATTERN, 'Merge: DEMO16-9  [AI-63, 68]')).toEqual({ key: 'DEMO16-9', items: [63, 68] });
  });

  it('should not match when the items are not where the pattern wants them', () => {
    expect(match(DEFAULT_MESSAGE_PATTERN, 'DEMO16-512 AI-63 fix')).toBeNull();
    expect(match(DEFAULT_MESSAGE_PATTERN, 'DEMO16-512 [wip] fix')).toBeNull();
  });

  it('should be a plain text search when the template has no placeholder', () => {
    expect(match('life cycle (table)', 'Update the LIFE  cycle (table) rows')).toEqual({ key: null, items: null });
    expect(match('review*table', 'Review notes for the table')).toEqual({ key: null, items: null });
  });

  it('should be no filter when the template is empty', () => {
    expect(messageMatcher('  ', 'AI-')).toBeNull();
  });
});
