/**
 * A sample review spreadsheet for the demo and the tests, shaped like the real ones: a title
 * row, a Turkish header row, items whose long texts continue on the next row (empty No) and a
 * vertically merged No cell, an extra "meeting notes" column.
 *
 * Items of document type ABC: 12 and 13 (cited by DEMO-1), 14 (cited by no finding).
 */

import { buildXlsx } from '../../tests/unit/xlsx/xlsxBuilder.ts';

export const SAMPLE_REVIEW_FILE = 'Sample review comments.xlsx';

export const sampleReview = (options: { withItem15?: boolean; response13?: string } = {}): Promise<Uint8Array> => buildXlsx({
  sheets: [{
    name: 'Görüşler',
    rows: [
      ['Ek-A Görüş ve Yorumlar'],
      ['No', 'Proje Adı', 'Doküman Adı', 'Doküman No', 'Görüş Veren', 'Bölüm', 'Görüş', 'Yorumları', '12.10.2026 Toplantı Notları'],
      ['12', 'Sample', 'ABC', 'DOC-ABC-001', 'Sam Roe', '2.1 Inputs', 'Girdiler benzersiz tanımlanmamış.', 'Her girdiye numara ve revizyon harfi verildi.', 'Kabul edildi'],
      [null, null, null, null, null, null, 'Revizyonlar ayırt edilemiyor.', 'Değişiklik gerekçesi cümlesi eklendi.', null],
      ['13', 'Sample', 'ABC', 'DOC-ABC-001', 'Sam Roe', '2.2 Outputs', 'Çıktıların kayıt süresi tanımlı değil.', options.response13 ?? 'Üç iş günü içinde kaydedilir.', null],
      ['14', 'Sample', 'ABC', 'DOC-ABC-001', 'Alex Doe', '3 Records', 'Kayıt saklama süresi belirtilmeli.', '', 'İncelenecek'],
      ...(options.withItem15 ? [['15', 'Sample', 'ABC', 'DOC-ABC-001', 'Alex Doe', '1 Purpose', 'Amaç cümlesi kısaltılmalı.', 'Kısaltıldı.', null]] : []),
    ],
    merges: ['A3:A4'],
  }],
});
