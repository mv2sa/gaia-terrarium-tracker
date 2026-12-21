import { validateRegistryRead } from '../terrarium-manager/registry.js';

// Only reopen the outgoing editors after a refusal if fresh reads agree
// with the account, workspace and enclosure that still own those drafts.
async function stillOriginal(source, request) {
  const read = async path => {
    const reply = await request(path, { cache: 'no-store' });
    if (!reply.ok) throw new Error('Workspace unavailable');
    return reply.json();
  };
  const auth = await read('/api/auth/status');
  if (!auth.enabled || !auth.authenticated || !auth.user?.id || auth.user.id !== source.auth?.userId ||
      auth.user.role !== source.auth.role) return false;
  const demo = await read('/api/demo/status');
  if (demo.provisioned !== Boolean(source.demoModeActive) || demo.expired || demo.oversized) return false;
  if (demo.provisioned && (demo.terrariumId !== source.demoTerrariumId || demo.generation !== source.demoWorkspaceGeneration)) return false;
  const registry = await read('/api/terrariums');
  validateRegistryRead(registry, source.demoModeActive);
  return source.activeTerrarium ? registry.terrariums.some(row => row.id === source.activeTerrarium) : registry.needs_setup === true;
}

export async function changeDemoSession(source, action, current, request) {
  const exit = action === 'exit';
  const options = { method: exit ? 'DELETE' : 'POST' };
  if (action !== 'provision') options.headers = { 'X-Gaia-Demo-Generation': source.demoWorkspaceGeneration };
  const path = exit ? '/api/demo' : `/api/demo/${action}`;
  let response, data;
  try {
    response = await request(path, options);
    data = await response.json();
  } catch { /* A dropped or unreadable reply must leave the editors held. */ }
  const valid = exit ? data?.deleted === true : typeof data?.terrariumId === 'string' && data.terrariumId.trim() &&
    typeof data.generation === 'string' && data.generation.trim() && data.generation !== source.demoWorkspaceGeneration &&
    (action === 'provision' || data.terrariumId === source.demoTerrariumId);
  if (current() && response?.ok && valid) return data;
  // A missing transport reply does not even prove that the server finished.
  // Never replay a mutation or switch authority from an incomplete receipt.
  const refused = response && !response.ok && current() && await stillOriginal(source, request).catch(() => false);
  const error = new Error(data?.error || 'Workspace change could not be verified. Reload before editing.');
  error.holdWorkspace = !refused || !current();
  throw error;
}

export function holdWorkspaceForReload(doc, source) {
  source.demoRecoveryRequired = true;
  const splash = doc.getElementById('app-loading-splash');
  if (!splash) return;
  splash.dataset.state = 'failed';
  splash.hidden = false;
  doc.getElementById('app-loading-splash-title').textContent = 'Workspace unavailable';
  doc.getElementById('app-loading-splash-copy').textContent = 'The workspace may have changed. Reload to verify the account and enclosure list before editing.';
  if (!source.demoModeActive) {
    const url = new URL(window.location.href);
    url.searchParams.delete('terrarium');
    url.searchParams.delete('reportScope');
    history.replaceState(null, '', url);
  }
  doc.getElementById('app-loading-splash-retry').focus();
}
