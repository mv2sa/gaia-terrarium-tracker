import { reportFilename } from './view-model.js';

export function downloadReportFile(ctx, report) {
  const urlApi = ctx.deps.window?.URL || globalThis.URL;
  const url = urlApi.createObjectURL(new Blob([report.markdown], { type: 'text/markdown;charset=utf-8' }));
  const link = ctx.deps.document.createElement('a');
  link.href = url;
  link.download = reportFilename(report);
  ctx.deps.document.body.append(link);
  try { link.click(); }
  finally { link.remove(); urlApi.revokeObjectURL(url); }
}
