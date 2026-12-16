import { describe, expect, it } from 'vitest';
import { readTrackedChanges, redlineDocx } from '../../../src/core/infrastructure/docx/index.ts';
import { buildDocx, partNames, type BlockSpec, type ParaSpec, type RunSpec, type TableSpec } from './docxBuilder.ts';
import { viewTexts } from './revisionView.ts';

/** Small deterministic PRNG (mulberry32) so every run tests the same pairs. */
const prng = (seed: number): (() => number) => {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
};

const WORDS = [
  'system', 'shall', 'record', 'every', 'change', 'within', 'limit', 'value', 'report', 'daily',
  'çalışma', 'güncelleme', 'öngörü', 'şube', 'ığdır', 'İzmir', 'değer', 'sınır', 'kayıt', 'üretim',
  'the', 'a', 'of', 'and', '10', '25', 'v2', 'module_a',
];

interface Gen {
  readonly next: () => number;
  int(max: number): number;
  pick<T>(list: readonly T[]): T;
  chance(p: number): boolean;
}

const gen = (seed: number): Gen => {
  const next = prng(seed);
  return {
    next,
    int: (max) => Math.floor(next() * max),
    pick: (list) => list[Math.floor(next() * list.length)] as never,
    chance: (p) => next() < p,
  };
};

type Para = { kind: 'p'; heading?: 1 | 2; runs: { text: string; bold?: boolean; italic?: boolean; tab?: boolean; drawing?: string; footnote?: string }[] };
type Table = { kind: 't'; rows: string[][] };
type Block = Para | Table;

const sentence = (g: Gen, min = 2, max = 9): string => Array.from({ length: min + g.int(max - min + 1) }, () => g.pick(WORDS)).join(' ');

const randomPara = (g: Gen): Para => {
  if (g.chance(0.08)) return { kind: 'p', runs: [] };
  if (g.chance(0.15)) return { kind: 'p', heading: g.chance(0.5) ? 1 : 2, runs: [{ text: sentence(g, 1, 3) }] };
  const runs: Para['runs'] = Array.from({ length: 1 + g.int(3) }, (_, i) => ({ text: `${i ? ' ' : ''}${sentence(g)}`, bold: g.chance(0.25), italic: g.chance(0.15) }));
  if (g.chance(0.15)) runs.splice(g.int(runs.length + 1), 0, { text: 'x', tab: true });
  if (g.chance(0.1)) runs.splice(g.int(runs.length + 1), 0, { text: ' ', drawing: g.pick(['logo', 'chart', 'photo']) });
  if (g.chance(0.1)) runs.splice(g.int(runs.length + 1), 0, { text: '', footnote: sentence(g, 2, 6) });
  return { kind: 'p', runs };
};

const randomTable = (g: Gen): Table => {
  const cols = 2 + g.int(2);
  return { kind: 't', rows: Array.from({ length: 2 + g.int(3) }, () => Array.from({ length: cols }, () => sentence(g, 1, 4))) };
};

const randomDoc = (g: Gen): Block[] => {
  const blocks: Block[] = Array.from({ length: 3 + g.int(16) }, () => (g.chance(0.12) ? randomTable(g) : randomPara(g)));
  blocks.push({ kind: 'p', runs: [{ text: sentence(g) }] });
  return blocks;
};

const clone = (blocks: Block[]): Block[] => JSON.parse(JSON.stringify(blocks)) as Block[];

const mutateWords = (g: Gen, text: string): string => {
  const words = text.split(' ');
  const op = g.int(3);
  const at = g.int(words.length);
  if (op === 0) words[at] = g.pick(WORDS);
  else if (op === 1) words.splice(at, 0, g.pick(WORDS));
  else if (words.length > 1) words.splice(at, 1);
  return words.join(' ');
};

const mutate = (g: Gen, base: Block[]): Block[] => {
  const head = clone(base);
  const operations = 1 + g.int(8);
  for (let n = 0; n < operations; n++) {
    const op = g.int(7);
    const at = g.int(head.length);
    const block = head[at];
    if (op === 0 && block?.kind === 'p' && block.runs.length) {
      const run = block.runs[g.int(block.runs.length)];
      if (run?.footnote) run.footnote = mutateWords(g, run.footnote);
      else if (run) run.text = mutateWords(g, run.text);
    } else if (op === 1) {
      head.splice(at, 0, randomPara(g));
    } else if (op === 2 && head.length > 2) {
      head.splice(at, 1);
    } else if (op === 3 && block?.kind === 'p' && block.runs.length) {
      const run = block.runs[g.int(block.runs.length)];
      if (run && run.drawing && g.chance(0.5)) run.drawing = run.drawing === 'logo' ? 'chart' : 'logo';
      else if (run) run.bold = !run.bold;
    } else if (op === 4 && block?.kind === 't') {
      const row = block.rows[g.int(block.rows.length)];
      if (row) row[g.int(row.length)] = mutateWords(g, row[0] ?? 'x');
    } else if (op === 5 && block?.kind === 't') {
      const width = block.rows[0]?.length ?? 2;
      block.rows.splice(g.int(block.rows.length + 1), 0, Array.from({ length: width }, () => sentence(g, 1, 3)));
    } else if (op === 6 && block?.kind === 't' && block.rows.length > 1) {
      block.rows.splice(g.int(block.rows.length), 1);
    }
  }
  // Word always ends a body with a paragraph (a table is never last).
  if (head[head.length - 1]?.kind !== 'p') head.push({ kind: 'p', runs: [{ text: sentence(g) }] });
  return head;
};

