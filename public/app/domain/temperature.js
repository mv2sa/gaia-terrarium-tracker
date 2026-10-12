// Pure temperature/unit conversion helpers extracted from public/app.js.
//
// These functions intentionally avoid any module-level state (e.g. the
// active terrarium config) so they can be tested in isolation and reused
// runtime behavior in the browser (see public/app.js for the delegation

function unitFromConfig(config) {
  return config?.temperatureUnit === 'f' ? 'f' : 'c';
}

function unitLabel(unit) {
  return unit === 'f' ? '°F' : '°C';
}

function convertTempC(value, unit) {
  if (value === null || value === undefined || !Number.isFinite(Number(value))) return null;
  const c = Number(value);
  return unit === 'f' ? (c * 9 / 5) + 32 : c;
}

function convertDeltaC(value, unit) {
  if (value === null || value === undefined || !Number.isFinite(Number(value))) return null;
  const c = Number(value);
  return unit === 'f' ? c * 9 / 5 : c;
}

function formatConvertedTempF(celsius) {
  const f = (Number(celsius) * 9 / 5) + 32;
  return String(Math.round(f));
}

function formatConvertedDeltaF(celsiusDelta) {
  const f = Number(celsiusDelta) * 9 / 5;
  const formatted = String(Math.round(f));
  return Number(celsiusDelta) > 0 && String(celsiusDelta).trim().startsWith('+') ? `+${formatted}` : formatted;
}

function looksLikeTemperatureDeltaContext(text, value, start, end) {
  if (String(value).trim().startsWith('+')) return true;
  const before = text.slice(Math.max(0, start - 28), start).toLowerCase();
  const after = text.slice(end, Math.min(text.length, end + 28)).toLowerCase();
  const immediateDeltaLeadIn = /(delta|gradient|spread|drift|difference|changed|change|warmed|cooled|rose|rising|risen|fell|falling|dropped|increased|decreased|higher|lower|flat)\s*(?:by|of|range|:|=|was|is|at)?\s*$/.test(before);
  const immediateRoomComparison = /^\s*(?:above|below)?\s*(?:vs|versus)\s+(?:the\s+)?room|^\s*(?:above|below)\s+ambient/.test(after);
  return immediateDeltaLeadIn || immediateRoomComparison;
}

function convertCelsiusTextToFahrenheit(text) {
  let out = String(text || '');
  out = out.replace(/([+-]?\d+(?:\.\d+)?)\s*[–-]\s*([+-]?\d+(?:\.\d+)?)\s*°C/g, (match, min, max, offset, source) => {
    const convert = looksLikeTemperatureDeltaContext(source, min, offset, offset + match.length)
      ? formatConvertedDeltaF
      : formatConvertedTempF;
    return `${convert(min)}–${convert(max)} °F`;
  });
  out = out.replace(/([+-]?\d+(?:\.\d+)?)\s*°C/g, (match, value, offset, source) => {
    const convert = looksLikeTemperatureDeltaContext(source, value, offset, offset + match.length)
      ? formatConvertedDeltaF
      : formatConvertedTempF;
    return `${convert(value)} °F`;
  });
  return out;
}

function displayTemperatureText(text, sourceUnit, unit) {
  return unit === 'f' && sourceUnit !== 'f'
    ? convertCelsiusTextToFahrenheit(text)
    : String(text || '');
}

export {
  unitFromConfig,
  unitLabel,
  convertTempC,
  convertDeltaC,
  formatConvertedTempF,
  formatConvertedDeltaF,
  looksLikeTemperatureDeltaContext,
  convertCelsiusTextToFahrenheit,
  displayTemperatureText
};
