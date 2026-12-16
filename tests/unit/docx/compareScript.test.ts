/**
 * Static checks of the Word compare script (it cannot run on a machine without Word).
 *
 * Word's Documents.Open, SaveAs2, Close and Quit take "VARIANT by reference" parameters that
 * PowerShell's COM binder cannot fill with plain values (seen on a real machine: "Cannot
 * convert the True value of type bool to type Object", 0x80131501). They must go through
 * Invoke-Named (reflection with named arguments).
 */

import { readFileSync } from 'node:fs';
import path from 'node:path';
import { describe, expect, it } from 'vitest';

const script = readFileSync(path.resolve(import.meta.dirname, '../../../src/core/infrastructure/docx/compare-docx.ps1'), 'utf8');
const code = script.replace(/<#[\s\S]*?#>/g, '').split('\n').filter((line) => !line.trim().startsWith('#')).join('\n');

describe('compare-docx.ps1', () => {
  it('should never call a by-reference Word method with plain arguments', () => {
    // Arrange
    const direct = /\.(Open|SaveAs2|SaveAs|Close|Quit)\s*\(/g;
    // Act
    const calls = [...code.matchAll(direct)].map((m) => m[0]);
    // Assert
    expect(calls).toEqual([]);
  });

  it('should open, save, close and quit through named arguments', () => {
    // Arrange / Act / Assert
    for (const method of ['Open', 'SaveAs2', 'Close', 'Quit']) expect(code).toContain(`'${method}'`);
    expect(code).toContain('InvokeMember');
  });

  it('should stay ASCII so Windows PowerShell reads it the same in every code page', () => {
    // Arrange / Act / Assert
    expect(/[^\x00-\x7F]/.test(script)).toBe(false);
  });
});
