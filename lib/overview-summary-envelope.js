'use strict';

const SUMMARY_SOURCE_MAX_BYTES = 32 * 1024 * 1024; // 32 MiB total across acquisition
const SUMMARY_SOURCE_MAX_ROWS = 100_000;
const SUMMARY_CACHE_MAX_LINE_BYTES = 1024 * 1024; // 1 MiB line

class SummarySourceOverflowError extends Error {
  constructor(message = 'Sensor history acquisition exceeded its resource envelope.', code = 'SENSOR_HISTORY_SOURCE_OVERFLOW') {
    super(message);
    this.name = 'SummarySourceOverflowError';
    this.code = code;
    this.status = 503;
  }
}

function createSummaryEnvelope({
  maxBytes = SUMMARY_SOURCE_MAX_BYTES,
  maxRows = SUMMARY_SOURCE_MAX_ROWS,
  maxLineBytes = SUMMARY_CACHE_MAX_LINE_BYTES
} = {}) {
  let acquiredBytes = 0;
  let acquiredRows = 0;

  return {
    maxBytes,
    maxRows,
    maxLineBytes,
    get acquiredBytes() { return acquiredBytes; },
    get acquiredRows() { return acquiredRows; },
    trackBytes(bytes) {
      if (typeof bytes === 'number' && Number.isFinite(bytes) && bytes > 0) {
        if (acquiredBytes + bytes > maxBytes) {
          throw new SummarySourceOverflowError(
            `Measured acquisition content exceeded ${maxBytes} byte budget (next contribution would reach ${acquiredBytes + bytes} bytes).`,
            'SENSOR_HISTORY_SOURCE_OVERFLOW'
          );
        }
        acquiredBytes += bytes;
      }
    },
    trackRows(rows) {
      if (typeof rows === 'number' && Number.isFinite(rows) && rows > 0) {
        if (acquiredRows + rows > maxRows) {
          throw new SummarySourceOverflowError(
            `Source rows exceeded ${maxRows} row budget (next result would reach ${acquiredRows + rows} rows).`,
            'SENSOR_HISTORY_SOURCE_OVERFLOW'
          );
        }
        acquiredRows += rows;
      }
    },
    checkLine(lineBytes) {
      if (typeof lineBytes === 'number' && lineBytes > maxLineBytes) {
        throw new SummarySourceOverflowError(
          `Cache line exceeded ${maxLineBytes} byte budget.`,
          'SENSOR_HISTORY_SOURCE_OVERFLOW'
        );
      }
    }
  };
}

module.exports = {
  SummarySourceOverflowError,
  createSummaryEnvelope
};
