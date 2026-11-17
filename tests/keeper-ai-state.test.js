'use strict';

const fs = require('fs');
const os = require('os');
const path = require('path');
const { createStateStore, getUtcDay } = require('../lib/keeper-ai/state-store');
const { LIMITS, STATE_FILE_NAME } = require('../lib/keeper-ai/constants');

describe('Keeper AI state store', () => {
  let tmpDir;
  let notesDir;

  beforeEach(() => {
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'keeper-ai-state-test-'));
    notesDir = path.join(tmpDir, 'notes');
    fs.mkdirSync(notesDir, { recursive: true });
  });

  afterEach(() => {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  });

  test('requires notesDir', () => {
    expect(() => createStateStore({})).toThrow();
    const store = createStateStore({ notesDir: '' });
    expect(() => store.readState()).toThrow();
  });

  test('reads default state when file does not exist', () => {
    const store = createStateStore({ notesDir });
    const state = store.readState();
    expect(state).toEqual({
      key: null,
      key_revision: null,
      model: null,
      model_name: null,
      validated_key_revision: null,
      validated_model: null,
      validated_model_version: null,
      validated_contract: null,
      validation_block_reason: null,
      care_validation: null,
      enabled: false,
      daily_limit: LIMITS.DEFAULT_DAILY_LIMIT,
      config_epoch: 1,
      catalog_models: [],
      catalog_key_revision: null,
      usage: {
        day: expect.any(String),
        calls: 0,
        prompt_tokens: 0,
        tool_input_tokens: 0,
        output_tokens: 0,
        thinking_tokens: 0,
        unknown_usage_calls: 0
      }
    });
    expect(state.usage.day).toBe(store.getUtcDay());
  });

  test('writes state atomically with 0600 mode and reads it back', () => {
    const store = createStateStore({ notesDir });
    const initial = store.readState();
    initial.key = 'test-api-key-12345';
    initial.key_revision = 'rev-1';
    initial.model = 'gemini-2.5-flash';
    initial.model_name = 'Gemini 2.5 Flash';
    initial.validated_key_revision = 'rev-1';
    initial.validated_model = 'gemini-2.5-flash';
    initial.validated_model_version = '1.0';
    initial.validated_contract = store.validationContract;
    initial.enabled = true;
    initial.daily_limit = 50;
    initial.usage.calls = 5;

    store.writeState(initial);

    const stateFilePath = path.join(notesDir, 'auth', STATE_FILE_NAME);
    expect(fs.existsSync(stateFilePath)).toBe(true);

    const stat = fs.statSync(stateFilePath);
    expect(stat.mode & 0o777).toBe(0o600);

    const reloaded = store.readState();
    expect(reloaded.key).toBe('test-api-key-12345');
    expect(reloaded.key_revision).toBe('rev-1');
    expect(reloaded.model).toBe('gemini-2.5-flash');
    expect(store.isEffectivelyValidated(reloaded)).toBe(true);
    expect(reloaded.enabled).toBe(true);
    expect(reloaded.daily_limit).toBe(50);
    expect(reloaded.usage.calls).toBe(5);
  });

  test('sanitized DTO never exposes key', () => {
    const store = createStateStore({ notesDir });
    const state = store.readState();
    state.key = 'super-secret-key-that-must-never-leak';
    state.key_revision = 'rev-secret';
    state.model = 'gemini-2.5-flash';
    state.validated_key_revision = 'rev-secret';
    state.validated_model = 'gemini-2.5-flash';
    state.validated_contract = store.validationContract;
    state.enabled = true;

    const dto = store.toSanitizedDTO(state);
    expect(dto.configured).toBe(true);
    expect(dto.enabled).toBe(true);
    expect(dto.model).toBe('gemini-2.5-flash');
    expect(dto.validated).toBe(true);
    expect(dto.key).toBeUndefined();
    expect(JSON.stringify(dto)).not.toContain('super-secret-key');

    const demoDto = store.toSanitizedDTO(state, { demo: true });
    expect(demoDto.configured).toBe(false);
    expect(demoDto.enabled).toBe(false);
    expect(demoDto.model).toBeNull();
    expect(demoDto.demo).toBe(true);
    expect(demoDto.synthetic).toBe(true);
  });

  test('rejects symlink for auth directory', () => {
    const realAuth = path.join(tmpDir, 'real-auth');
    fs.mkdirSync(realAuth, { recursive: true, mode: 0o700 });
    const symlinkAuth = path.join(notesDir, 'auth');
    fs.symlinkSync(realAuth, symlinkAuth, 'dir');

    const store = createStateStore({ notesDir });
    expect(() => store.readState()).toThrow(/PATH_UNSAFE/);
  });

  test('rejects symlink for state file', () => {
    const authDir = path.join(notesDir, 'auth');
    fs.mkdirSync(authDir, { recursive: true, mode: 0o700 });
    const realFile = path.join(tmpDir, 'real-state.json');
    fs.writeFileSync(realFile, JSON.stringify({ key: 'foo' }), { mode: 0o600 });
    const symlinkFile = path.join(authDir, STATE_FILE_NAME);
    fs.symlinkSync(realFile, symlinkFile);

    const store = createStateStore({ notesDir });
    expect(() => store.readState()).toThrow(/PATH_UNSAFE/);
  });

  test('rejects state path if it is not a regular file', () => {
    const authDir = path.join(notesDir, 'auth');
    fs.mkdirSync(authDir, { recursive: true, mode: 0o700 });
    const statePath = path.join(authDir, STATE_FILE_NAME);
    fs.mkdirSync(statePath, { recursive: true, mode: 0o700 });

    const store = createStateStore({ notesDir });
    expect(() => store.readState()).toThrow(/PATH_UNSAFE/);
  });

  test('rejects state file if permissions are not 0600', () => {
    const authDir = path.join(notesDir, 'auth');
    fs.mkdirSync(authDir, { recursive: true, mode: 0o700 });
    const statePath = path.join(authDir, STATE_FILE_NAME);
    fs.writeFileSync(statePath, JSON.stringify({ key: 'foo' }), { mode: 0o666 });

    const store = createStateStore({ notesDir });
    expect(() => store.readState()).toThrow(/PATH_UNSAFE/);
  });

  test('handles corrupt JSON in state file by failing closed', () => {
    const authDir = path.join(notesDir, 'auth');
    fs.mkdirSync(authDir, { recursive: true, mode: 0o700 });
    const statePath = path.join(authDir, STATE_FILE_NAME);
    fs.writeFileSync(statePath, '{ malformed json: not valid', { mode: 0o600 });

    const store = createStateStore({ notesDir });
    expect(() => store.readState()).toThrow('STATE_CORRUPT');
  });

  test('handles non-object parsed state by failing closed', () => {
    const authDir = path.join(notesDir, 'auth');
    fs.mkdirSync(authDir, { recursive: true, mode: 0o700 });
    const statePath = path.join(authDir, STATE_FILE_NAME);
    fs.writeFileSync(statePath, '"just a string"', { mode: 0o600 });

    const store = createStateStore({ notesDir });
    expect(() => store.readState()).toThrow('STATE_CORRUPT');
  });

  test('performs daily rollover when day changes', () => {
    let mockTime = new Date('2026-10-14T10:00:00Z');
    const store = createStateStore({
      notesDir,
      clock: () => mockTime
    });

    const state = store.readState();
    state.usage.calls = 10;
    state.usage.prompt_tokens = 500;
    store.writeState(state);

    const reloadedSameDay = store.readState();
    expect(reloadedSameDay.usage.day).toBe('2026-10-14');
    expect(reloadedSameDay.usage.calls).toBe(10);

    // Advance clock to next day
    mockTime = new Date('2026-10-15T02:00:00Z');
    const rolledOver = store.readState();
    expect(rolledOver.usage.day).toBe('2026-10-15');
    expect(rolledOver.usage.calls).toBe(0);
    expect(rolledOver.usage.prompt_tokens).toBe(0);
    expect(rolledOver.usage.output_tokens).toBe(0);
  });

  test('getUtcDay handles Date objects or timestamps', () => {
    expect(getUtcDay(new Date('2026-10-15T12:00:00Z'))).toBe('2026-10-15');
    expect(getUtcDay(1760529600000)).toMatch(/^\d{4}-\d{2}-\d{2}$/);
  });

  test('handles corrupted token and limit numbers in state file by failing closed', () => {
    const authDir = path.join(notesDir, 'auth');
    fs.mkdirSync(authDir, { recursive: true, mode: 0o700 });
    const statePath = path.join(authDir, STATE_FILE_NAME);
    fs.writeFileSync(
      statePath,
      JSON.stringify({
        key: 'test',
        key_revision: 'rev-1',
        daily_limit: -1, // invalid -> throws STATE_CORRUPT
        usage: {
          day: '2026-10-15',
          calls: 0,
          prompt_tokens: 0,
          output_tokens: 0,
          thinking_tokens: 0,
          unknown_usage_calls: 0
        }
      }),
      { mode: 0o600 }
    );

    const store = createStateStore({ notesDir, clock: () => new Date('2026-10-15T12:00:00Z') });
    expect(() => store.readState()).toThrow('STATE_CORRUPT');
  });

  test('re-throws unexpected filesystem errors during verifyNoSymlinks', () => {
    const mockFsAuthErr = {
      ...fs,
      openSync: jest.fn().mockImplementation(() => {
        const err = new Error('EPERM: operation not permitted');
        err.code = 'EPERM';
        throw err;
      })
    };
    const s1 = createStateStore({ notesDir, fs: mockFsAuthErr });
    expect(() => s1.readState()).toThrow(/PATH_UNSAFE/);

    const mockFs = {
      ...fs,
      openSync: jest.fn().mockImplementation(() => {
        const err = new Error('EACCES: permission denied');
        err.code = 'EACCES';
        throw err;
      })
    };

    const store = createStateStore({ notesDir, fs: mockFs });
    expect(() => store.readState()).toThrow(/PATH_UNSAFE/);
  });
});
