const PRESERVED = 'This attempt did not replace the saved report.';
const CHECK = 'Check the saved report before generating again.';
const CONTEXT = 'Saved enclosure information could not be read for this report. Reload the enclosure and try again. This attempt did not save a report.';
const SCOPE = 'This enclosure is unavailable for reports. Select a registered enclosure in the header and try again.';
const ACTIVE = 'A report is already being generated for this enclosure. Wait, then check the saved report.';
const KNOWN = Object.freeze({
  RESTORED_INSTALLATION_READ_ONLY: ['This restored installation is read-only. Reports cannot be saved to disk, but you can view and download a historical report instead.', false],
  DATA_REPORT_RANGE_INVALID: ['The server could not use this date range. Review the dates and generate again.', false],
  REPORT_SCOPE_REQUIRED: [SCOPE, false],
  REPORT_SCOPE_UNAVAILABLE: [SCOPE, false],
  RESIDENT_CONTEXT_UNAVAILABLE: [CONTEXT, false],
  RESIDENT_CONTEXT_AMBIGUOUS: [CONTEXT, false],
  REPORT_GENERATION_BUSY: [`The report could not be started because the server is busy. ${PRESERVED} Wait, then try again.`, false],
  REPORT_GENERATION_FAILED: [`The report could not be completed. ${PRESERVED} Try again. If it keeps failing, include the error code when reporting the problem.`, false],
  REPORT_VALIDATION_FAILED: ['The report did not pass its format checks and was not saved. If this happens again, include the error code when reporting the problem.', false],
  REPORT_SAVE_TOO_LARGE: [`The complete report exceeded a storage limit and was not saved. ${PRESERVED} Try again. If it keeps failing, include the error code when reporting the problem.`, false],
  REPORT_SAVE_FAILED: [`The report could not be saved. ${PRESERVED} Reload the saved report or try again.`, false],
  REPORT_SAVE_UNCERTAIN: [`The report may have been saved, but saving could not be confirmed. ${CHECK}`, true],
  REPORT_GENERATION_IN_PROGRESS: [ACTIVE, true],
  REPORT_IN_PROGRESS: [ACTIVE, true],
  REPORT_RESTORE_BLOCKED: ['Report storage is temporarily unavailable. Wait, then check the saved report before trying again.', true]
});

export function reportFailure(error) {
  const code = typeof error?.code === 'string' ? error.code : null;
  if (Object.hasOwn(KNOWN, code)) {
    const [message, checkFirst] = KNOWN[code];
    return { message, checkFirst, supportCode: code };
  }
  // Local UI references describe what the browser observed, not a server save guarantee.
  const supportCode = code === 'REPORT_TIMEOUT' ? 'REPORT_TIMEOUT'
    : code === 'REPORT_RESPONSE_UNREADABLE' ? 'REPORT_RESPONSE_UNREADABLE'
      : error?.message === 'REPORT_RESPONSE_INVALID' ? 'REPORT_RESPONSE_INVALID' : 'REPORT_RESULT_UNCONFIRMED';
  const message = supportCode === 'REPORT_TIMEOUT'
    ? `No report result was received within 20 minutes. The request may still be running, or the report may have been saved. ${CHECK}`
    : supportCode === 'REPORT_RESPONSE_UNREADABLE' || supportCode === 'REPORT_RESPONSE_INVALID'
      ? `The report response could not be read. The report may have been saved. ${CHECK}`
      : `The result of this report request could not be confirmed. It may have been saved. ${CHECK}`;
  return { message, checkFirst: true, supportCode };
}

export function showReportFailure(node, failure) {
  node.textContent = failure.message;
  if (failure.supportCode) {
    const code = node.ownerDocument.createElement('span');
    code.className = 'evidence-meta';
    code.textContent = `Error code: ${failure.supportCode}.`;
    node.append(code);
  }
  node.hidden = false;
  const row = node.ownerDocument?.getElementById?.('reports-error-troubleshoot');
  const btn = node.ownerDocument?.getElementById?.('btn-reports-error-troubleshoot');
  if (row && btn) {
    btn.dataset.triggerCode = failure.supportCode || '';
    row.hidden = false;
  }
}

export function latestFailureMessage(error) {
  if (['REPORT_SCOPE_REQUIRED', 'REPORT_SCOPE_UNAVAILABLE'].includes(error?.code)) return SCOPE;
  if (error?.code === 'REPORT_RESTORE_BLOCKED') return 'Report storage is temporarily unavailable. Wait, then try loading the saved report again.';
  return 'The saved report could not be loaded. Try loading it again. This check did not request a new report.';
}
