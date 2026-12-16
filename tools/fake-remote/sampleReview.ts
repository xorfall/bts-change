/**
 * A sample review spreadsheet for the demo and the tests, shaped like the real ones: a title
 * row, a Turkish header row with the response column named "<PROJECT> YORUMLARI", every
 * document type of the project in one sheet (the type is the last word of the document name),
 * several comments under one number (rows under a merged No cell), a meeting-notes column.
 *
 * Items and what the fake history gives them:
 *   ABC 12 (2.1 Inputs), ABC 13 (2.2 Outputs)  cited by DEMO-1, changed in their section
 *   ABC 14                                     cited by no finding
 *   DEF 4  (2.1 Fields)                        cited by DEMO-2, the document was added
 *   GHI 7  (1.1 Terms), GHI 8 (2 Process)      cited by DEMO-3, changed in their section
 *   GHI 9  (Bölüm 5.6)                         cited by DEMO-3, no change in 5.6
 *   a row whose document name names no type
 */

import { buildXlsx } from '../../tests/unit/xlsx/xlsxBuilder.ts';

export const SAMPLE_REVIEW_FILE = 'Sample review comments.xlsx';

const ABC = ['Sample', 'SAMPLE PROJECT L1 DLP ABC', 'DOC-ABC-001'];
const DEF = ['Sample', 'SAMPLE PROJECT L1 DLP DEF', 'DOC-DEF-001'];
const GHI = ['Sample', 'SAMPLE PROJECT L1 DLP GHI', 'DOC-GHI-001'];

export const sampleReview = (options: { withItem15?: boolean; response13?: string } = {}): Promise<Uint8Array> => buildXlsx({
  sheets: [{
    name: 'Sheet1',
    rows: [
      ['Ek-A Görüş ve Yorumlar'],
      ['No', 'Proje Adı', 'Doküman Adı', 'Doküman No', 'Görüş Veren', 'Bölüm', 'Görüş', 'SAMPLE YORUMLARI', '12.10.2026 Toplantı Notları'],
      ['12', ...ABC, 'Sam Roe', '2.1 Inputs', 'Girdiler benzersiz tanımlanmamış.', 'Her girdiye numara ve revizyon harfi verildi.', 'Kabul edildi'],
      [null, null, null, null, null, null, 'Revizyonlar ayırt edilemiyor.', 'Değişiklik gerekçesi cümlesi eklendi.', null],
      ['13', ...ABC, 'Sam Roe', '2.2 Outputs', 'Çıktıların kayıt süresi tanımlı değil.', options.response13 ?? 'Üç iş günü içinde kaydedilir.', null],
      ['14', ...ABC, 'Alex Doe', 'Table 2-1 Status', 'Durum sütunu güncel değil.', '', 'İncelenecek'],
      ...(options.withItem15 ? [['15', ...ABC, 'Alex Doe', '1 Purpose', 'Amaç cümlesi kısaltılmalı.', 'Kısaltıldı.', null]] : []),
      ['4', ...DEF, 'Sam Roe', '2.1 Fields', 'Alanların tipleri tanımlanmalı.', 'Alan tablosu eklendi.', null],
      ['7', ...GHI, 'Sam Roe', '1.1 Terms', 'Kısaltmalar listelenmemiş.', 'Başlık terimler ve kısaltmaları kapsayacak.', null],
      ['8', ...GHI, 'Sam Roe', '2 Process', 'İnceleme süresi belirtilmeli.', 'İnceleme süresi eklendi.', null],
      ['9', ...GHI, 'Alex Doe', 'Bölüm 5.6', 'Arşivleme adımı eksik.', 'Arşivleme adımı eklenecek.', null],
      ['1', 'Sample', 'SAMPLE PROJECT PLAN', 'DOC-PLN-001', 'Alex Doe', '1 Scope', 'Kapsam güncellenmeli.', '', null],
    ],
    merges: ['A3:A4'],
  }],
});
