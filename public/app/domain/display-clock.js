// Presentation only: a wall clock is formatted as components, never assigned a timezone.
export function clockOptions(format = '12') {
  return { hourCycle: format === '24' ? 'h23' : 'h12' };
}

export function localClock(value, format = '12') {
  if (!/^(?:[01]\d|2[0-3]):[0-5]\d(?::[0-5]\d)?$/.test(value || '')) return value;
  if (format === '24') return value;
  const [hour, ...rest] = value.split(':');
  return `${Number(hour) % 12 || 12}:${rest.join(':')} ${Number(hour) < 12 ? 'AM' : 'PM'}`;
}
