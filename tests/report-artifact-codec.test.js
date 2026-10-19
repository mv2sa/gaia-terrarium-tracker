'use strict';

const zlib = require('zlib');
const {
  encodeReportArtifact,
  decodeReportArtifact,
  isReportArtifact,
  ARTIFACT_HEADER_V1,
  DEFAULT_ENCODED_LIMIT,
  DEFAULT_DECODED_LIMIT
} = require('../lib/report-artifact-codec');

describe('report-artifact-codec: reversible compression, bounds, and corruption handling', () => {
  const sampleRecord = {
    contract_version: 'keeper-report-latest-v1',
    scope: { id: 'encl-test', kind: 'enclosure' },
    status: 'saved',
    saved_at: '2026-10-18T12:00:00.000Z',
    report: {
      contract_version: 'keeper-report-v1',
      markdown: '# Full Report\r\n\nExact unicode: 🦎 🐸 爬虫類, accents: é, à, ç, ü.\n',
      sections: [{ id: 'summary', title: 'Summary', markdown: 'All stable.' }]
    }
  };

  test('isReportArtifact accurately identifies magic prefix', () => {
    expect(isReportArtifact(null)).toBe(false);
    expect(isReportArtifact(undefined)).toBe(false);
    expect(isReportArtifact('string-not-buffer')).toBe(false);
    expect(isReportArtifact(12345)).toBe(false);
    expect(isReportArtifact({})).toBe(false);
    expect(isReportArtifact(Buffer.alloc(5))).toBe(false);
    expect(isReportArtifact(Buffer.from('{"plain":"json"}'))).toBe(false);
    expect(isReportArtifact(Buffer.from('KEEPER_REPORT_ARTIFACT_V1\n'))).toBe(true);
    expect(isReportArtifact(ARTIFACT_HEADER_V1)).toBe(true);
  });

  test('encodeReportArtifact roundtrips with decodeReportArtifact preserving whole snapshot deep equality', () => {
    const encoded = encodeReportArtifact(sampleRecord);
    expect(Buffer.isBuffer(encoded)).toBe(true);
    expect(isReportArtifact(encoded)).toBe(true);
    expect(encoded.subarray(0, ARTIFACT_HEADER_V1.length).equals(ARTIFACT_HEADER_V1)).toBe(true);

    const decoded = decodeReportArtifact(encoded);
    expect(decoded).toEqual(sampleRecord);
    expect(decoded.report.markdown).toBe(sampleRecord.report.markdown);
  });

  test('validates positive safe integer limits at API boundaries', () => {
    // encode limit validations
    expect(() => encodeReportArtifact(sampleRecord, { maxEncodedBytes: 0 }))
      .toThrow(expect.objectContaining({ code: 'REPORT_SAVE_FAILED' }));
    expect(() => encodeReportArtifact(sampleRecord, { maxEncodedBytes: -10 }))
      .toThrow(expect.objectContaining({ code: 'REPORT_SAVE_FAILED' }));
    expect(() => encodeReportArtifact(sampleRecord, { maxEncodedBytes: Number.POSITIVE_INFINITY }))
      .toThrow(expect.objectContaining({ code: 'REPORT_SAVE_FAILED' }));
    expect(() => encodeReportArtifact(sampleRecord, { maxEncodedBytes: 'not-int' }))
      .toThrow(expect.objectContaining({ code: 'REPORT_SAVE_FAILED' }));
    expect(() => encodeReportArtifact(sampleRecord, { maxDecodedBytes: 0 }))
      .toThrow(expect.objectContaining({ code: 'REPORT_SAVE_FAILED' }));
    expect(() => encodeReportArtifact(sampleRecord, { maxDecodedBytes: -1 }))
      .toThrow(expect.objectContaining({ code: 'REPORT_SAVE_FAILED' }));
    expect(() => encodeReportArtifact(sampleRecord, { maxDecodedBytes: Number.NaN }))
      .toThrow(expect.objectContaining({ code: 'REPORT_SAVE_FAILED' }));

    // decode limit validations
    const validBuf = encodeReportArtifact(sampleRecord);
    expect(() => decodeReportArtifact(validBuf, { maxEncodedBytes: 0 }))
      .toThrow(expect.objectContaining({ code: 'REPORT_LATEST_CORRUPT' }));
    expect(() => decodeReportArtifact(validBuf, { maxEncodedBytes: -5 }))
      .toThrow(expect.objectContaining({ code: 'REPORT_LATEST_CORRUPT' }));
    expect(() => decodeReportArtifact(validBuf, { maxEncodedBytes: Number.POSITIVE_INFINITY }))
      .toThrow(expect.objectContaining({ code: 'REPORT_LATEST_CORRUPT' }));
    expect(() => decodeReportArtifact(validBuf, { maxDecodedBytes: 0 }))
      .toThrow(expect.objectContaining({ code: 'REPORT_LATEST_CORRUPT' }));
    expect(() => decodeReportArtifact(validBuf, { maxDecodedBytes: Number.NaN }))
      .toThrow(expect.objectContaining({ code: 'REPORT_LATEST_CORRUPT' }));
  });

  test('encodeReportArtifact fails with REPORT_SAVE_FAILED if serialization produces non-string or throws', () => {
    expect(() => encodeReportArtifact(undefined))
      .toThrow(expect.objectContaining({ code: 'REPORT_SAVE_FAILED' }));

    const circular = {};
    circular.self = circular;
    expect(() => encodeReportArtifact(circular))
      .toThrow(expect.objectContaining({ code: 'REPORT_SAVE_FAILED' }));

    const bigintRecord = { value: 12345678901234567890n };
    expect(() => encodeReportArtifact(bigintRecord))
      .toThrow(expect.objectContaining({ code: 'REPORT_SAVE_FAILED' }));
  });

  test('encodeReportArtifact maps compression failure to REPORT_SAVE_FAILED', () => {
    const origGzipSync = zlib.gzipSync;
    try {
      zlib.gzipSync = () => { throw new Error('simulated zlib failure'); };
      expect(() => encodeReportArtifact(sampleRecord))
        .toThrow(expect.objectContaining({ code: 'REPORT_SAVE_FAILED' }));
    } finally {
      zlib.gzipSync = origGzipSync;
    }
  });

  test('encodeReportArtifact enforces maxDecodedBytes and maxEncodedBytes limits', () => {
    // Exceed decoded limit
    expect(() => encodeReportArtifact(sampleRecord, { maxDecodedBytes: 50 }))
      .toThrow(expect.objectContaining({ code: 'REPORT_SAVE_TOO_LARGE' }));

    // Exceed encoded limit
    expect(() => encodeReportArtifact(sampleRecord, { maxEncodedBytes: 30 }))
      .toThrow(expect.objectContaining({ code: 'REPORT_SAVE_TOO_LARGE' }));
  });

  test('decodeReportArtifact fails closed on non-Buffer input or oversized buffer', () => {
    expect(() => decodeReportArtifact(null))
      .toThrow(expect.objectContaining({ code: 'REPORT_LATEST_CORRUPT' }));
    expect(() => decodeReportArtifact('not-a-buffer'))
      .toThrow(expect.objectContaining({ code: 'REPORT_LATEST_CORRUPT' }));

    const validBuf = encodeReportArtifact(sampleRecord);
    expect(() => decodeReportArtifact(validBuf, { maxEncodedBytes: 20 }))
      .toThrow(expect.objectContaining({ code: 'REPORT_LATEST_TOO_LARGE' }));
  });

  test('decodeReportArtifact rejects unsupported or truncated artifact header', () => {
    const v99Header = Buffer.from('KEEPER_REPORT_ARTIFACT_V99\n');
    const fakePayload = zlib.gzipSync(Buffer.from('{"hello":"world"}'));
    const unknownVersionArtifact = Buffer.concat([v99Header, fakePayload]);

    expect(() => decodeReportArtifact(unknownVersionArtifact))
      .toThrow(expect.objectContaining({ code: 'REPORT_LATEST_CORRUPT' }));

    // Starts with prefix but truncated before V1\n
    const truncatedHeader = Buffer.from('KEEPER_REPORT_ARTIFACT_');
    expect(() => decodeReportArtifact(truncatedHeader))
      .toThrow(expect.objectContaining({ code: 'REPORT_LATEST_CORRUPT' }));
  });

  test('decodeReportArtifact rejects truncated or corrupt compressed payload', () => {
    // Only header without payload
    expect(() => decodeReportArtifact(ARTIFACT_HEADER_V1))
      .toThrow(expect.objectContaining({ code: 'REPORT_LATEST_CORRUPT' }));

    // Header with corrupted gzip stream
    const corruptedStream = Buffer.concat([ARTIFACT_HEADER_V1, Buffer.from('not-valid-gzip-stream')]);
    expect(() => decodeReportArtifact(corruptedStream))
      .toThrow(expect.objectContaining({ code: 'REPORT_LATEST_CORRUPT' }));
  });

  test('decodeReportArtifact fails closed on decompression bomb exceeding maxDecodedBytes', () => {
    // 50KB payload compressed, tested with a 1KB decoded ceiling
    const largePayload = Buffer.alloc(50 * 1024, 'A');
    const compressed = zlib.gzipSync(largePayload);
    const bombArtifact = Buffer.concat([ARTIFACT_HEADER_V1, compressed]);

    expect(() => decodeReportArtifact(bombArtifact, { maxDecodedBytes: 1024 }))
      .toThrow(expect.objectContaining({ code: 'REPORT_LATEST_CORRUPT' }));
  });

  test('decodeReportArtifact rejects compressed payload containing invalid UTF-8 bytes (fatal TextDecoder)', () => {
    const invalidUtf8 = Buffer.from([0x7B, 0x22, 0x61, 0x22, 0x3A, 0x22, 0xFF, 0x22, 0x7D]); // {"a":"\xFF"}
    const compressed = zlib.gzipSync(invalidUtf8);
    const artifact = Buffer.concat([ARTIFACT_HEADER_V1, compressed]);

    expect(() => decodeReportArtifact(artifact))
      .toThrow(expect.objectContaining({ code: 'REPORT_LATEST_CORRUPT' }));
  });

  test('decodeReportArtifact rejects compressed payload containing valid UTF-8 but malformed JSON', () => {
    const malformedJson = Buffer.from('{not json at all');
    const compressed = zlib.gzipSync(malformedJson);
    const artifact = Buffer.concat([ARTIFACT_HEADER_V1, compressed]);

    expect(() => decodeReportArtifact(artifact))
      .toThrow(expect.objectContaining({ code: 'REPORT_LATEST_CORRUPT' }));
  });

  test('decodeReportArtifact transparently reads legacy plain JSON without rewriting and enforces decoded ceiling', () => {
    const legacyJson = JSON.stringify(sampleRecord);
    const legacyBuffer = Buffer.from(legacyJson, 'utf8');

    const decoded = decodeReportArtifact(legacyBuffer);
    expect(decoded).toEqual(sampleRecord);

    // Enforce maxDecodedBytes on legacy plain JSON
    expect(() => decodeReportArtifact(legacyBuffer, { maxDecodedBytes: 50 }))
      .toThrow(expect.objectContaining({ code: 'REPORT_LATEST_CORRUPT' }));
  });

  test('decodeReportArtifact rejects legacy plain JSON with invalid UTF-8 bytes', () => {
    const corruptedLegacy = Buffer.from([0x7B, 0x22, 0x6E, 0x6F, 0x74, 0x65, 0x22, 0x3A, 0x22, 0xFF, 0x22, 0x7D]);
    expect(() => decodeReportArtifact(corruptedLegacy))
      .toThrow(expect.objectContaining({ code: 'REPORT_LATEST_CORRUPT' }));
  });

  test('decodeReportArtifact rejects legacy plain JSON with malformed JSON syntax', () => {
    const brokenLegacy = Buffer.from('{ broken json }');
    expect(() => decodeReportArtifact(brokenLegacy))
      .toThrow(expect.objectContaining({ code: 'REPORT_LATEST_CORRUPT' }));
  });

  test('exports default encoded and decoded limit constants', () => {
    expect(DEFAULT_ENCODED_LIMIT).toBe(32 * 1024 * 1024);
    expect(DEFAULT_DECODED_LIMIT).toBe(512 * 1024 * 1024);
  });
});
