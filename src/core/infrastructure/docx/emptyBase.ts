/**
 * An empty start state for a document the work ADDED: the head package with its body emptied
 * (only the final section properties `w:sectPr` stay, so page setup and header references
 * remain valid) and every header and footer emptied to one empty paragraph (a header part
 * must hold at least one block). Comparing it to the head shows the whole document as
 * inserted (`w:ins` runs, inserted paragraph marks, inserted rows); footnotes, endnotes and
 * comments show as inserted because their references are inserted.
 */

import { AppError } from '../../errors.ts';
import { bodyOf, childElements, createW, isW, loadDocx, REL } from './ooxml.ts';

const messageOf = (error: unknown): string => (error instanceof Error ? `${error.name}: ${error.message}` : String(error));

/** The head package with an empty body and empty headers/footers. */
export const makeEmptyBase = async (head: Uint8Array): Promise<Uint8Array> => {
  const pkg = await loadDocx(head);
  try {
    const body = bodyOf(pkg);
    const children = childElements(body);
    const last = children[children.length - 1];
    const finalSectPr = last && isW(last, 'sectPr') ? last : null;
    while (body.firstChild) body.removeChild(body.firstChild);
    if (finalSectPr) body.appendChild(finalSectPr);
    pkg.touch(pkg.mainPart);
    for (const rel of [REL.header, REL.footer]) {
      for (const part of pkg.relatedParts(pkg.mainPart, rel)) {
        const doc = pkg.xml(part);
        const root = doc.documentElement;
        if (!root) continue;
        while (root.firstChild) root.removeChild(root.firstChild);
        root.appendChild(createW(doc, 'p'));
        pkg.touch(part);
      }
    }
    return await pkg.save();
  } catch (error) {
    if (error instanceof AppError) throw error;
    throw new AppError('E-DOC-005', `Cannot make an empty start document: ${messageOf(error)}`, {}, { cause: error });
  }
};
