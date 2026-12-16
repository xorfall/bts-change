import { describe, expect, it } from 'vitest';
import {
  columnName,
  decodeEscapes,
  formatIsoDate,
  formatNumber,
  formatSerialDate,
  isDateFormat,
  isDateFormatCode,
  parseCellRef,
} from '../../../src/core/infrastructure/xlsx/values.ts';

describe('xlsx values: text escapes', () => {
  it('should decode _xHHHH_ escapes and line breaks when text holds them', () => {
    // Arrange
    const text = 'one_x000D__x000A_two_x000A_three_x0009_tab\r\nfour\rfive';
    // Act
    const decoded = decodeEscapes(text);
    // Assert
    expect(decoded).toBe('one\ntwo\nthree\ttab\nfour\nfive');
  });

  it('should keep an escaped escape literal when _x005F_ precedes it', () => {
    // Arrange
    const text = 'keep _x005F_x000D_ as text';
    // Act
    const decoded = decodeEscapes(text);
    // Assert
    expect(decoded).toBe('keep _x000D_ as text');
  });
});

describe('xlsx values: numbers', () => {
  it.each([
    [1, '1'],
    [0.1 + 0.2, '0.3'],
    [-0, '0'],
    [1234567.125, '1234567.125'],
    [123456789012345, '123456789012345'],
    [2.675, '2.675'],
    [-42.5, '-42.5'],
    [1 / 3, '0.333333333333333'],
  ])('should show %s as %s when it is formatted', (value, expected) => {
    // Arrange / Act
    const text = formatNumber(value);
    // Assert
    expect(text).toBe(expected);
  });
});

describe('xlsx values: date formats', () => {
  it.each([
    ['dd.mm.yyyy', true],
    ['dd/mm/yyyy;@', true],
    ['[$-41F]d mmmm yyyy', true],
    ['h:mm AM/PM', true],
    ['[h]:mm:ss', true],
    ['[$-F800]dddd\\,\\ mmmm\\ dd\\,\\ yyyy', true],
    ['General', false],
    ['0.00', false],
    ['#,##0.00 "TL"', false],
    ['0.00E+00', false],
    ['"day "0', false],
    ['[Red]0.00;[Blue]-0.00', false],
    ['0_);\\(0\\)', false],
    ['@', false],
  ])('should say %s is a date format: %s', (code, expected) => {
    // Arrange / Act
    const result = isDateFormatCode(code);
    // Assert
    expect(result).toBe(expected);
  });

  it('should treat built-in ids 14-22 and 45-47 as dates when no custom code overrides them', () => {
    // Arrange
    const custom = new Map<number, string>([[14, '0.00']]);
    // Act
    const dates = [14, 15, 22, 45, 47].map((id) => isDateFormat(id, new Map()));
    const notDates = [0, 1, 2, 9, 23, 44, 48, 49].map((id) => isDateFormat(id, new Map()));
    const overridden = isDateFormat(14, custom);
    // Assert
    expect(dates).toEqual([true, true, true, true, true]);
    expect(notDates.every((d) => !d)).toBe(true);
    expect(overridden).toBe(false);
  });
});

describe('xlsx values: serial dates', () => {
  it.each([
    [46307, false, '2026-10-12'],
    [46307.5, false, '2026-10-12 12:00'],
    [46307.75, false, '2026-10-12 18:00'],
    [59, false, '1900-02-28'],
    [60, false, '1900-02-29'],
    [61, false, '1900-03-01'],
    [1, false, '1900-01-01'],
    [0.5, false, '12:00'],
    [0.999999999, false, '1900-01-01'],
    [44845, true, '2026-10-12'],
    [0, true, '1904-01-01'],
  ])('should show serial %s (1904: %s) as %s when it has a date format', (serial, date1904, expected) => {
    // Arrange / Act
    const text = formatSerialDate(serial, date1904);
    // Assert
    expect(text).toBe(expected);
  });

  it('should give no date when the serial is negative or past 9999-12-31', () => {
    // Arrange / Act
    const results = [formatSerialDate(-1, false), formatSerialDate(2_958_466, false)];
    // Assert
    expect(results).toEqual([null, null]);
  });

  it.each([
    ['2026-10-12T00:00:00', '2026-10-12'],
    ['2026-10-12T09:30:15Z', '2026-10-12 09:30'],
    ['2026-10-12', '2026-10-12'],
    ['T14:05:00', '14:05'],
    ['not a date', 'not a date'],
  ])('should show ISO value %s as %s when a cell is of type d', (value, expected) => {
    // Arrange / Act
    const text = formatIsoDate(value);
    // Assert
    expect(text).toBe(expected);
  });
});

describe('xlsx values: references', () => {
  it('should read A1-style references when they have letters and digits', () => {
    // Arrange / Act
    const refs = ['A1', 'B12', '$AA$3', 'XFD1048576', '1A', 'A0', ''].map(parseCellRef);
    // Assert
    expect(refs).toEqual([
      { row: 0, col: 0 },
      { row: 11, col: 1 },
      { row: 2, col: 26 },
      { row: 1_048_575, col: 16_383 },
      null,
      null,
      null,
    ]);
  });

  it('should name columns with letters when given 0-based indexes', () => {
    // Arrange / Act
    const names = [0, 25, 26, 701, 16_383].map(columnName);
    // Assert
    expect(names).toEqual(['A', 'Z', 'AA', 'ZZ', 'XFD']);
  });
});
