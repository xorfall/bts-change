/**
 * Test helper: builds minimal but complete .docx packages from a small spec, so tests never
 * need binary fixtures or Word.
 *
 *   await buildDocx({
 *     body: [
 *       { heading: 1, text: 'Introduction' },
 *       { runs: ['Plain ', { text: 'bold', bold: true }, { tab: true }, { drawing: 'logo' }] },
 *       { table: [['A1', 'B1'], ['A2', 'B2']] },
 *     ],
 *     header: ['Header text'],
 *     footer: ['Footer text'],
 *   });
 *
 * A run with `footnote: 'text'` adds a footnote reference and the footnote; `comment: 'text'`
 * adds a comment reference and the comment. `drawing: name`
 * adds an inline picture whose image part bytes depend only on the name. `rsid` puts that
 * revision-save id on every paragraph and run, like Word does on each save, so tests can check
 * that such ids do not count as changes. `rawBody` replaces the generated body XML.
 */

import JSZip from 'jszip';

export interface RunSpec {
  readonly text?: string;
  readonly bold?: boolean;
  readonly italic?: boolean;
  readonly tab?: boolean;
  readonly br?: boolean;
  readonly drawing?: string;
  readonly footnote?: string;
  /** A comment anchored at this point (its reference run). */
  readonly comment?: string;
}

export type ParaSpec =
  | string
  | {
      readonly text?: string;
      readonly heading?: 1 | 2 | 3;
      readonly style?: string;
      readonly runs?: readonly (string | RunSpec)[];
    };

export interface TableSpec {
  /** Rows of cells; a cell is one paragraph or a list of paragraphs. */
  readonly table: readonly (readonly (ParaSpec | readonly ParaSpec[])[])[];
}

export type BlockSpec = ParaSpec | TableSpec;

export interface DocSpec {
  readonly body?: readonly BlockSpec[];
  readonly header?: readonly ParaSpec[];
  readonly footer?: readonly ParaSpec[];
  readonly rsid?: string;
  /** Inner XML of w:body (without the final w:sectPr), replacing `body`. */
  readonly rawBody?: string;
  /** Extra settings.xml children. */
  readonly settings?: string;
}

const W = 'http://schemas.openxmlformats.org/wordprocessingml/2006/main';
const R = 'http://schemas.openxmlformats.org/officeDocument/2006/relationships';
const ROOT_NS =
  `xmlns:w="${W}" xmlns:r="${R}" ` +
  'xmlns:wp="http://schemas.openxmlformats.org/drawingml/2006/wordprocessingDrawing" ' +
  'xmlns:a="http://schemas.openxmlformats.org/drawingml/2006/main" ' +
  'xmlns:pic="http://schemas.openxmlformats.org/drawingml/2006/picture" ' +
  'xmlns:mc="http://schemas.openxmlformats.org/markup-compatibility/2006" ' +
  'xmlns:w14="http://schemas.microsoft.com/office/word/2010/wordml" mc:Ignorable="w14"';
const DECL = '<?xml version="1.0" encoding="UTF-8" standalone="yes"?>\r\n';
const REL_BASE = 'http://schemas.openxmlformats.org/officeDocument/2006/relationships';

export const escapeXml = (text: string): string => text.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');

interface BuildState {
  readonly rsid: string;
  readonly images: Map<string, string>;
  readonly footnotes: string[];
  readonly comments: string[];
  drawingId: number;
  paraId: number;
}

const isTable = (block: BlockSpec): block is TableSpec => typeof block === 'object' && 'table' in block;

