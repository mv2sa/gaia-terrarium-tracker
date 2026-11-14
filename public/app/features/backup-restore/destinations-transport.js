const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/;

function responseCode(data) {
  return typeof data?.code === 'string' && /^[A-Z0-9_]{1,80}$/.test(data.code) ? data.code : '';
}

function safeRequestMessage(status, code) {
  if (status === 401 || status === 403) return 'Your Owner session or permission changed. Sign in again before continuing.';
  if (status === 429) return 'The destination service is receiving too many requests. Wait, then refresh status.';
  if (status === 409 || code.includes('REVISION') || code.includes('SOURCE') || code.includes('CONFIG')
      || code.endsWith('_DESTINATION_UNAVAILABLE') || code.endsWith('_FILESYSTEM_UNSUPPORTED')) {
    return 'The source, destination configuration, or attempt changed. Refresh status; no alternate target was selected.';
  }
  return 'The server response could not be verified. The copy may still be running; reconcile the same attempt before trying anything else.';
}

export function destinationResponseFailure(response, data) {
  const code = responseCode(data);
  return Object.assign(new Error(safeRequestMessage(response.status, code)), { status: response.status, code });
}

export async function readDestinationResponse(response) {
  return response.json().catch(() => ({}));
}

export function newDestinationRequestId(win) {
  const cryptoApi = win?.crypto;
  try {
    const candidate = cryptoApi?.randomUUID?.();
    if (UUID.test(candidate || '')) return candidate;
  } catch (_) {
    // Secure random bytes below remain the only fallback.
  }
  if (typeof cryptoApi?.getRandomValues !== 'function') {
    throw new Error('Secure browser randomness is unavailable. No delivery request was sent.');
  }
  const bytes = new Uint8Array(16);
  try { cryptoApi.getRandomValues(bytes); }
  catch (_) { throw new Error('Secure browser randomness failed. No delivery request was sent.'); }
  bytes[6] = (bytes[6] & 0x0f) | 0x40;
  bytes[8] = (bytes[8] & 0x3f) | 0x80;
  const hex = [...bytes].map(byte => byte.toString(16).padStart(2, '0')).join('');
  return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}-${hex.slice(16, 20)}-${hex.slice(20)}`;
}

export function isDestinationAbortError(error) {
  return error?.name === 'AbortError';
}

export function pauseForDestinationPoll(milliseconds, signal) {
  return new Promise((resolve, reject) => {
    const finish = callback => {
      signal.removeEventListener('abort', abort);
      callback();
    };
    const timer = setTimeout(() => finish(resolve), milliseconds);
    const abort = () => {
      clearTimeout(timer);
      finish(() => reject(new DOMException('Aborted', 'AbortError')));
    };
    signal.addEventListener('abort', abort, { once: true });
  });
}
