'use strict';

const fs = require('fs');
const os = require('os');
const path = require('path');
const { createCareScope } = require('../../tools/blue-whale/bw-c20-durable-admission/pilot-component-bootstrap-care');
const { createLengthService } = require('../../tools/blue-whale/bw-c20-durable-admission/pilot-length-native');
const { createPilotFileFixture } = require('../../tools/blue-whale/bw-c20-durable-admission/pilot-file-fixtures');

const PREFERENCE_NAME = 'resident-length-preferences.json';

// Real native preference generation followed by an explicitly synthetic unit hardlink pair.
function createPreferenceAdapterFixture({ terrariumId = 'pref-unit-terrarium' } = {}) {
  const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'bw-length-pref-adapter-')));
  fs.chmodSync(root, 0o700);
  const files = createPilotFileFixture({
    root: path.join(root, 'files'), terrariumId, historyRows: 0, careEnabled: false
  });
  const epoch = files.registry.contexts[terrariumId];
  const scope = createCareScope({ roots: files.roots, terrariumId, errorPrefix: 'LENGTH' });
  const careDir = path.join(files.roots.N, terrariumId, 'care');
  fs.mkdirSync(careDir, { recursive: true, mode: 0o700 });
  fs.chmodSync(careDir, 0o700);
  const sourcePath = path.join(careDir, PREFERENCE_NAME);
  const retainedDir = path.join(root, 'retained');
  fs.mkdirSync(retainedDir, { mode: 0o700 });
  const retainedPath = path.join(retainedDir, 'resident-length-preferences.retained.json');
  let initialBytes = null;
  let identity = null;

  async function generateNativePreference({ residentId, unit = 'mm', mutate = null } = {}) {
    if (initialBytes) throw new Error('unit preference fixture already generated');
    const service = createLengthService({ fs, scope, now: () => new Date('2026-10-12T12:00:00.000Z') });
    await service.preference({
      request: Object.freeze({ fixture: 'generated-pilot' }),
      query: { terrarium: terrariumId, resident_id: residentId },
      body: { context_epoch: epoch, unit }
    });
    if (mutate) {
      const doc = JSON.parse(fs.readFileSync(sourcePath, 'utf8'));
      mutate(doc);
      fs.writeFileSync(sourcePath, `${JSON.stringify(doc)}\n`, { mode: 0o600 });
    }
    fs.linkSync(sourcePath, retainedPath);
    fs.chmodSync(sourcePath, 0o600);
    initialBytes = fs.readFileSync(sourcePath);
    const stat = fs.lstatSync(sourcePath, { bigint: true });
    const parent = fs.lstatSync(careDir, { bigint: true });
    identity = Object.freeze({
      expectedDev: String(stat.dev), expectedIno: String(stat.ino),
      expectedParentDev: String(parent.dev), expectedParentIno: String(parent.ino)
    });
    return Object.freeze({ initialBytes: Buffer.from(initialBytes), identity });
  }

  function cleanup() {
    files.cleanup();
    fs.rmSync(root, { recursive: true, force: true });
  }

  return { root, files, scope, epoch, careDir, sourcePath, retainedPath,
    get initialBytes() { return initialBytes && Buffer.from(initialBytes); },
    get identity() { return identity; }, generateNativePreference, cleanup };
}

module.exports = { createPreferenceAdapterFixture };
