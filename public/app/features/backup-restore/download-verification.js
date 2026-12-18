// Fetch checks the response body against the accepted job's SHA-256 before exposing it.
// This also works on LAN origins without Web Crypto and avoids a second archive-sized
// ArrayBuffer. Never retry a rejected transfer without integrity metadata.
export async function fetchVerifiedArchive(fetchArchive, job, signal) {
  const { job_id: id, sha256, bytes } = job;
  const size = bytes?.archive;
  const failure = () => new Error('The backup download could not be verified. No file was saved. Create a new backup to retry.');
  if (job.status !== 'ready' || typeof id !== 'string' || !id.trim() ||
      typeof sha256 !== 'string' || !/^[a-f0-9]{64}$/.test(sha256) || !Number.isSafeInteger(size) || size <= 0) throw failure();
  if (typeof Request !== 'function' || !('integrity' in Request.prototype)) {
    throw new Error('This browser cannot verify backup downloads. Use a browser with download integrity support.');
  }
  const digest = sha256.match(/../g).map(pair => Number.parseInt(pair, 16));
  const integrity = `sha256-${btoa(String.fromCharCode(...digest))}`;
  try {
    const response = await fetchArchive(`/api/backup/export/jobs/${encodeURIComponent(id)}/download`, { integrity, signal });
    if (!response.ok || response.headers.get('x-backup-sha256') !== sha256) throw failure();
    const blob = await response.blob();
    if (blob.size !== size) throw failure();
    return { blob, disposition: response.headers.get('content-disposition') || '' };
  } catch {
    throw failure();
  }
}
