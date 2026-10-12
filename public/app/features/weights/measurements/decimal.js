export function validMeasurement(value) {
  return typeof value === 'string' && /^\d{1,12}(?:\.\d{1,6})?$/.test(value) && /[1-9]/.test(value);
}
export function decimal(value) {
  if (typeof value !== 'string' || !/^\d+(?:\.\d+)?$/.test(value)) throw new Error('Invalid decimal');
  const [whole, fraction = ''] = value.split('.');
  return { integer: BigInt(whole + fraction), scale: 10n ** BigInt(fraction.length) };
}
export function plain(integer, places) {
  const digits = integer.toString().padStart(places + 1, '0');
  return places ? `${digits.slice(0, -places)}.${digits.slice(-places)}`.replace(/\.?0+$/, '') : digits;
}
export function displayMeasurement(value, unit, sourceUnit, entered, factors, placesByUnit) {
  if (!factors[unit] || !factors[sourceUnit]) throw new Error('Unknown measurement unit');
  const { integer, scale } = decimal(value);
  if (entered && sourceUnit === unit) return plain(integer, (value.split('.')[1] || '').length);
  const places = placesByUnit[unit];
  const numerator = integer * factors[sourceUnit] * 10n ** BigInt(places);
  const denominator = scale * factors[unit];
  const rounded = (2n * numerator + denominator) / (2n * denominator);
  if (integer > 0n && rounded === 0n) return `<${plain(1n, places)}`;
  return plain(rounded, places);
}
export function plotMeasurement(value, unit, canonical, factors) {
  const { integer, scale } = decimal(value);
  return Number(integer * factors[canonical]) / Number(scale * factors[unit]);
}
export function axisLabel(value, unit, display) {
  const [coefficient, exponent = '0'] = String(Math.abs(value)).split('e');
  const [whole, fraction = ''] = coefficient.split('.');
  const digits = whole + fraction, point = whole.length + Number(exponent);
  const expanded = point <= 0 ? `0.${'0'.repeat(-point)}${digits}`
    : digits.padEnd(point, '0').slice(0, point) + (point < digits.length ? `.${digits.slice(point)}` : '');
  const label = display(expanded, unit, unit, false);
  if (value >= 0) return label;
  return label.startsWith('<') ? `>-${label.slice(1)}` : `-${label}`;
}
