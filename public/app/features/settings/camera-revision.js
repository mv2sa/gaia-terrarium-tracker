export const revisionHeader = 'X-Camera-Revision';

export function cameraRevision(response) {
  const revision = response.headers?.get(revisionHeader);
  if (!revision) throw new Error('Missing camera revision. Retry loading the saved settings.');
  return revision;
}

export async function waitForCameraWrite(pending) {
  // Bound the reload wait only. A timeout is not proof that the server stopped writing.
  let timer;
  try {
    await Promise.race([
      Promise.allSettled([pending]),
      new Promise((_, reject) => {
        timer = setTimeout(() => reject(new Error('The camera update outcome is unknown. Retry to recheck before making changes.')), 30000);
      })
    ]);
  } finally { clearTimeout(timer); }
}
