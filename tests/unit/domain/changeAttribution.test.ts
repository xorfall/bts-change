/** Tying each change of a whole comparison to the commits that made it. */

import { describe, expect, it } from 'vitest';
import { attributeChanges, type ChangeStep } from '../../../src/core/domain/changeAttribution.ts';
import type { ChangeItem } from '../../../src/core/domain/models.ts';

const change = (before: string, after: string, extra: Partial<ChangeItem> = {}): ChangeItem => ({
  seq: 1, kind: before === '' ? 'inserted' : after === '' ? 'deleted' : 'modified', location: '2 Process > 2.1 Inputs', container: 'body', cell: null, before, after,
  segments: [{ op: 'delete', text: before }, { op: 'insert', text: after }], authors: [], note: null, ...extra,
});
const step = (findings: string[], ...items: ChangeItem[]): ChangeStep => ({ commit: `c${findings.join('')}`, findings, items });

describe('attributeChanges', () => {
  it('should name every finding in the chain when several commits changed one paragraph', () => {
    // Arrange
    const steps = [step(['F-1'], change('one', 'two')), step(['F-2'], change('two', 'three')), step(['F-3'], change('three', 'four'))];
    // Act
    const [result] = attributeChanges([change('one', 'four')], steps);
    // Assert
    expect(result).toEqual({ by: 'findings', findings: ['F-1', 'F-2', 'F-3'], commits: ['cF-1', 'cF-2', 'cF-3'] });
  });

  it('should say other work when only a commit of no finding made the change', () => {
    // Arrange
    const steps = [step(['F-1'], change('a', 'b')), step([], change('scope', 'wider scope'))];
    // Act
    const result = attributeChanges([change('a', 'b'), change('scope', 'wider scope')], steps);
    // Assert
    expect(result).toEqual([{ by: 'findings', findings: ['F-1'], commits: ['cF-1'] }, { by: 'other' }]);
  });

  it('should tell equal short texts apart by their cell and section', () => {
    // Arrange
    const at = (cell: string): Partial<ChangeItem> => ({ container: 'table', cell });
    const steps = [step(['F-1'], change('No', 'Yes', at('T1 R1 C2'))), step(['F-2'], change('No', 'Yes', at('T1 R2 C2')))];
    // Act
    const result = attributeChanges([change('No', 'Yes', at('T1 R2 C2')), change('No', 'Yes', { location: '9 Elsewhere' })], steps);
    // Assert
    expect(result).toEqual([{ by: 'findings', findings: ['F-2'], commits: ['cF-2'] }, { by: 'unknown' }]);
  });

  it('should follow a paragraph into a section whose number shifted', () => {
    // Arrange
    const steps = [step(['F-1'], change('old', 'new'))];
    // Act
    const [result] = attributeChanges([change('old', 'new', { location: '3 Process > 3.1 Inputs' })], steps);
    // Assert
    expect(result).toEqual({ by: 'findings', findings: ['F-1'], commits: ['cF-1'] });
  });

  it('should tie by the inserted words when the paragraph was split differently', () => {
    // Arrange
    const part = { ...change('x', 'y'), segments: [{ op: 'insert' as const, text: 'numbered by revision' }] };
    const whole = { ...change('p', 'q'), segments: [{ op: 'insert' as const, text: 'are numbered by revision and dated' }] };
    // Act / Assert
    expect(attributeChanges([whole], [step(['F-1'], part)])).toEqual([{ by: 'findings', findings: ['F-1'], commits: ['cF-1'] }]);
  });
});
