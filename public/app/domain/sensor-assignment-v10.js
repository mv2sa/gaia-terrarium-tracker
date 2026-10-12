const LOGICAL_V1 = 'sensor-logical-series-browser-v1';
const LOGICAL_V2 = 'sensor-logical-series-browser-v2';
const PURPOSE_HEADER = 'X-Sensor-Purpose-Edit';

function headerValue(headers, name) {
  if (!headers) return null;
  if (typeof headers.get === 'function') return headers.get(name);
  const match = Object.keys(headers).find(key => key.toLowerCase() === name.toLowerCase());
  return match ? headers[match] : null;
}

function parseSensorMapCapabilities(headers) {
  const logicalHeader = headerValue(headers, 'X-Sensor-Logical-Series');
  const controlsHeader = headerValue(headers, 'X-Sensor-Assignment-Controls');
  const purposeHeader = headerValue(headers, PURPOSE_HEADER);
  const logicalSeriesAvailable = logicalHeader === 'available';
  const logicalSeriesUnavailable = logicalHeader === 'unavailable';
  const controlsRecognized = controlsHeader === 'enabled' || controlsHeader === 'disabled';
  const purposeV10Recognized = purposeHeader === 'enabled' || purposeHeader === 'disabled';
  const purposeLegacyRecognized = purposeHeader === 'unavailable' || purposeHeader === null;
  const malformed = !logicalSeriesAvailable && !logicalSeriesUnavailable
    || (logicalSeriesAvailable && !controlsRecognized)
    || (logicalSeriesAvailable && !purposeV10Recognized && !purposeLegacyRecognized)
    || (logicalSeriesUnavailable && (purposeHeader === 'enabled' || purposeHeader === 'disabled'));
  const browserV2Permitted = logicalSeriesAvailable && controlsRecognized && purposeV10Recognized;
  return Object.freeze({
    logicalHeader,
    controlsHeader,
    purposeHeader,
    logicalSeriesAvailable,
    assignmentControlsEnabled: logicalSeriesAvailable && controlsRecognized && controlsHeader === 'enabled',
    browserV2Permitted,
    requestedFormat: browserV2Permitted ? 'v2' : 'v1',
    purposeAdvertisedEnabled: browserV2Permitted && purposeHeader === 'enabled',
    generation: browserV2Permitted ? 'v10' : logicalSeriesAvailable ? 'v9' : logicalSeriesUnavailable ? 'v8' : 'unknown',
    malformed
  });
}

const validString = value => typeof value === 'string';
const validVersion = value => Number.isSafeInteger(value) && !Object.is(value, -0) && value >= 1;

function normalizeSeriesRow(row, format) {
  if (!row || typeof row !== 'object' || Array.isArray(row)) return null;
  const required = ['series_id', 'terrarium_id', 'recorded_label', 'name', 'purpose', 'name_version', 'status'];
  if (format === 'v2') required.push('purpose_version');
  if (required.some(key => !Object.hasOwn(row, key))) return null;
  if (Object.keys(row).length !== required.length) return null;
  if (!required.filter(key => !key.endsWith('_version')).every(key => validString(row[key]))) return null;
  if (!row.series_id || !row.terrarium_id || !validVersion(row.name_version)) return null;
  if (format === 'v2' && !validVersion(row.purpose_version)) return null;
  return Object.freeze({
    series_id: row.series_id,
    terrarium_id: row.terrarium_id,
    recorded_label: row.recorded_label,
    name: row.name,
    purpose: row.purpose,
    name_version: row.name_version,
    status: row.status,
    ...(format === 'v2' ? { purpose_version: row.purpose_version } : {})
  });
}

function parseLogicalSeriesProjection(payload, { format = 'v1', mapCapabilities, responseHeaders } = {}) {
  const expectedContract = format === 'v2' ? LOGICAL_V2 : LOGICAL_V1;
  const exactTopLevel = !!payload && typeof payload === 'object' && !Array.isArray(payload)
    && Object.keys(payload).length === 2 && Object.hasOwn(payload, 'contract_version') && Object.hasOwn(payload, 'series');
  const rows = Array.isArray(payload?.series) ? payload.series.map(row => normalizeSeriesRow(row, format)) : [];
  const documentValid = exactTopLevel && payload.contract_version === expectedContract
    && Array.isArray(payload.series) && rows.every(Boolean);
  const responsePurposeHeader = headerValue(responseHeaders, PURPOSE_HEADER);
  const expectedPurposeHeader = mapCapabilities?.purposeHeader ?? null;
  const headerConsistent = format === 'v2'
    ? (responsePurposeHeader === 'enabled' || responsePurposeHeader === 'disabled')
      && responsePurposeHeader === expectedPurposeHeader
    : responsePurposeHeader === null || responsePurposeHeader === 'unavailable';
  const purposeEditEnabled = documentValid && format === 'v2' && headerConsistent
    && mapCapabilities?.purposeAdvertisedEnabled === true && responsePurposeHeader === 'enabled';
  return Object.freeze({
    documentValid,
    headerConsistent,
    valid: documentValid && headerConsistent,
    format,
    contractVersion: documentValid ? expectedContract : validString(payload?.contract_version) ? payload.contract_version : null,
    responsePurposeHeader,
    purposeEditEnabled,
    series: documentValid ? rows : [],
    capabilityState: purposeEditEnabled ? 'enabled'
      : format === 'v1' && documentValid && headerConsistent ? 'v9'
        : format === 'v2' && documentValid && headerConsistent && responsePurposeHeader === 'disabled' ? 'v10-off'
          : 'malformed'
  });
}

function purposeTextError(value) {
  if (typeof value !== 'string') return 'Enter a Purpose.';
  if (value !== value.replace(/^[\x09\x0a\x0d\x20]+|[\x09\x0a\x0d\x20]+$/g, '')) {
    return 'Remove leading or trailing spaces.';
  }
  let count = 0;
  for (let i = 0; i < value.length; i += 1) {
    const code = value.charCodeAt(i);
    if (code >= 0xd800 && code <= 0xdbff) {
      const next = value.charCodeAt(i + 1);
      if (i + 1 >= value.length || next < 0xdc00 || next > 0xdfff) return 'Purpose contains an unsupported character.';
      i += 1;
    } else if (code >= 0xdc00 && code <= 0xdfff) {
      return 'Purpose contains an unsupported character.';
    } else if (code < 0x20 || code === 0x7f || (code >= 0x80 && code <= 0x9f)) {
      return 'Purpose cannot contain line breaks or control characters.';
    }
    count += 1;
  }
  if (!count || !/\S/u.test(value)) return 'Enter a Purpose.';
  if (count > 64) return 'Keep Purpose to 64 characters or fewer.';
  return '';
}

const validPurposeText = value => purposeTextError(value) === '';

function buildPurposeUpdateRequest({ operationId, basePurposeVersion, purpose }) {
  if (typeof operationId !== 'string' || !operationId || !validVersion(basePurposeVersion) || !validPurposeText(purpose)) {
    throw new TypeError('Invalid Purpose update request.');
  }
  return { operation_id: operationId, base_purpose_version: basePurposeVersion, purpose };
}

const purposeUpdatePath = seriesId => `/api/sensors/logical-series/${encodeURIComponent(seriesId)}/purpose`;
const isPurposeConflict = response => response?.status === 409;

export {
  parseSensorMapCapabilities,
  parseLogicalSeriesProjection,
  purposeTextError,
  buildPurposeUpdateRequest,
  purposeUpdatePath,
  isPurposeConflict
};
