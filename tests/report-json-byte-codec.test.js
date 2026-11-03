'use strict';

const { encodeReportArtifact, encodeReportJsonBytes, decodeReportArtifact } = require('../lib/report-artifact-codec');

describe('shared complete report JSON bytes', () => {
  test('uses the exact wire serialization for the existing lossless artifact format', () => {
    const record = { markdown: '# Complete evidence\n', telemetry: { windows: [1, 2, null], values: { humidity: 0.1 } } };
    const bytes = Buffer.from(JSON.stringify(record));
    expect(encodeReportJsonBytes(bytes)).toEqual(encodeReportArtifact(record));
    expect(decodeReportArtifact(encodeReportJsonBytes(bytes))).toEqual(record);
  });

  test('retains explicit encoded and decoded resource ceilings', () => {
    const bytes = Buffer.from('{"whole":"report"}');
    expect(() => encodeReportJsonBytes(bytes, { maxDecodedBytes: 1 })).toThrow(expect.objectContaining({ code: 'REPORT_SAVE_TOO_LARGE' }));
    expect(() => encodeReportJsonBytes(bytes, { maxEncodedBytes: 1 })).toThrow(expect.objectContaining({ code: 'REPORT_SAVE_TOO_LARGE' }));
    expect(() => encodeReportJsonBytes(bytes, { maxDecodedBytes: 0 })).toThrow(expect.objectContaining({ code: 'REPORT_SAVE_FAILED' }));
    expect(() => encodeReportJsonBytes('not a buffer')).toThrow(expect.objectContaining({ code: 'REPORT_SAVE_FAILED' }));
  });
});