const runXml = (run: string | RunSpec, state: BuildState): string => {
  const spec: RunSpec = typeof run === 'string' ? { text: run } : run;
  const rsid = state.rsid ? ` w:rsidR="${state.rsid}"` : '';
  const props = `${spec.bold ? '<w:b/>' : ''}${spec.italic ? '<w:i/>' : ''}`;
  const rPr = props ? `<w:rPr>${props}</w:rPr>` : '';
  let content = '';
  if (spec.tab) content += '<w:tab/>';
  if (spec.br) content += '<w:br/>';
  if (spec.text !== undefined) content += `<w:t xml:space="preserve">${escapeXml(spec.text)}</w:t>`;
  if (spec.drawing) {
    let relId = state.images.get(spec.drawing);
    if (!relId) {
      relId = `rIdImg${state.images.size + 1}`;
      state.images.set(spec.drawing, relId);
    }
    const id = state.drawingId++;
    content +=
      `<w:drawing><wp:inline distT="0" distB="0" distL="0" distR="0"><wp:extent cx="952500" cy="952500"/>` +
      `<wp:docPr id="${id}" name="Picture ${id}"/><a:graphic><a:graphicData uri="http://schemas.openxmlformats.org/drawingml/2006/picture">` +
      `<pic:pic><pic:nvPicPr><pic:cNvPr id="${id}" name="${escapeXml(spec.drawing)}.png"/><pic:cNvPicPr/></pic:nvPicPr>` +
      `<pic:blipFill><a:blip r:embed="${relId}"/><a:stretch><a:fillRect/></a:stretch></pic:blipFill>` +
      `<pic:spPr><a:xfrm><a:off x="0" y="0"/><a:ext cx="952500" cy="952500"/></a:xfrm><a:prstGeom prst="rect"><a:avLst/></a:prstGeom></pic:spPr>` +
      `</pic:pic></a:graphicData></a:graphic></wp:inline></w:drawing>`;
  }
  if (spec.comment !== undefined) {
    state.comments.push(spec.comment);
    const id = state.comments.length - 1;
    return `<w:r${rsid}><w:rPr><w:rStyle w:val="CommentReference"/></w:rPr><w:commentReference w:id="${id}"/></w:r>`;
  }
  if (spec.footnote !== undefined) {
    state.footnotes.push(spec.footnote);
    const id = state.footnotes.length;
    return `<w:r${rsid}><w:rPr><w:rStyle w:val="FootnoteReference"/>${props}</w:rPr><w:footnoteReference w:id="${id}"/></w:r>`;
  }
  return `<w:r${rsid}>${rPr}${content}</w:r>`;
};

export const paragraphXml = (para: ParaSpec, state: BuildState): string => {
  const spec = typeof para === 'string' ? { text: para } : para;
  const style = spec.heading ? `Heading${spec.heading}` : spec.style;
  const pPr = style ? `<w:pPr><w:pStyle w:val="${style}"/></w:pPr>` : '';
  const runs = spec.runs ?? (spec.text !== undefined && spec.text !== '' ? [spec.text] : []);
  const rsid = state.rsid ? ` w:rsidR="${state.rsid}" w:rsidRDefault="${state.rsid}"` : '';
  const paraId = state.rsid ? ` w14:paraId="${(state.paraId++).toString(16).toUpperCase().padStart(8, '0')}"` : '';
  return `<w:p${paraId}${rsid}>${pPr}${runs.map((r) => runXml(r, state)).join('')}</w:p>`;
};

const tableXml = (table: TableSpec, state: BuildState): string => {
  const columns = Math.max(1, ...table.table.map((row) => row.length));
  const grid = Array.from({ length: columns }, () => '<w:gridCol w:w="2000"/>').join('');
  const rows = table.table
    .map((row) => {
      const cells = row
        .map((cell) => {
          const paras = Array.isArray(cell) ? (cell as readonly ParaSpec[]) : [cell as ParaSpec];
          return `<w:tc><w:tcPr><w:tcW w:w="2000" w:type="dxa"/></w:tcPr>${paras.map((p) => paragraphXml(p, state)).join('')}</w:tc>`;
        })
        .join('');
      return `<w:tr>${cells}</w:tr>`;
    })
    .join('');
  return `<w:tbl><w:tblPr><w:tblW w:w="0" w:type="auto"/></w:tblPr><w:tblGrid>${grid}</w:tblGrid>${rows}</w:tbl>`;
};

