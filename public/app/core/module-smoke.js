export function moduleSmoke(value = 'terrarium') {
  return `esm:${String(value).trim() || 'terrarium'}`;
}
