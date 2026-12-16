/**
 * A tiny generator of minimal valid .docx files for the fake code host and tests.
 *
 * A .docx is a zip of XML parts. The smallest one Word opens holds:
 *   [Content_Types].xml           which part is which
 *   _rels/.rels                   the package's entry point (word/document.xml)
 *   word/document.xml             the body: paragraphs (w:p) and tables (w:tbl)
 *   word/styles.xml               the paragraph styles, here Normal, Heading1 and Heading2
 *   word/_rels/document.xml.rels  links the document to its styles
 *
 * Every zip entry carries the same fixed date, so one input always gives the same bytes (the
 * fake server's answers and any digest of them are stable).
 */

import JSZip from 'jszip';

export const DOCX_HEADING_STYLES = ['Heading1', 'Heading2'] as const;
export type DocxHeadingStyle = (typeof DOCX_HEADING_STYLES)[number];

export interface DocxParagraph {
  readonly text: string;
  /** Omitted: a Normal paragraph. */
  readonly style?: DocxHeadingStyle;
}

export interface DocxTable {
  /** Rows of cell texts; the first row is the header row. */
  readonly rows: readonly (readonly string[])[];
  /** Where the table goes: after this many paragraphs. Omitted: after all of them. */
  readonly afterParagraph?: number;
}

export interface DocxSpec {
  readonly paragraphs: readonly DocxParagraph[];
  readonly table?: DocxTable;
}

/** Fixed zip entry date, so the bytes never depend on when they were made. */
const FIXED_DATE = new Date(Date.UTC(2026, 0, 1, 0, 0, 0));

const W_NS = 'http://schemas.openxmlformats.org/wordprocessingml/2006/main';
const XML_HEAD = '<?xml version="1.0" encoding="UTF-8" standalone="yes"?>\n';

const escapeXml = (text: string): string =>
  text.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');

const paragraphXml = (paragraph: DocxParagraph): string => {
  const props = paragraph.style ? `<w:pPr><w:pStyle w:val="${paragraph.style}"/></w:pPr>` : '';
  return `<w:p>${props}<w:r><w:t xml:space="preserve">${escapeXml(paragraph.text)}</w:t></w:r></w:p>`;
};

const tableXml = (table: DocxTable): string => {
  const columns = Math.max(1, ...table.rows.map((row) => row.length));
  const width = Math.floor(9000 / columns);
  const grid = `<w:tblGrid>${`<w:gridCol w:w="${width}"/>`.repeat(columns)}</w:tblGrid>`;
  const borders = ['top', 'left', 'bottom', 'right', 'insideH', 'insideV']
    .map((side) => `<w:${side} w:val="single" w:sz="4" w:space="0" w:color="auto"/>`).join('');
  const rows = table.rows.map((row) => {
    const cells = Array.from({ length: columns }, (_, i) =>
      `<w:tc><w:tcPr><w:tcW w:w="${width}" w:type="dxa"/></w:tcPr>${paragraphXml({ text: row[i] ?? '' })}</w:tc>`).join('');
    return `<w:tr>${cells}</w:tr>`;
  }).join('');
  return `<w:tbl><w:tblPr><w:tblW w:w="0" w:type="auto"/><w:tblBorders>${borders}</w:tblBorders></w:tblPr>${grid}${rows}</w:tbl>`;
};

const documentXml = (spec: DocxSpec): string => {
  const parts = spec.paragraphs.map(paragraphXml);
  if (spec.table) {
    const at = Math.min(spec.table.afterParagraph ?? parts.length, parts.length);
    // Word wants a paragraph after a table that ends the body; an empty one is added then.
    parts.splice(at, 0, tableXml(spec.table) + (at === parts.length ? '<w:p/>' : ''));
  }
  const section = '<w:sectPr><w:pgSz w:w="11906" w:h="16838"/><w:pgMar w:top="1440" w:right="1440" w:bottom="1440" w:left="1440" w:header="708" w:footer="708" w:gutter="0"/></w:sectPr>';
  return `${XML_HEAD}<w:document xmlns:w="${W_NS}"><w:body>${parts.join('')}${section}</w:body></w:document>`;
};