const STYLES =
  `${DECL}<w:styles xmlns:w="${W}">` +
  '<w:style w:type="paragraph" w:default="1" w:styleId="Normal"><w:name w:val="Normal"/></w:style>' +
  [1, 2, 3]
    .map((n) => `<w:style w:type="paragraph" w:styleId="Heading${n}"><w:name w:val="heading ${n}"/><w:basedOn w:val="Normal"/><w:pPr><w:outlineLvl w:val="${n - 1}"/></w:pPr><w:rPr><w:b/></w:rPr></w:style>`)
    .join('') +
  '<w:style w:type="character" w:styleId="FootnoteReference"><w:name w:val="footnote reference"/><w:rPr><w:vertAlign w:val="superscript"/></w:rPr></w:style>' +
  '</w:styles>';

/** Bytes of a fake image part: deterministic per name. */
export const imageBytes = (name: string): Uint8Array => new TextEncoder().encode(`fake-png:${name}`);

/** Builds a .docx package from a spec. */
export const buildDocx = async (spec: DocSpec): Promise<Uint8Array> => {
  const state: BuildState = { rsid: spec.rsid ?? '', images: new Map(), footnotes: [], comments: [], drawingId: 1, paraId: 1 };
  const body =
    spec.rawBody ??
    (spec.body ?? []).map((block) => (isTable(block) ? tableXml(block, state) : paragraphXml(block, state))).join('');
  const header = spec.header ? `${DECL}<w:hdr ${ROOT_NS}>${spec.header.map((p) => paragraphXml(p, state)).join('') || '<w:p/>'}</w:hdr>` : null;
  const footer = spec.footer ? `${DECL}<w:ftr ${ROOT_NS}>${spec.footer.map((p) => paragraphXml(p, state)).join('') || '<w:p/>'}</w:ftr>` : null;
  const sectRefs = `${header ? '<w:headerReference w:type="default" r:id="rIdHeader1"/>' : ''}${footer ? '<w:footerReference w:type="default" r:id="rIdFooter1"/>' : ''}`;
  const sectPr = `<w:sectPr>${sectRefs}<w:pgSz w:w="11906" w:h="16838"/><w:pgMar w:top="1417" w:right="1417" w:bottom="1134" w:left="1417" w:header="708" w:footer="708" w:gutter="0"/></w:sectPr>`;
  const document = `${DECL}<w:document ${ROOT_NS}><w:body>${body}${sectPr}</w:body></w:document>`;

  const zip = new JSZip();
  const overrides: string[] = [
    '<Override PartName="/word/document.xml" ContentType="application/vnd.openxmlformats-officedocument.wordprocessingml.document.main+xml"/>',
    '<Override PartName="/word/styles.xml" ContentType="application/vnd.openxmlformats-officedocument.wordprocessingml.styles+xml"/>',
    '<Override PartName="/word/settings.xml" ContentType="application/vnd.openxmlformats-officedocument.wordprocessingml.settings+xml"/>',
  ];
  const rels: string[] = [
    `<Relationship Id="rIdStyles" Type="${REL_BASE}/styles" Target="styles.xml"/>`,
    `<Relationship Id="rIdSettings" Type="${REL_BASE}/settings" Target="settings.xml"/>`,
  ];
  if (header) {
    zip.file('word/header1.xml', header);
    overrides.push('<Override PartName="/word/header1.xml" ContentType="application/vnd.openxmlformats-officedocument.wordprocessingml.header+xml"/>');
    rels.push(`<Relationship Id="rIdHeader1" Type="${REL_BASE}/header" Target="header1.xml"/>`);
  }
  if (footer) {
    zip.file('word/footer1.xml', footer);
    overrides.push('<Override PartName="/word/footer1.xml" ContentType="application/vnd.openxmlformats-officedocument.wordprocessingml.footer+xml"/>');
    rels.push(`<Relationship Id="rIdFooter1" Type="${REL_BASE}/footer" Target="footer1.xml"/>`);
  }
  if (state.footnotes.length) {
    const notes = state.footnotes
      .map((text, i) => `<w:footnote w:id="${i + 1}"><w:p><w:pPr><w:pStyle w:val="FootnoteText"/></w:pPr><w:r><w:rPr><w:rStyle w:val="FootnoteReference"/></w:rPr><w:footnoteRef/></w:r><w:r><w:t xml:space="preserve"> ${escapeXml(text)}</w:t></w:r></w:p></w:footnote>`)
      .join('');
    zip.file(
      'word/footnotes.xml',
      `${DECL}<w:footnotes ${ROOT_NS}><w:footnote w:type="separator" w:id="-1"><w:p><w:r><w:separator/></w:r></w:p></w:footnote>` +
        `<w:footnote w:type="continuationSeparator" w:id="0"><w:p><w:r><w:continuationSeparator/></w:r></w:p></w:footnote>${notes}</w:footnotes>`,
    );
    overrides.push('<Override PartName="/word/footnotes.xml" ContentType="application/vnd.openxmlformats-officedocument.wordprocessingml.footnotes+xml"/>');
    rels.push(`<Relationship Id="rIdFootnotes" Type="${REL_BASE}/footnotes" Target="footnotes.xml"/>`);
  }
  if (state.comments.length) {
    const comments = state.comments
      .map((text, i) => `<w:comment w:id="${i}" w:author="Commenter" w:date="2026-11-01T08:00:00Z" w:initials="C"><w:p><w:r><w:t xml:space="preserve">${escapeXml(text)}</w:t></w:r></w:p></w:comment>`)
      .join('');
    zip.file('word/comments.xml', `${DECL}<w:comments ${ROOT_NS}>${comments}</w:comments>`);
    overrides.push('<Override PartName="/word/comments.xml" ContentType="application/vnd.openxmlformats-officedocument.wordprocessingml.comments+xml"/>');
    rels.push(`<Relationship Id="rIdComments" Type="${REL_BASE}/comments" Target="comments.xml"/>`);
  }
  for (const [name, relId] of state.images) {
    zip.file(`word/media/${name}.png`, imageBytes(name));
    rels.push(`<Relationship Id="${relId}" Type="${REL_BASE}/image" Target="media/${name}.png"/>`);
  }
  zip.file(
    '[Content_Types].xml',
    `${DECL}<Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types">` +
      '<Default Extension="rels" ContentType="application/vnd.openxmlformats-package.relationships+xml"/>' +
      '<Default Extension="xml" ContentType="application/xml"/><Default Extension="png" ContentType="image/png"/>' +
      `${overrides.join('')}</Types>`,
  );
  zip.file(
    '_rels/.rels',
    `${DECL}<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">` +
      `<Relationship Id="rId1" Type="${REL_BASE}/officeDocument" Target="word/document.xml"/></Relationships>`,
  );
  zip.file('word/document.xml', document);
  zip.file('word/styles.xml', STYLES);
  zip.file('word/settings.xml', `${DECL}<w:settings xmlns:w="${W}">${spec.settings ?? ''}<w:defaultTabStop w:val="708"/></w:settings>`);
  zip.file('word/_rels/document.xml.rels', `${DECL}<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">${rels.join('')}</Relationships>`);
  return zip.generateAsync({ type: 'uint8array', compression: 'DEFLATE' });
};

/** The text of one part of a package (for assertions on raw XML). */
export const partText = async (bytes: Uint8Array, name: string): Promise<string> => {
  const zip = await new JSZip().loadAsync(bytes);
  const file = zip.file(name);
  if (!file) throw new Error(`no part ${name}`);
  return file.async('string');
};

/** Every part name of a package. */
export const partNames = async (bytes: Uint8Array): Promise<string[]> => {
  const zip = await new JSZip().loadAsync(bytes);
  return Object.values(zip.files).filter((f) => !f.dir).map((f) => f.name);
};
