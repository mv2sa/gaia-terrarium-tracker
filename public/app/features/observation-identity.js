// Pure observation/upload identity, URL-scoping, and time-bucket helpers
// extracted from public/app.js. These operate only on plain
// strings/objects/dates (no DOM or module-level state) — anything that
// needed `activeTerrarium` now takes it as an explicit parameter — so they
// delegation seam there) without changing runtime behavior in the browser.

function pathBasename(filepath) {
  return String(filepath ?? '').split(/[\\/]/).pop();
}

function uploadedImageUrl(filepath, activeTerrarium) {
  const filename = encodeURIComponent(pathBasename(filepath || ''));
  const terrarium = activeTerrarium ? `?terrarium=${encodeURIComponent(activeTerrarium)}` : '';
  return `/api/images/uploaded/${filename}${terrarium}`;
}

function scopedUploadedImageUrl(value, activeTerrarium) {
  const raw = String(value || '');
  if (!raw) return '';
  if (raw.startsWith('/api/images/uploaded/')) {
    if (!activeTerrarium || /[?&]terrarium=/.test(raw)) return raw;
    return `${raw}${raw.includes('?') ? '&' : '?'}terrarium=${encodeURIComponent(activeTerrarium)}`;
  }
  if ((raw.includes('/photos/') || raw.includes('\\photos\\')) && pathBasename(raw).startsWith('uploaded_')) {
    return uploadedImageUrl(raw, activeTerrarium);
  }
  return raw;
}

// Helper to extract relative path under /timelapse
function pathRelativeTimelapse(filepath) {
  const demoPrefix = 'demo://assets/';
  if (String(filepath).startsWith(demoPrefix)) {
    return `demo-asset/${encodeURIComponent(String(filepath).slice(demoPrefix.length))}`;
  }
  const parts = filepath.split('/timelapse/');
  return parts.length > 1 ? parts[1] : pathBasename(filepath);
}

function observationIdentityParts(obs) {
  if (!obs || typeof obs !== 'object') return { image: '', time: '' };
  return {
    image: pathBasename(obs.image || ''),
    time: obs.image_time || obs.observation?.datetime || obs.observation?.timestamp || ''
  };
}

function hashObservationKey(value) {
  let hash = 0;
  const text = String(value ?? '');
  for (let i = 0; i < text.length; i += 1) {
    hash = ((hash << 5) - hash) + text.charCodeAt(i);
    hash |= 0;
  }
  return Math.abs(hash).toString(36);
}

function observationKey(obs) {
  const parts = observationIdentityParts(obs);
  return `${parts.image}|${parts.time}`;
}

function getObservationDate(obs) {
  const candidates = [
    obs?.image_time,
    obs?.observation?.datetime,
    obs?.timestamp
  ];
  for (const value of candidates) {
    if (!value) continue;
    const date = new Date(value);
    if (!Number.isNaN(date.getTime())) return date;
  }
  return null;
}

function getObservationBucket(obs) {
  const date = getObservationDate(obs);
  if (!date) {
    return {
      id: 'needs-timestamp-review',
      label: 'Needs timestamp review',
      sort: 99,
      review: true
    };
  }
  const hour = date.getHours();
  if (hour >= 6 && hour < 12) return { id: 'morning', label: 'Morning', detail: '6 AM-12 PM', sort: 1 };
  if (hour >= 12 && hour < 18) return { id: 'afternoon', label: 'Afternoon', detail: '12 PM-6 PM', sort: 2 };
  if (hour >= 18) return { id: 'evening', label: 'Evening', detail: '6 PM-12 AM', sort: 3 };
  return { id: 'night', label: 'Night', detail: '12 AM-6 AM', sort: 0 };
}

export {
  pathBasename,
  uploadedImageUrl,
  scopedUploadedImageUrl,
  pathRelativeTimelapse,
  observationIdentityParts,
  hashObservationKey,
  observationKey,
  getObservationDate,
  getObservationBucket
};
