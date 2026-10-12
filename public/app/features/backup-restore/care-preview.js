// File objects are immutable. Exact object identity rejects a different archive
// with identical name/size/mtime; the server also binds the archive's byte digest.
export function clearCarePreview(state) {
  state.restoreCarePreview = null;
  state.restoreCareGeneration = (state.restoreCareGeneration || 0) + 1;
}

export async function requestRestoreArchive(ctx, file, mode, apply, selectedFile, fallbackFilename = 'backup.zip') {
  const state = ctx.state;
  const saved = state.restoreCarePreview;
  const epoch = state.evidenceEpoch || 0;
  const scope = [state.activeTerrarium, state.demoModeActive, state.demoTerrariumId].join('|');
  if (!apply) clearCarePreview(state);
  const generation = state.restoreCareGeneration || 0;
  const current = () => generation === (state.restoreCareGeneration || 0) && epoch === (state.evidenceEpoch || 0)
    && scope === [state.activeTerrarium, state.demoModeActive, state.demoTerrariumId].join('|') && selectedFile() === file;
  try {
    if (apply && saved && (saved.file !== file || saved.mode !== mode || saved.epoch !== epoch || saved.scope !== scope || Date.now() - saved.at >= 15 * 60 * 1000 || Date.now() < saved.at)) {
      throw new Error('The archive or restore context changed. Run Dry Run again before applying.');
    }
    const body = new FormData();
    body.append('archive', file, file.name || fallbackFilename);
    body.append('mode', mode);
    if (apply && saved?.token) body.append('care_preimage_token', saved.token);
    const response = await ctx.deps.fetch(apply ? '/api/backup/restore/apply' : '/api/backup/restore/dry-run', { method: 'POST', body });
    const data = await response.json().catch(() => ({}));
    if (!current()) throw new Error('The archive or restore context changed. Run Dry Run again.');
    if (!response.ok) throw Object.assign(new Error(data.error || 'Restore request failed.'), { code: data.code });
    if (!apply && typeof data.care_preimage_token === 'string' && data.care_preimage_token) {
      state.restoreCarePreview = { token: data.care_preimage_token, file, mode, epoch, scope, at: Date.now() };
    }
    if (apply) clearCarePreview(state);
    return data;
  } catch (error) {
    if (generation === (state.restoreCareGeneration || 0)) clearCarePreview(state);
    throw error;
  }
}
