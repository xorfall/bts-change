import { afterEach, describe, expect, it } from 'vitest';
import { AppError } from '../../../src/core/errors.ts';
import { configureLogging, getLogger, trace, withBaggage, type LogRecord } from '../../../src/core/observability/log.ts';
import { MASK, registerSecret } from '../../../src/core/observability/redact.ts';

const capture = (): LogRecord[] => {
  const records: LogRecord[] = [];
  configureLogging([(r) => records.push(r)]);
  return records;
};

afterEach(() => configureLogging([]));

describe('logging and tracing', () => {
  it('should carry one trace reference across awaits and spans when work runs inside a trace', async () => {
    // Arrange
    const records = capture();
    const log = getLogger('test');
    // Act
    const ref = await trace('op', { finding: 'DEMO-1' }, async (ctx) => {
      await log.span('step', { n: 1 }, async (sp) => {
        await new Promise((r) => setTimeout(r, 1));
        sp.note({ done: true });
      });
      return ctx.ref;
    });
    // Assert
    expect(ref).toMatch(/^[0-9A-HJKMNP-TV-Z]{8}$/);
    expect(records.map((r) => r.event)).toEqual(['step.start', 'step.end']);
    expect(records.every((r) => r.ref === ref && r.finding === 'DEMO-1')).toBe(true);
    expect(records[1]?.fields).toMatchObject({ n: 1, done: true });
    expect(records[1]?.durMs).toBeGreaterThanOrEqual(0);
  });

  it('should write a fail line with the error code and rethrow when a span throws', async () => {
    // Arrange
    const records = capture();
    const log = getLogger('test');
    // Act
    const run = trace('op', {}, () => log.span('step', {}, () => { throw new AppError('E-TRK-401', 'bad token'); }));
    // Assert
    await expect(run).rejects.toBeInstanceOf(AppError);
    const fail = records.find((r) => r.event === 'step.fail');
    expect(fail?.code).toBe('E-TRK-401');
    expect(fail?.fields.detail).toBe('bad token');
    expect(fail?.exc).toContain('AppError');
  });

  it('should never write a registered secret or a sensitive field when they are logged', async () => {
    // Arrange
    const records = capture();
    registerSecret('s3cr3t-value-123');
    // Act
    await trace('op', {}, () => getLogger('t').info('x', 'token is s3cr3t-value-123', { password: 'p', header: 'Bearer abcdefghijk' }));
    // Assert
    const text = JSON.stringify(records);
    expect(text).not.toContain('s3cr3t-value-123');
    expect(text).not.toContain('abcdefghijk');
    expect(records[0]?.fields.password).toBe(MASK);
  });

  it('should add baggage fields to every line when baggage is set', async () => {
    // Arrange
    const records = capture();
    // Act
    await trace('op', {}, () => withBaggage({ finding: 'DEMO-2' }, () => getLogger('t').info('x')));
    // Assert
    expect(records[0]?.finding).toBe('DEMO-2');
  });
});