const toSpec = (blocks: Block[]): BlockSpec[] =>
  blocks.map((b): BlockSpec => {
    if (b.kind === 't') return { table: b.rows } satisfies TableSpec;
    const runs: RunSpec[] = b.runs.map((r) => ({ text: r.text, bold: r.bold ?? false, italic: r.italic ?? false, tab: r.tab ?? false, ...(r.drawing ? { drawing: r.drawing } : {}), ...(r.footnote ? { footnote: r.footnote } : {}) }));
    return (b.heading ? { heading: b.heading, runs } : { runs }) satisfies ParaSpec;
  });

describe('OpenXmlRedlineEngine round trip', () => {
  const seeds = Array.from({ length: 150 }, (_, i) => 1000 + i * 7919);

  it.each(seeds)('should give the head on accept-all and the base on reject-all when pair %i is compared', async (seed) => {
    // Arrange
    const g = gen(seed);
    const baseBlocks = randomDoc(g);
    const headBlocks = mutate(g, baseBlocks);
    const baseBytes = await buildDocx({ body: toSpec(baseBlocks), rsid: '0011AA22' });
    const headBytes = await buildDocx({ body: toSpec(headBlocks), rsid: '0033BB44' });
    const baseTexts = await viewTexts(baseBytes, 'accept');
    const headTexts = await viewTexts(headBytes, 'accept');

    // Act
    const { bytes } = await redlineDocx(baseBytes, headBytes, { author: 'Tester', date: new Date('2026-12-16T00:00:00Z') });
    const items = await readTrackedChanges(bytes);

    // Assert
    expect(await viewTexts(bytes, 'accept')).toEqual(headTexts);
    expect(await viewTexts(bytes, 'reject')).toEqual(baseTexts);
    const noteTexts = async (bytes: Uint8Array, mode: 'accept' | 'reject'): Promise<string[]> =>
      (await partNames(bytes)).includes('word/footnotes.xml') ? (await viewTexts(bytes, mode, 'word/footnotes.xml')).filter(Boolean).sort() : [];
    const baseNotes = await noteTexts(baseBytes, 'accept');
    const headNotes = await noteTexts(headBytes, 'accept');
    expect(await noteTexts(bytes, 'accept')).toEqual(headNotes);
    expect(await noteTexts(bytes, 'reject')).toEqual(baseNotes);
    for (const item of items) {
      const [before, after] = item.container === 'footnote' ? [baseNotes, headNotes] : [baseTexts, headTexts];
      if (item.kind === 'inserted') {
        expect(item.before).toBe('');
        expect(after).toContain(item.after);
      } else if (item.kind === 'deleted') {
        expect(item.after).toBe('');
        expect(before).toContain(item.before);
      } else {
        expect(before).toContain(item.before);
        expect(after).toContain(item.after);
      }
      expect(item.authors).toEqual(['Tester']);
    }
    if (JSON.stringify(toSpec(baseBlocks)) === JSON.stringify(toSpec(headBlocks))) expect(items).toEqual([]);
    else expect(items.length).toBeGreaterThan(0);
  });

  it('should report each edited paragraph with its before and after text when a long paragraph changes one word', async () => {
    // Arrange
    const base = ['Alpha paragraph stays as it is.', 'The device records every value within the daily limit.', 'Omega paragraph stays too.'];
    const head = ['Alpha paragraph stays as it is.', 'The device records every value within the weekly limit.', 'Omega paragraph stays too.'];

    // Act
    const { bytes } = await redlineDocx(await buildDocx({ body: base }), await buildDocx({ body: head }), { author: 'Tester', date: new Date(0) });
    const items = await readTrackedChanges(bytes);

    // Assert
    expect(items.map((i) => [i.kind, i.before, i.after])).toEqual([['modified', base[1], head[1]]]);
  });
});
