export const revisionHeader = 'X-Camera-Revision';
const pending = new Map();
const fallback = new Map();

// Remember only the non-secret revision, before dispatch, so a page reload
// can fence a lost request. Storage-disabled tabs retain in-memory recovery.
function remember(id, revision) {
  const key = `camera.pending.${id}`;
  try {
    if (revision) sessionStorage.setItem(key, revision);
    else sessionStorage.removeItem(key);
    fallback.delete(id);
  } catch {
    fallback.set(id, revision);
  }
}

export function recoveryRevision(id) {
  if (fallback.has(id)) return fallback.get(id);
  try { return sessionStorage.getItem(`camera.pending.${id}`); }
  catch { return null; }
}

export function acceptSnapshot(id, response, recovering) {
  const revision = cameraRevision(response);
  if (revision === recovering) throw new Error('Camera recovery is incomplete. Retry before editing.');
  remember(id, null);
  return revision;
}

export async function trackCameraWrite(id, revision, send) {
  if (pending.has(id) || recoveryRevision(id)) throw new Error('A camera update is already in progress.');
  remember(id, revision);
  const write = send();
  pending.set(id, write);
  try {
    const result = await write;
    if (pending.get(id) === write) remember(id, null);
    return result;
  } finally {
    if (pending.get(id) === write) pending.delete(id);
  }
}

export function cameraRevision(response) {
  const revision = response.headers?.get(revisionHeader);
  if (!revision) throw new Error('Missing camera revision. Retry loading the saved settings.');
  return revision;
}

export async function waitForCameraWrite(id) {
  const write = pending.get(id);
  if (!write) return;
  // Bound the reload wait only. A timeout is not proof that the server stopped writing.
  let timer;
  try {
    await Promise.race([
      Promise.allSettled([write]),
      new Promise((_, reject) => {
        timer = setTimeout(() => reject(new Error('The camera update outcome is unknown. Retry to recheck before making changes.')), 30000);
      })
    ]);
  } finally {
    clearTimeout(timer);
    // Retry can now explicitly fence the old revision, even if the network
    // promise never settles. A late completion cannot clear a newer write.
    if (pending.get(id) === write) pending.delete(id);
  }
}
