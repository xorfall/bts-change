/** Reading an agent's reply: only what was asked, only the candidates, whatever surrounds it. */

import { describe, expect, it } from 'vitest';
import { readAgentAnswers } from '../../../src/core/domain/agentAnswer.ts';

const questions = [{ change: 3, candidates: ['AI-63', 'AI-68'] }, { change: 4, candidates: ['AI-63', 'ABC AI-7'] }];

describe('readAgentAnswers', () => {
  it('should take the last object of a change when prose, a fence, a draft and a list surround it', () => {
    // Arrange
    const text = 'Draft {"change":3,"items":["AI-63"],"confidence":"low","why":"a {brace} \\"quote\\""}\n```json\n{ "answers": [{"change":3,"items":["ai-68"],"confidence":"High","why":"It\\nnames  it."},{"change":"4","items":[],"confidence":"low","why":""}] }\n```\nDone.';
    // Act
    const result = readAgentAnswers(text, questions);
    // Assert
    expect(result.problems).toEqual([]);
    expect(result.answers).toEqual([
      { change: 3, items: ['AI-68'], confidence: 'high', why: 'It names it.' },
      { change: 4, items: [], confidence: 'low', why: '' },
    ]);
  });

  it('should take what is complete while the rest is still being written', () => {
    const text = '{"change":3,"items":["AI-63"],"confidence":"high","why":"Yes."}\n{"change":4,"items":["AI-6';
    expect(readAgentAnswers(text, questions).answers.map((a) => a.change)).toEqual([3]);
  });

  it('should refuse an item that is no candidate and a change that was not asked', () => {
    // Act
    const result = readAgentAnswers('{"answers":[{"change":3,"items":["AI-99"]},{"change":8,"items":["AI-63"]},{"change":4,"items":["ABC AI-7"],"confidence":"sure"}]}', questions);
    // Assert
    expect(result.answers).toEqual([{ change: 4, items: ['ABC AI-7'], confidence: 'low', why: '' }]);
    expect(result.problems).toEqual([
      'Change 3: AI-99 is not one of its candidates (candidates: AI-63, AI-68).', 'Change 8 was not asked about.', 'No usable answer for: 3.',
    ]);
  });

  it('should say so when there is no answers object or it is cut off', () => {
    expect(readAgentAnswers('I think it is AI-63.', questions).problems).toEqual(['The reply held no JSON object with "change".']);
    expect(readAgentAnswers('{"answers":[{"change":3', questions).answers).toEqual([]);
  });
});
