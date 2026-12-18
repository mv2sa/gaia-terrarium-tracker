function attachmentFilename(response, format) {
  const disposition = response.headers.get('Content-Disposition') || '';
  const match = /^attachment; filename="(gaia-sensor-trends-[a-zA-Z0-9_-]{1,64}-(?:1d|7d|30d|90d|1y)-\d{4}-\d{2}-\d{2}\.(?:csv|json))"$/.exec(disposition);
  if (!match || !match[1].endsWith(`.${format}`)) return `gaia-sensor-trends.${format}`;
  return match[1];
}

export async function downloadTrends(ctx, token, format, current) {
  const params = new URLSearchParams({ terrarium: token.terrarium, format, range: token.range,
    date: token.date, as_of: token.asOf });
  const response = await ctx.deps.fetch(`/api/sensor-trends/export?${params}`, { signal: token.signal });
  const type = response.headers.get('Content-Type')?.split(';')[0];
  const expected = format === 'csv' ? 'text/csv' : 'application/json';
  if (!current() || !response.ok || response.redirected || type !== expected ||
      !response.headers.get('Content-Disposition')?.startsWith('attachment;')) {
    await response.body?.cancel();
    throw new Error('Download unavailable');
  }
  const body = await response.blob();
  if (!current()) return;
  const doc = ctx.deps.document ?? document;
  const win = ctx.deps.window ?? window;
  const link = doc.createElement('a');
  link.download = attachmentFilename(response, format);
  const url = win.URL.createObjectURL(body);
  try {
    link.href = url;
    doc.body.appendChild(link);
    link.click();
  } finally {
    link.remove();
    win.setTimeout(() => win.URL.revokeObjectURL(url), 1000);
  }
}
