'use strict';

const fs = require('fs');
const path = require('path');
const os = require('os');
const crypto = require('crypto');
const Module = require('module');
const { execFileSync } = require('child_process');
const { createProviderState } = require('../lib/keeper-ai/provider-state');

// Pin the actual rollback reader/deleter, not a hand-written approximation.
const predecessorBlobs = {
  'lib/keeper-ai/state-file.js': '3287ca7458c0dca0c7b8298428a009d4329e1977',
  'lib/keeper-ai/state-store.js': '086ea4a0be328ba34b08b563351a629b51ed86a5',
  'lib/services/keeper-ai.js': 'd7ef55be8894816edfbcfc90803dc9bc3a6f8532'
};
function originalModule(relative, overrides = {}) {
  const filename = path.resolve(relative);
  const instance = new Module(filename, module);
  instance.filename = filename;
  instance.paths = Module._nodeModulePaths(path.dirname(filename));
  const baseRequire = instance.require.bind(instance);
  instance.require = name => Object.hasOwn(overrides, name) ? overrides[name] : baseRequire(name);
  instance._compile(execFileSync('git', ['cat-file', 'blob', predecessorBlobs[relative]], { encoding: 'utf8' }), filename);
  return instance.exports;
}

describe('exact predecessor refuses canonical provider ownership', () => {
  let root, notesDir;
  beforeEach(() => {
    root = fs.mkdtempSync(path.join(os.tmpdir(), 'keeper-rollback-refusal-'));
    notesDir = path.join(root, 'notes');
    fs.mkdirSync(notesDir);
  });
  afterEach(() => fs.rmSync(root, { recursive: true, force: true }));

  test.each(['valid', 'malformed', 'missing'])('old credential deletion cannot reset %s v2 or its ownership marker', condition => {
    const state = createProviderState({ notesDir, fs, path, crypto });
    state.ensure();
    const oldFile = path.join(notesDir, 'auth', 'keeper-ai-state.json');
    const v2File = path.join(notesDir, 'auth', state.V2_NAME);
    if (condition === 'malformed') fs.writeFileSync(v2File, '{invalid private bytes');
    if (condition === 'missing') fs.unlinkSync(v2File);
    const before = condition === 'missing' ? null : fs.readFileSync(v2File);
    const originalFile = originalModule('lib/keeper-ai/state-file.js');
    const originalStore = originalModule('lib/keeper-ai/state-store.js', { './state-file': originalFile });
    const { createKeeperAiService } = originalModule('lib/services/keeper-ai.js', {
      '../keeper-ai/state-store': originalStore
    });
    const fetch = jest.fn();
    const service = createKeeperAiService({ notesDir, fetch,
      resolveCurrentIdentity: () => ({ user: { id: 'owner', role: 'owner' } }) });
    expect(() => service.deleteKey({ req: {} })).toThrow(expect.objectContaining({ code: 'STATE_PATH_UNSAFE' }));
    expect(fs.readlinkSync(oldFile)).toBe(state.V2_NAME);
    if (before === null) expect(fs.existsSync(v2File)).toBe(false);
    else expect(fs.readFileSync(v2File)).toEqual(before);
    expect(fetch).not.toHaveBeenCalled();
  });
});
