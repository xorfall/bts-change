/**
 * Excel workbooks (.xlsx, Excel 2007 and later) read as grids of displayed text, with no
 * dependency beyond jszip and @xmldom/xmldom. Built for imported review-comment spreadsheets:
 * one header row, then rows whose long texts span vertically merged cells and hold line breaks,
 * rich text, numbers and dates.
 *
 * SpreadsheetML concepts a maintainer needs:
 *
 * - An .xlsx is a ZIP "package" of XML "parts". `_rels/.rels` points at the workbook part
 *   (normally `xl/workbook.xml`) with an `officeDocument` relationship. Each part may have a
 *   relationships part beside it (`xl/_rels/workbook.xml.rels`) mapping ids (`rId3`) to target
 *   parts; a target is relative to the source part's folder (`worksheets/sheet1.xml`) or
 *   absolute from the package root (`/xl/worksheets/sheet1.xml`).
 * - `workbook.xml` lists the sheets in tab order: `<sheets><sheet name="..." sheetId="..."
 *   state="hidden|veryHidden" r:id="rId3"/>`. The `r:id` names the relationship whose target is
 *   the sheet's part; part file names (`sheet3.xml`) and `sheetId` say nothing about order.
 *   `<workbookPr date1904="1"/>` switches the workbook to the 1904 date system.
 * - The workbook's relationships also lead to `sharedStrings.xml` (type `sharedStrings`) and
 *   `styles.xml` (type `styles`). Shared strings are a list of string items `<si>`: either one
 *   `<t>` or rich text runs `<r>` (each with formatting `<rPr>` and its own `<t>`), plus phonetic
 *   readings `<rPh>` that are not part of the text. A `<t>` keeps the whitespace at its ends only
 *   with `xml:space="preserve"`. Characters XML cannot carry are escaped as `_xHHHH_` (`_x000D_`
 *   is CR, `_x000A_` LF; `_x005F_` escapes the underscore itself).
 * - A worksheet part holds `<sheetData>` with rows `<row r="5">` (1-based) and cells
 *   `<c r="B5" s="3" t="s"><v>12</v></c>`. Rows and cells without content are usually left out,
 *   so row numbers have gaps; some writers also leave out `r`, and the row or cell then follows
 *   the previous one. The type `t` says how to read `<v>`: `s` an index into the shared strings,
 *   `str` a formula's text result, `inlineStr` a string item in `<is>` instead of `<v>`, `b` a
 *   boolean (1/0), `e` an error (`#N/A`), `d` an ISO 8601 date, `n` (the default) a number. A
 *   formula cell has `<f>` and the value Excel computed last in `<v>`, which is what is shown.
 * - Dates are numbers with a date format. The cell's style `s` is an index into `<cellXfs>` in
 *   styles.xml; its `<xf numFmtId>` names a number format: built-in ids 14-22 and 45-47 are dates
 *   and times, ids from 164 are custom `<numFmts><numFmt numFmtId formatCode/>` whose code shows a
 *   date when it has d, m, y, h, s or e tokens outside quoted text, escapes and [brackets]
 *   ([h], [mm], [ss] elapsed time excepted). The number is a serial day: in the 1900 system day 1
 *   is 1900-01-01 and day 60 the non-existent 1900-02-29 Lotus kept; in the 1904 system day 0 is
 *   1904-01-01. The fraction is the time of day.
 * - `<mergeCells><mergeCell ref="A2:A5"/></mergeCells>` lists merged ranges; only the top-left
 *   cell of a range holds the value Excel shows.
 *
 * Text rules: rich text runs are joined; every line break becomes "\n"; numbers show at most 15
 * significant digits (Excel's precision, so no float noise); booleans "TRUE"/"FALSE"; errors their
 * text; dates "YYYY-MM-DD", "YYYY-MM-DD HH:MM" with a time of day, "HH:MM" for a time alone. Other
 * number formats (percent, currency, thousands) are not applied: the value is shown.
 *
 * Limits (`XLSX_LIMITS`): 256 MiB uncompressed over the parts read, text in at most 200 000 rows,
 * 16 384 columns, and a grid of at most 20 million cells per sheet. Failures: E-IMP-001 for bytes
 * that are no .xlsx workbook, E-IMP-003 for malformed parts and exceeded limits.
 */

export { fillMerges, readWorkbook, XLSX_LIMITS, type MergeRange, type SheetData, type WorkbookData } from './workbook.ts';
export type { ReadLimits } from './package.ts';
