import { expect } from 'vitest';
import { experimentalIdentityKey } from '../../public/app/core/experimental-access.js';
import { syncExperimentalIdentity } from '../../public/app/features/experimental-features.js';
import { SELECTIVE_RESTORE_STORAGE_KEY as key } from '../../public/app/features/backup-restore/restore-session.js';
import { HASH, RESTORE_JOB, html, ownerContextState, response } from './backup-owner-test-fixtures.js';

const pointer = { id: RESTORE_JOB, sha256: HASH, mode: 'overwrite' };
const path = `/api/backup/restore/jobs/${RESTORE_JOB}`;
const header = 'X-Restore-Reload';
const absent = { error: 'Restore job not found.', code: 'RESTORE_JOB_NOT_FOUND' };
const stamp = 'a'.repeat(64);
const q = id => document.getElementById(id);
const saved = () => JSON.parse(localStorage.getItem(key));
const save = value => localStorage.setItem(key, JSON.stringify(value));
const output = () => q('restore-preview-output').textContent;
const released = 'Workspace reloaded. Editing can resume. The original restore outcome is still unknown. Check your records before making changes.';
const pendingMiss = 'Finish restore still needs completion evidence. Editing stays paused. Do not reapply.';
const heldMiss = 'Restore outcome unknown. Editing stays paused. Do not reapply.';
const retryCopy = ' Use Refresh restore status to check again.';
const visible = el => !el.closest('[hidden], [inert], [aria-hidden="true"]');
const section = () => q('data-protection-section');
const actions = () => ['btn-restore-dry-run', 'btn-restore-apply', 'btn-staged-restore-cancel', 'btn-staged-restore-refresh']
  .map(q).filter(el => visible(el) && !el.disabled).map(el => el.textContent);

function expectNotice(copy, available = []) {
  const result = q('restore-preview-output');
  expect(visible(result)).toBe(true);
  expect(result.textContent).toBe(copy);
  expect(result.compareDocumentPosition(q('backup-media-merge')) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
  const live = [...section().querySelectorAll('[aria-live="polite"], [role="status"]')].filter(el => visible(el) && el.textContent.trim());
  expect(live.filter(el => /restore|archive|editing|status to check/i.test(el.textContent))).toEqual([result]);
  const text = [...section().querySelectorAll('p, pre')].filter(visible).map(el => el.textContent).join(' ');
  expect(text).not.toMatch(/(?:archive|restores?) remains? available|waiting on the server|Download a ZIP|Preview and confirm|original upload stays/i);
  expect(actions()).toEqual(available);
}

function shell(ctx, work, paint = syncExperimentalIdentity) {
  Object.assign(ctx.state.experimentalFeatures, { bound: true, demoActive: false, errors: {}, workspaceGeneration: ctx.state.demoWorkspaceGeneration });
  ctx.deps.experimentalWorkStatus = () => ({ blue_whale: work() });
  ctx.actions = { ...ctx.actions, syncExperimentalIdentity: () => paint(ctx) };
  return ctx.actions.syncExperimentalIdentity;
}

function setup() {
  document.body.innerHTML = `${html}<form id="baseline-form"><input id="care" value="current"></form><form id="config-form" inert></form>`;
  q('data-protection-section').hidden = false;
  const state = { ...ownerContextState(), activeTerrarium: 'fern', terrariumsRegistry: [{ id: 'fern' }, { id: 'orchid' }],
    registryReadinessKnown: true, registryReadinessScope: 'real', registryNeedsSetup: false,
    registryReadinessGeneration: 1, registryRequestSequence: 1, settingsFormGeneration: 1 };
  const ctx = { state, deps: { document, window } };
  Object.assign(state.experimentalFeatures, { authorityVerified: true, identity: experimentalIdentityKey(ctx) });
  return ctx;
}

function miss(options, value = stamp) {
  const encoded = options.headers?.[header];
  const headers = new Headers({ 'Cache-Control': 'private, no-store' });
  if (encoded) headers.set(header, `${JSON.parse(decodeURIComponent(encoded))[0]}.${value}`);
  return { ...response(absent, false, 404), headers };
}

function held(value = true) {
  expect(q('baseline-form').hasAttribute('inert')).toBe(value);
  expect(q('config-form').hasAttribute('inert')).toBe(true);
  expect(document.querySelectorAll('[data-restore-editor-hold]')).toHaveLength(Number(value));
}

export { pointer, path, header, absent, stamp, q, saved, save, output, released, pendingMiss, heldMiss, retryCopy, visible, section, actions, expectNotice, shell, setup, miss, held };
