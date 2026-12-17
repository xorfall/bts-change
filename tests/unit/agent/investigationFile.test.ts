/** The latest investigation on disk. */

import { mkdtempSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { JsonInvestigationFile } from '../../../src/core/infrastructure/investigationFile.ts';

let dir: string;
beforeEach(() => { dir = mkdtempSync(path.join(os.tmpdir(), 'bts-inv-')); });
afterEach(() => rmSync(dir, { recursive: true, force: true }));

describe('JsonInvestigationFile', () => {
  it('should give back what was written last, and nothing after clearing', () => {
    const file = new JsonInvestigationFile(path.join(dir, 'investigation.json'));
    expect(file.read()).toBeNull();
    file.write({ a: 1 });
    file.write({ a: 'ğ' });
    expect(file.read()).toEqual({ a: 'ğ' });
    expect(readdirSync(dir)).toEqual(['investigation.json']);
    file.clear();
    expect(file.read()).toBeNull();
  });

  it('should start empty when the file is damaged or cannot be written', () => {
    writeFileSync(path.join(dir, 'investigation.json'), '{"a":');
    expect(new JsonInvestigationFile(path.join(dir, 'investigation.json')).read()).toBeNull();
    expect(() => new JsonInvestigationFile(path.join(dir, 'missing', 'x.json')).write({})).not.toThrow();
  });
});
