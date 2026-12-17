/**
 * A document's text as Markdown, for a reader that only takes plain files (the investigation
 * agent): headings with the numbers Word shows, paragraphs, table rows as "| a | b |", texts of
 * drawings as "[drawing] ...". Every tracked change is accepted first, so it is the newest text.
 */

import { readFile } from 'node:fs/promises';
import type { Element } from '@xmldom/xmldom';
import type { DocumentTextReader } from '../../application/ports.ts';
import { AppError } from '../../errors.ts';
import { getLogger } from '../../observability/log.ts';
import { bodyOf, cellsOf, childElements, descendants, firstChild, isW, loadDocx, rowsOf, stylesOf, HeadingResolver } from './ooxml.ts';
import { acceptAllRevisions } from './revisions.ts';
import { HeadingNumbers, paragraphText, textBoxesOf } from './trackedChanges.ts';

const log = getLogger('docx');
const MAX_HEADING = 6;

export const documentText = async (bytes: Uint8Array): Promise<string> => {
  const pkg = await loadDocx(bytes);
  const body = bodyOf(pkg);
  acceptAllRevisions(body);
  const headings = new HeadingResolver(stylesOf(pkg));
  const numbers = new HeadingNumbers(headings);
  const lines: string[] = [];

  const boxes = (p: Element): void => {
    for (const box of textBoxesOf(p)) for (const q of descendants(box, 'p')) if (paragraphText(q).trim()) lines.push(`[drawing] ${paragraphText(q).trim()}`);
  };
  const cell = (tc: Element): string => descendants(tc, 'p').map((p) => paragraphText(p).trim()).filter(Boolean).join(' / ').replace(/\|/g, '\\|');
  const blocks = (container: Element): void => {
    for (const child of childElements(container)) {
      if (isW(child, 'p')) {
        const level = headings.levelOf(child);
        const text = level === null ? paragraphText(child).trim() : numbers.textOf(child, level);
        if (text) lines.push(level === null ? text : `\n${'#'.repeat(Math.min(level, MAX_HEADING))} ${text}`);
        boxes(child);
      } else if (isW(child, 'tbl')) {
        lines.push('', ...rowsOf(child).map((tr) => `| ${cellsOf(tr).map(cell).join(' | ')} |`), '');
      } else if (isW(child, 'sdt')) {
        const content = firstChild(child, 'sdtContent');
        if (content) blocks(content);
      } else if (isW(child, 'customXml')) blocks(child);
    }
  };
  blocks(body);
  return `${lines.join('\n').replace(/\n{3,}/g, '\n\n').trim()}\n`;
};

export class DocxTextReader implements DocumentTextReader {
  async read(redlinePath: string): Promise<string> {
    return log.span('text', {}, async (sp) => {
      let bytes: Uint8Array;
      try {
        bytes = new Uint8Array(await readFile(redlinePath));
      } catch (error) {
        throw new AppError('E-DOC-001', `Cannot read the redline: ${error instanceof Error ? error.message : String(error)}`, {}, { cause: error });
      }
      const text = await documentText(bytes);
      sp.note({ chars: text.length });
      return text;
    });
  }
}
