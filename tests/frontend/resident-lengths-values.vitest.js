import { expect, it } from 'vitest';
import { displayLength, lengthAxisLabel, plotLength, normalizeLengthLabel, labelError, validLengthProjection } from '../../public/app/features/weights/lengths/values.js';
import { lengthHistory, lengthRow } from './length-fixture.js';

it.each([['000120.500000', 'mm', 'mm', '120.5'], ['120.55', 'mm', 'cm', '12.06'], ['25.4', 'mm', 'in', '1'], ['0.000001', 'mm', 'cm', '<0.01'], ['0.000001', 'mm', 'in', '<0.001'], ['12.345678', 'cm', 'cm', '12.345678'], ['1.005', 'cm', 'mm', '10.1']])('displays exact %s %s in %s as %s without changing the input', (value, source, unit, expected) => {
  expect(displayLength(value, unit, source)).toBe(expected);
});
it('plot and axis conversion is display-only, half-up and supports tiny and large bounds', () => {
  expect(plotLength('25.4', 'in')).toBe(1); expect(plotLength('0.000001', 'in')).toBeGreaterThan(0);
  expect(lengthAxisLabel(12.345, 'cm')).toBe('12.35'); expect(lengthAxisLabel(1e-8, 'mm')).toBe('<0.1'); expect(lengthAxisLabel(-1e-8, 'mm')).toBe('>-0.1');
  expect(() => displayLength('1', 'g')).toThrow(); expect(() => displayLength('1e2', 'mm')).toThrow();
});
it('canonicalizes labels without touching numbers and rejects reserved, control and overlong labels', () => {
  expect(normalizeLengthLabel('  Cafe\u0301\t  width\n')).toBe('Café width');
  expect(labelError('Shell width')).toBe(''); expect(labelError('Total Length')).toContain('standard');
  for (const value of ['', 'a'.repeat(41), 'a\u202eb', 'a\u0000b']) expect(labelError(value)).not.toBe('');
});
it('validates complete metadata and explicit series while accepting structural historical labels without rewriting', () => {
  const rows = [lengthRow(), lengthRow('other', 'other', 'Cafe\u0301 width')];
  expect(validLengthProjection(lengthHistory(rows), null)).toBe(true); expect(validLengthProjection(lengthHistory(rows, 'svl'), 'svl')).toBe(true);
  expect(validLengthProjection(lengthHistory(rows, 'other:Cafe\u0301 width'), 'other:Cafe\u0301 width')).toBe(true);
  for (const extra of [{ revision: 'bad' }, { skipped_lines: -1 }, { bounds: { first: '2026-01-01', last: '2026-01-01' } }, { series: [{ measurement_type: 'svl', measurement_label: 'bad', series_key: 'svl', total: 1 }] }, { series: [{ measurement_type: 'other', measurement_label: '\u0000', series_key: 'other:\u0000', total: 1 }] }]) expect(validLengthProjection(lengthHistory(rows, null, extra), null)).toBe(false);
  const malformed = { ...rows[0], source_unit: 'kg' }; expect(validLengthProjection(lengthHistory([malformed], 'svl'), 'svl')).toBe(false);
});
