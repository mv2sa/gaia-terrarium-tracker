'use strict';

const { createReportFailureTracker, sanitizeReportFailureDiagnostic, readReportDiagnosticProperty } = require('../lib/report-failure-diagnostic');
const { serializeIpcMessage, parseIpcMessage } = require('../lib/report-executor/ipc');
const vm = require('vm');

const secret = 'private-care-path-credential-sentinel';

describe('closed report failure evidence', () => {
  test.each([
    [new TypeError(secret), 'TypeError', 'unknown', 'programming'],
    [new RangeError(secret), 'RangeError', 'unknown', 'input'],
    [new SyntaxError(secret), 'SyntaxError', 'unknown', 'parse'],
    [new Error(secret), 'Error', 'unknown', 'unknown'],
    [new AggregateError([new Error(secret)], secret), 'AggregateError', 'unknown', 'unknown'],
    [{ name: 'PrivateException', code: 'SECRET_CODE', message: secret }, 'unknown', 'unknown', 'unknown'],
    [Object.assign(new Error(secret), { code: 'EACCES' }), 'Error', 'EACCES', 'permission'],
    [Object.assign(new Error(secret), { code: 'SQLITE_CORRUPT' }), 'Error', 'SQLITE_CORRUPT', 'source'],
    [Object.assign(new Error(secret), { code: 'ENOMEM' }), 'Error', 'ENOMEM', 'resource'],
    [Object.assign(new Error(secret), { code: 'REPORT_RECORD_INVALID' }), 'Error', 'REPORT_RECORD_INVALID', 'validation'],
    [null, 'unknown', 'unknown', 'unknown'], [42, 'unknown', 'unknown', 'unknown']
  ])('captures bounded name/code/category without free text: %#', (error, name, code, category) => {
    const tracker = createReportFailureTracker();
    tracker.mark('sections_build');
    expect(tracker.capture(error)).toEqual({ operation: 'sections_build', name, code, category, cause: null });
    expect(JSON.stringify(tracker.get())).not.toContain(secret);
  });

  test.each([
    'unknown', 'worker_execution', 'scope_validation', 'source_preparation', 'disk_capacity',
    'native_sqlite', 'snapshot_preparation', 'read_session', 'sensor_service',
    'dependency_construction', 'registry_resolution', 'compiler_construction', 'compiler_call',
    'resident_context', 'period_resolution', 'baseline_read', 'config_read', 'context_build',
    'reference_resolution', 'telemetry_acquisition', 'records_preparation', 'changes_compute',
    'collect_weights', 'collect_lengths', 'collect_notes', 'sections_build', 'markdown_assembly',
    'response_construction', 'response_validation', 'serialization', 'compression', 'spool_write'
  ])('retains a reviewed static operation: %s', operation => {
    const tracker = createReportFailureTracker(); tracker.mark(operation);
    expect(tracker.capture(new Error()).operation).toBe(operation);
  });

  test('first origin survives wrapper errors and caller mutation', () => {
    const notify = jest.fn(); const tracker = createReportFailureTracker({ notify });
    expect(tracker.get()).toBeNull();
    tracker.mark('collect_lengths');
    const error = new TypeError(secret, { cause: Object.assign(new Error(secret), { code: 'EIO', cause: new Error(secret) }) });
    const first = tracker.capture(error); first.operation = 'unknown'; first.cause.code = 'unknown';
    tracker.mark('compiler_call'); tracker.capture(new Error(secret));
    tracker.accept({ operation: 'private_operation', name: 'PrivateName' });
    expect(tracker.get()).toEqual({ operation: 'collect_lengths', name: 'TypeError', code: 'unknown', category: 'programming',
      cause: { name: 'Error', code: 'EIO', category: 'filesystem' } });
    expect(notify).toHaveBeenCalledTimes(1);
    expect(JSON.stringify(tracker.get())).not.toContain(secret);
  });

  test('callbacks cannot mutate retained evidence or replace failure', async () => {
    const throwing = createReportFailureTracker({ notify: () => { throw new Error(secret); } });
    expect(throwing.capture(new Error()).name).toBe('Error');
    const rejecting = createReportFailureTracker({ notify: diagnostic => {
      diagnostic.name = 'PrivateException'; return Promise.reject(new Error(secret));
    } });
    expect(rejecting.capture(new TypeError()).name).toBe('TypeError');
    await Promise.resolve();
    expect(rejecting.get().name).toBe('TypeError');
  });

  test('getters, proxies, toJSON and arbitrary properties never execute or leak', () => {
    const getter = jest.fn(() => { throw new Error(secret); });
    const error = Object.defineProperties({}, { name: { get: getter }, code: { get: getter }, cause: { get: getter },
      message: { get: getter }, stack: { get: getter }, toJSON: { value: getter } });
    const tracker = createReportFailureTracker(); tracker.mark(secret);
    expect(tracker.capture(error)).toEqual({ operation: 'unknown', name: 'unknown', code: 'unknown', category: 'unknown', cause: null });
    expect(getter).not.toHaveBeenCalled();
    const proxy = new Proxy({}, { getOwnPropertyDescriptor: getter });
    expect(sanitizeReportFailureDiagnostic(proxy).operation).toBe('unknown');
    expect(readReportDiagnosticProperty(proxy, 'name', true)).toBeUndefined();
    const prototypeProxy = new Proxy({}, { getPrototypeOf: getter });
    expect(readReportDiagnosticProperty(prototypeProxy, 'name', true)).toBeUndefined();
    expect(readReportDiagnosticProperty({ name: 'own' }, 'name', true)).toBe('own');
    expect(readReportDiagnosticProperty(Object.create(null), 'name', true)).toBeUndefined();
  });

  test.each([undefined, null, true, 12, secret, { operation: 'x'.repeat(100), name: 'x'.repeat(100), code: 'x'.repeat(100), cause: null }])(
    'malformed nested diagnostic has only fixed fallbacks: %#', value => {
      const diagnostic = sanitizeReportFailureDiagnostic(value);
      expect(diagnostic).toEqual({ operation: 'unknown', name: 'unknown', code: 'unknown', category: 'unknown', cause: null });
    });

  test('both directions reconstruct terminal errors before serialization', () => {
    const toJSON = jest.fn(() => { throw new Error(secret); });
    const message = { type: 'error', seq: 2, jobId: 'job-a', error: {
      code: 'REPORT_GENERATION_FAILED', message: secret, stack: secret, token: secret, toJSON,
      diagnostic: { operation: 'sections_build', name: 'TypeError', code: 'unknown', category: 'programming',
        cause: { name: 'Error', code: 'EACCES', category: 'permission', message: secret },
        scope_id: secret, request_id: secret, extra: 'x'.repeat(100000), toJSON }
    }, toJSON };
    const serialized = serializeIpcMessage(message);
    expect(() => parseIpcMessage(message)).toThrow();
    const parsed = parseIpcMessage(serialized);
    expect(parsed).toEqual(serialized);
    expect(parsed.error.message).toBe('Report operation failed: REPORT_GENERATION_FAILED');
    expect(parsed.error.diagnostic.operation).toBe('sections_build');
    expect(Buffer.byteLength(JSON.stringify(parsed.error.diagnostic))).toBeLessThan(1024);
    expect(JSON.stringify(parsed)).not.toContain(secret);
    expect(toJSON).not.toHaveBeenCalled();
    expect(parseIpcMessage(JSON.stringify(parsed))).toEqual(parsed);
  });

  test('error-field accessors cannot confer a message or diagnostic', () => {
    const getter = jest.fn(() => { throw new Error(secret); });
    const error = Object.defineProperties({}, { code: { get: getter }, diagnostic: { get: getter }, message: { get: getter } });
    expect(() => parseIpcMessage({ type: 'error', seq: 2, jobId: 'job-a', error })).toThrow();
    expect(serializeIpcMessage({ type: 'error', seq: 2, jobId: 'job-a', error }).error)
      .toEqual({ code: 'REPORT_GENERATION_FAILED', message: 'Report operation failed: REPORT_GENERATION_FAILED' });
    expect(getter).not.toHaveBeenCalled();
  });

  test.each(['x'.repeat(65536), '\u0000'.repeat(12000), '🐸'.repeat(17000)])('received error bytes are bounded before normalization: %#', message => {
    expect(() => parseIpcMessage({ type: 'error', seq: 2, jobId: 'job-a', error: { code: 'REPORT_GENERATION_FAILED', message } }))
      .toThrow(expect.objectContaining({ code: 'IPC_PROTOCOL_ERROR' }));
  });

  test('received code/diagnostic overflow and unknown fields fail closed without toJSON', () => {
    expect(() => parseIpcMessage({ type: 'error', seq: 2, jobId: 'job-a', error: { code: 'x'.repeat(65537) } })).toThrow();
    expect(() => parseIpcMessage({ type: 'error', seq: 2, jobId: 'job-a', error: { diagnostic: { operation: 'x'.repeat(65537) } } })).toThrow();
    expect(() => parseIpcMessage({ type: 'error', seq: 2, jobId: 'job-a', error: { diagnostic: { extra: 'x'.repeat(100000) } } })).toThrow();
    const getter = jest.fn(() => { throw new Error(secret); });
    const proxy = new Proxy({}, { getPrototypeOf: getter });
    expect(() => parseIpcMessage({ type: 'error', seq: 2, jobId: 'job-a', error: { diagnostic: proxy } })).toThrow();
    expect(() => parseIpcMessage({ type: 'error', seq: 2, jobId: 'job-a', error: { message: { toJSON: getter } } })).toThrow();
    expect(getter).toHaveBeenCalledTimes(1);
  });

  test.each([null, true, 12, 'unclassified'])('received primitive diagnostic stays a bounded unknown fallback: %#', diagnostic => {
    const result = parseIpcMessage({ type: 'error', seq: 2, jobId: 'job-a', error: { diagnostic } });
    expect(result.error.diagnostic).toEqual({ operation: 'unknown', name: 'unknown', code: 'unknown', category: 'unknown', cause: null });
  });

  test.each([null, [], new Error(secret), Object.create({ secret }), undefined])('non-JSON received error shape is rejected without serialization: %#', error => {
    expect(() => parseIpcMessage({ type: 'error', seq: 2, jobId: 'job-a', error })).toThrow(expect.objectContaining({ code: 'IPC_PROTOCOL_ERROR' }));
  });

  test('null-prototype received JSON maps remain valid', () => {
    const error = Object.assign(Object.create(null), { code: 'REPORT_GENERATION_FAILED', message: 'ignored' });
    const frame = Object.assign(Object.create(null), { type: 'error', seq: 2, jobId: 'job-a', error });
    expect(parseIpcMessage(frame).error.code).toBe('REPORT_GENERATION_FAILED');
    expect(() => parseIpcMessage({ type: 'error', seq: 2, jobId: 'job-a', error: { diagnostic: [] } })).toThrow();
  });

  test('plain JSON received from a native or foreign realm preserves classified errors', () => {
    const frame = vm.runInNewContext('({type:"error",seq:2,jobId:"job-a",error:{code:"DATA_REPORT_RANGE_INVALID",message:"ignored",diagnostic:{operation:"period_resolution",name:"Error",code:"DATA_REPORT_RANGE_INVALID",category:"input",cause:null}}})');
    expect(Object.getPrototypeOf(frame)).not.toBe(Object.prototype);
    expect(parseIpcMessage(frame).error.code).toBe('DATA_REPORT_RANGE_INVALID');
  });

  test('foreign-root checks reject fake constructors and do not read accessor constructors', () => {
    const getter = jest.fn(() => { throw new Error(secret); });
    const accessorRoot = Object.defineProperty(Object.create(null), 'constructor', { get: getter });
    const fakeRoot = Object.assign(Object.create(null), { constructor: function PrivateConstructor() {} });
    const dataRoot = Object.assign(Object.create(null), { constructor: {} });
    for (const proto of [accessorRoot, fakeRoot, dataRoot]) {
      expect(() => parseIpcMessage({ type: 'error', seq: 2, jobId: 'job-a', error: Object.create(proto) })).toThrow();
    }
    expect(getter).not.toHaveBeenCalled();
  });
});