const headingStyle = (id: DocxHeadingStyle, name: string, level: number, size: number): string =>
  `<w:style w:type="paragraph" w:styleId="${id}"><w:name w:val="${name}"/><w:basedOn w:val="Normal"/><w:next w:val="Normal"/>`
  + `<w:uiPriority w:val="9"/><w:qFormat/><w:pPr><w:keepNext/><w:spacing w:before="240" w:after="120"/><w:outlineLvl w:val="${level}"/></w:pPr>`
  + `<w:rPr><w:b/><w:sz w:val="${size}"/></w:rPr></w:style>`;

const STYLES_XML = `${XML_HEAD}<w:styles xmlns:w="${W_NS}">`
  + '<w:docDefaults><w:rPrDefault><w:rPr><w:rFonts w:ascii="Calibri" w:hAnsi="Calibri" w:cs="Calibri"/><w:sz w:val="22"/><w:lang w:val="en-US"/></w:rPr></w:rPrDefault>'
  + '<w:pPrDefault><w:pPr><w:spacing w:after="160" w:line="259" w:lineRule="auto"/></w:pPr></w:pPrDefault></w:docDefaults>'
  + '<w:style w:type="paragraph" w:default="1" w:styleId="Normal"><w:name w:val="Normal"/><w:qFormat/></w:style>'
  + headingStyle('Heading1', 'heading 1', 0, 32)
  + headingStyle('Heading2', 'heading 2', 1, 26)
  + '<w:style w:type="table" w:default="1" w:styleId="TableNormal"><w:name w:val="Normal Table"/><w:tblPr><w:tblInd w:w="0" w:type="dxa"/>'
  + '<w:tblCellMar><w:top w:w="0" w:type="dxa"/><w:left w:w="108" w:type="dxa"/><w:bottom w:w="0" w:type="dxa"/><w:right w:w="108" w:type="dxa"/></w:tblCellMar></w:tblPr></w:style>'
  + '</w:styles>';

const CONTENT_TYPES_XML = `${XML_HEAD}<Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types">`
  + '<Default Extension="rels" ContentType="application/vnd.openxmlformats-package.relationships+xml"/>'
  + '<Default Extension="xml" ContentType="application/xml"/>'
  + '<Override PartName="/word/document.xml" ContentType="application/vnd.openxmlformats-officedocument.wordprocessingml.document.main+xml"/>'
  + '<Override PartName="/word/styles.xml" ContentType="application/vnd.openxmlformats-officedocument.wordprocessingml.styles+xml"/>'
  + '</Types>';

const PACKAGE_RELS_XML = `${XML_HEAD}<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">`
  + '<Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/officeDocument" Target="word/document.xml"/>'
  + '</Relationships>';

const DOCUMENT_RELS_XML = `${XML_HEAD}<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">`
  + '<Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/styles" Target="styles.xml"/>'
  + '</Relationships>';

/** The bytes of a .docx holding `spec`. */
export const sampleDocx = async (spec: DocxSpec): Promise<Uint8Array> => {
  const zip = new JSZip();
  // No implicit folder entries: they would carry today's date and change the bytes.
  const options = { date: FIXED_DATE, createFolders: false };
  // [Content_Types].xml must be the first entry for some readers.
  zip.file('[Content_Types].xml', CONTENT_TYPES_XML, options);
  zip.file('_rels/.rels', PACKAGE_RELS_XML, options);
  zip.file('word/document.xml', documentXml(spec), options);
  zip.file('word/styles.xml', STYLES_XML, options);
  zip.file('word/_rels/document.xml.rels', DOCUMENT_RELS_XML, options);
  return zip.generateAsync({ type: 'uint8array', compression: 'DEFLATE' });
};
