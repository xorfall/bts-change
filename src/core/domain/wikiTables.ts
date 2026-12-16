/**
 * Tables inside an issue description written in the tracker's wiki markup:
 *
 *   ||Head 1||Head 2||
 *   |cell 1|cell 2|
 *   |a cell that
 *   continues on the next line|x|
 *
 * Findings carry their content in such a table (one row per audit item), so rows are kept as
 * structured data. Escaped pipes (`\|`) and pipes inside `[link|url]` do not split cells;
 * `{code}` / `{noformat}` blocks are kept whole inside the cell they are in.
 */

import type { WikiTable } from './models.ts';

const splitCells = (line: string, delimiter: string): string[] => {
  const cells: string[] = [];
  let buf = '';
  let linkDepth = 0;
  for (let i = 0; i < line.length; ) {
    if (line.startsWith('\\|', i)) {
      buf += '|';
      i += 2;
      continue;
    }
    const ch = line[i] as string;
    if (ch === '[') linkDepth++;
    else if (ch === ']' && linkDepth) linkDepth--;
    if (linkDepth === 0 && line.startsWith(delimiter, i)) {
      cells.push(buf);
      buf = '';
      i += delimiter.length;
      continue;
    }
    buf += ch;
    i++;
  }
  cells.push(buf);
  // A row starts and ends with the delimiter: drop the empty outer pieces.
  if (cells.length && !cells[0]!.trim()) cells.shift();
  if (cells.length && !cells[cells.length - 1]!.trim()) cells.pop();
  return cells.map((c) => c.trim());
};

export const parseWikiTables = (markup: string): WikiTable[] => {
  const tables: WikiTable[] = [];
  let header: string[] = [];
  let rows: string[][] = [];
  let pending = '';
  let inCode = false;

  const flushRow = (): void => {
    if (pending) rows.push(splitCells(pending, '|'));
    pending = '';
  };
  const flushTable = (): void => {
    flushRow();
    if (header.length || rows.length) tables.push({ header, rows });
    header = [];
    rows = [];
  };

  for (const raw of (markup ?? '').replace(/\r\n/g, '\n').split('\n')) {
    const line = raw.trimEnd();
    const trimmed = line.trim();
    if (trimmed.startsWith('{code') || trimmed.startsWith('{noformat')) inCode = !inCode;
    if (inCode) {
      if (pending) pending += `\n${line}`;
      continue;
    }
    if (trimmed.startsWith('||')) {
      flushTable();
      header = splitCells(trimmed, '||');
    } else if (trimmed.startsWith('|')) {
      flushRow();
      pending = trimmed;
    } else if (pending && trimmed && !pending.trimEnd().endsWith('|')) {
      pending += `\n${line}`; // a cell continues on the next line until the row closes
    } else {
      flushTable();
    }
  }
  flushTable();
  return tables;
};
