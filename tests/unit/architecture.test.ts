/**
 * Layer rules (AGENTS.md "Architecture"): fails when an inner layer imports an outer one.
 */

import { readdirSync, readFileSync, statSync } from 'node:fs';
import path from 'node:path';
import { describe, expect, it } from 'vitest';

const root = path.resolve(import.meta.dirname, '..', '..');
const IMPORT = /^\s*(?:import|export)\s[^'"]*?from\s+['"]([^'"]+)['"]|^\s*import\s+['"]([^'"]+)['"]/gm;

const filesIn = (dir: string): string[] => readdirSync(dir).flatMap((name) => {
  const full = path.join(dir, name);
  return statSync(full).isDirectory() ? filesIn(full) : /\.(ts|tsx)$/.test(name) ? [full] : [];
});

const importsOf = (file: string): { spec: string; typeOnly: boolean; target: string | null }[] => {
  const text = readFileSync(file, 'utf8');
  const out: { spec: string; typeOnly: boolean; target: string | null }[] = [];
  for (const match of text.matchAll(IMPORT)) {
    const spec = (match[1] ?? match[2]) as string;
    const typeOnly = /^\s*(import|export)\s+type\s/.test(match[0]);
    out.push({ spec, typeOnly, target: spec.startsWith('.') ? path.relative(root, path.resolve(path.dirname(file), spec)) : null });
  }
  return out;
};

const violations = (dir: string, allowed: (imp: { spec: string; typeOnly: boolean; target: string | null }) => boolean): string[] =>
  filesIn(path.join(root, dir)).flatMap((file) => importsOf(file).filter((imp) => !allowed(imp)).map((imp) => `${path.relative(root, file)} -> ${imp.spec}`));

describe('architecture', () => {
  it('should keep the domain free of I/O, packages and outer layers', () => {
    // Arrange / Act
    const bad = violations('src/core/domain', (imp) => imp.target !== null && imp.target.startsWith('src/core/domain'));
    // Assert
    expect(bad).toEqual([]);
  });

  it('should keep the application layer away from infrastructure and Electron', () => {
    // Arrange / Act
    const bad = violations('src/core/application', (imp) => imp.target === null
      ? !imp.spec.startsWith('electron')
      : !imp.target.startsWith('src/core/infrastructure') && !imp.target.startsWith('src/main') && !imp.target.startsWith('src/renderer'));
    // Assert
    expect(bad).toEqual([]);
  });

  it('should keep the whole core free of Electron', () => {
    // Arrange / Act
    const bad = violations('src/core', (imp) => !imp.spec.startsWith('electron') && !(imp.target ?? '').startsWith('src/main'));
    // Assert
    expect(bad).toEqual([]);
  });

  it('should let the window import only its own files, the shared contract, the pure domain and React', () => {
    // Arrange / Act
    const bad = violations('src/renderer', (imp) => imp.target === null
      ? /^(react|react-dom)(\/|$)/.test(imp.spec)
      : imp.target.startsWith('src/renderer') || imp.target.startsWith('src/shared') || imp.target.startsWith('src/core/domain')
        || (imp.typeOnly && imp.target.startsWith('src/core')));
    // Assert
    expect(bad).toEqual([]);
  });

  it('should keep colour literals out of the window code and app styles', () => {
    // Arrange
    const files = [...filesIn(path.join(root, 'src/renderer')), path.join(root, 'src/renderer/styles/app.css')];
    // Act
    const bad = files.filter((f) => /#[0-9a-fA-F]{3,8}\b|rgba?\(/.test(readFileSync(f, 'utf8').replace(/\/\*[\s\S]*?\*\//g, ''))).map((f) => path.relative(root, f));
    // Assert
    expect(bad).toEqual([]);
  });
});
