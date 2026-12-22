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
  if (auth.enabled !== true || auth.authenticated !== true || !auth.user?.id || auth.user.id !== source.auth?.userId ||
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
  const generation = action === 'provision' ? source.inactiveDemoGeneration : source.demoWorkspaceGeneration;
  if (generation) options.headers = { 'X-Gaia-Demo-Generation': generation };
  const path = exit ? '/api/demo' : `/api/demo/${action}`;
  let response, data;
  try {
    response = await request(path, options);
    data = await response.json();
  } catch { /* A dropped or unreadable reply must leave the editors held. */ }
  const valid = exit ? data?.deleted === true : typeof data?.terrariumId === 'string' && data.terrariumId.trim() &&
    typeof data.generation === 'string' && data.generation.trim() && data.generation !== generation &&
    (action === 'provision' || data.terrariumId === source.demoTerrariumId);
  if (current() && response?.ok && valid) return data;
  // A missing transport reply does not even prove that the server finished.
  // Never replay a mutation or switch authority from an incomplete receipt.
  const noWrite = (response?.status === 409 && data?.code === 'DEMO_WORKSPACE_STALE') ||
    (response?.status === 401 && data?.code === 'DEMO_AUTH_REQUIRED') ||
    (response?.status === 403 && data?.code === 'DEMO_REQUIRES_LOCAL_AUTH');
  const refused = noWrite && current() && await stillOriginal(source, request).catch(() => false);
  const error = new Error(data?.error || 'Workspace change could not be verified. Reload before editing.');
  error.holdWorkspace = !refused || !current();
  throw error;
}

// A timeout can precede a late commit. Even when fresh reads still match the
// original workspace, offer only the text to copy, never a writable editor.
function offerNoteReview(doc, source, current, request) {
  if (!source.caretakerDrafts?.size && !source.caretakerResidentDrafts?.size) return;
  const button = doc.createElement('button');
  button.type = 'button';
  button.className = 'btn secondary';
  button.textContent = 'Review unsaved day notes before reloading';
  const output = doc.createElement('textarea');
  output.readOnly = true;
  output.hidden = true;
  output.className = 'form-control';
  output.rows = 5;
  output.setAttribute('aria-label', 'Unsaved day notes to copy');
  let generation = 0;
  const hide = () => { generation++; output.hidden = true; output.value = ''; };
  doc.defaultView.addEventListener('blur', hide);
  doc.addEventListener('visibilitychange', hide);
  button.addEventListener('click', async () => {
    hide();
    const attempt = generation;
    button.disabled = true;
    const verified = current() && await stillOriginal(source, request).catch(() => false);
    button.disabled = false;
    if (!verified || !current() || !source.caretakerDraftActor?.() || !doc.hasFocus() || attempt !== generation) {
      button.textContent = 'Could not verify the original workspace. Check again';
      return;
    }
    const entries = [...(source.caretakerDrafts || []), ...(source.caretakerResidentDrafts || [])];
    output.value = entries.map(([scope, draft]) => {
      const [, id, date] = /^(.*):(\d{4}-\d{2}-\d{2}):(?:enclosure|resident:.*)$/.exec(scope) || [];
      const name = source.terrariumsRegistry?.find(row => row.id === id)?.name || id;
      const title = [name, date, draft.residentName].filter(Boolean).join(' · ');
      const warning = draft.operation ? 'This note may already be saved. Check before entering it again.\n' : '';
      return `${title}\n${warning}${typeof draft === 'string' ? draft : draft.note}`;
    }).join('\n\n');
    output.hidden = false;
    output.focus();
    output.select();
  });
  doc.getElementById('app-loading-splash-retry').before(button, output);
}

export function holdWorkspaceForReload(doc, source, current, request) {
  source.demoRecoveryRequired = true;
  const splash = doc.getElementById('app-loading-splash');
  if (!splash) return;
  splash.dataset.state = 'failed';
  splash.hidden = false;
  doc.getElementById('app-loading-splash-title').textContent = 'Workspace unavailable';
  doc.getElementById('app-loading-splash-copy').textContent = 'The workspace may have changed. Reload to verify the account and enclosure list before editing.';
  offerNoteReview(doc, source, current, request);
  if (!source.demoModeActive) {
    const url = new URL(window.location.href);
    url.searchParams.delete('terrarium');
    url.searchParams.delete('reportScope');
    history.replaceState(null, '', url);
  }
  doc.getElementById('app-loading-splash-retry').focus();
}
