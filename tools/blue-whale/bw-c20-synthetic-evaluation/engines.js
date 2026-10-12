'use strict';

const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const os = require('os');
const { spawnSync, spawn } = require('child_process');
const { runInstrumentedProcess } = require('./meter');
const { sanitizeEnv, normalizePath, runBoundedCommand, createSafetyError } = require('./safety');

const RESTIC_SHA256 = '20d4142678d0d95ec11a4759def1b73fd9190abc9ca19e4b62d067c0b387e639';
const BORG_SHA256 = '1410e28609be3080d0e3ab27a78f5c586a29fd0c75c2aa6415fcde1293bcd923';

function sha256OfFile(filePath) {
  const content = fs.readFileSync(filePath);
  return crypto.createHash('sha256').update(content).digest('hex');
}

function verifyBinary(binPath, expectedSha256) {
  if (!binPath || typeof binPath !== 'string') {
    throw createSafetyError('ENGINE_BIN_INVALID', 'Binary path must be a non-empty string.');
  }

  const normPath = normalizePath(path.resolve(binPath));
  if (!fs.existsSync(normPath)) {
    throw createSafetyError('ENGINE_BIN_NOT_FOUND', `Binary not found at: ${normPath}`);
  }

  const lstat = fs.lstatSync(normPath);
  if (lstat.isSymbolicLink()) {
    throw createSafetyError('ENGINE_BIN_SYMLINK', `Binary path is a forbidden symlink: ${normPath}`);
  }
  if (!lstat.isFile()) {
    throw createSafetyError('ENGINE_BIN_NOT_FILE', `Binary is not a regular file: ${normPath}`);
  }

  if (process.getuid && lstat.uid !== process.getuid()) {
    throw createSafetyError('ENGINE_BIN_OWNER_MISMATCH', `Binary owner UID (${lstat.uid}) does not match current process UID (${process.getuid()})`);
  }

  // Executable permissions
  if ((lstat.mode & 0o111) === 0) {
    throw createSafetyError('ENGINE_BIN_NOT_EXECUTABLE', `Binary is not executable: ${normPath}`);
  }
  if (lstat.mode & 0o022 || lstat.nlink !== 1 || fs.realpathSync(normPath) !== normPath) {
    throw createSafetyError('ENGINE_BIN_INSECURE', 'Binary must be canonical, single-link and not group/world writable');
  }

  // Pinned SHA-256 checksum verification
  const actualSha = sha256OfFile(normPath);
  if (actualSha !== expectedSha256) {
    throw createSafetyError(
      'ENGINE_BIN_CHECKSUM_MISMATCH',
      `Binary SHA-256 (${actualSha}) does not match pinned checksum (${expectedSha256})`
    );
  }

  // Preflight version check in isolated environment
  const versionArg = normPath.endsWith('restic') ? ['version'] : ['--version'];
  const probeHome = fs.mkdtempSync(path.join(os.tmpdir(), 'bw-c20-version-home-'));
  fs.chmodSync(probeHome, 0o700);
  let testRes;
  try {
    testRes = spawnSync(normPath, versionArg, {
      env: sanitizeEnv({ HOME: probeHome, TMPDIR: probeHome }),
      timeout: 5000,
      maxBuffer: 64 * 1024
    });
  } finally {
    fs.rmSync(probeHome, { recursive: true });
  }

  if (testRes.status !== 0) {
    throw createSafetyError('ENGINE_BIN_EXEC_FAILED', `Binary version preflight failed: ${testRes.stderr}`);
  }

  return {
    verified: true,
    path: normPath,
    sha256: actualSha,
    versionOutput: String(testRes.stdout || testRes.stderr).trim()
  };
}

class EngineContext {
  constructor({ engineName, toolsDir, scratchDir, commandRunner = runBoundedCommand }) {
    this.engineName = engineName;
    this.toolsDir = normalizePath(path.resolve(toolsDir));
    this.scratchDir = normalizePath(path.resolve(scratchDir));
    this.commandRunner = commandRunner;

    this.binPath = path.join(this.toolsDir, engineName);
    this.keysDir = path.join(this.scratchDir, 'keys', engineName);
    fs.mkdirSync(this.keysDir, { mode: 0o700, recursive: true });

    this.appRepo = path.join(this.scratchDir, 'repos', `${engineName}-app`);
    this.mediaRepo = path.join(this.scratchDir, 'repos', `${engineName}-media`);
    fs.mkdirSync(path.dirname(this.appRepo), { mode: 0o700, recursive: true });

    this.appKeyHolder = path.join(this.keysDir, 'app-key.txt');
    this.mediaKeyHolder = path.join(this.keysDir, 'media-key.txt');

    // Generate independent fake passphrases for each repo
    this.appPassphrase = `gaia-synthetic-fake-key-${crypto.randomBytes(16).toString('hex')}`;
    this.mediaPassphrase = `gaia-synthetic-fake-key-${crypto.randomBytes(16).toString('hex')}`;

    fs.writeFileSync(this.appKeyHolder, this.appPassphrase + '\n', { mode: 0o600 });
    fs.writeFileSync(this.mediaKeyHolder, this.mediaPassphrase + '\n', { mode: 0o600 });

    this.cacheDir = path.join(this.scratchDir, 'caches', engineName);
    fs.mkdirSync(this.cacheDir, { mode: 0o700, recursive: true });

    // Holders for exported keys for clean recovery
    this.appExportKeyHolder = path.join(this.keysDir, 'app-export-key.borg');
    this.mediaExportKeyHolder = path.join(this.keysDir, 'media-export-key.borg');
  }

  getEnv(modality = 'app', overrides = {}) {
    const isApp = modality === 'app';
    const keyHolder = isApp ? this.appKeyHolder : this.mediaKeyHolder;
    const passphrase = isApp ? this.appPassphrase : this.mediaPassphrase;

    const env = {
      HOME: this.cacheDir,
      TMPDIR: this.cacheDir
    };

    if (this.engineName === 'restic') {
      env.RESTIC_PASSWORD_FILE = keyHolder;
      env.RESTIC_CACHE_DIR = this.cacheDir;
    } else if (this.engineName === 'borg') {
      env.BORG_PASSPHRASE = passphrase;
      env.BORG_KEYS_DIR = path.join(this.keysDir, `${modality}-keys`);
      env.BORG_CACHE_DIR = this.cacheDir;
      env.BORG_SECURITY_DIR = path.join(this.keysDir, `${modality}-security`);
      env.BORG_UNKNOWN_UNENCRYPTED_REPO_ACCESS_IS_OK = 'no';
      env.BORG_RELOCATED_REPO_ACCESS_IS_OK = 'yes';
      fs.mkdirSync(env.BORG_KEYS_DIR, { mode: 0o700, recursive: true });
      fs.mkdirSync(env.BORG_SECURITY_DIR, { mode: 0o700, recursive: true });
    }

    Object.assign(env, overrides);
    return sanitizeEnv(env);
  }

  async initRepos() {
    if (this.engineName === 'restic') {
      const r1 = await this.commandRunner({
        command: this.binPath,
        args: ['init', '--repo', this.appRepo],
        env: this.getEnv('app')
      });
      if (r1.code !== 0) throw createSafetyError('ENGINE_INIT_FAILED', `Restic app init failed: ${r1.stderr}`);

      const r2 = await this.commandRunner({
        command: this.binPath,
        args: ['init', '--repo', this.mediaRepo],
        env: this.getEnv('media')
      });
      if (r2.code !== 0) throw createSafetyError('ENGINE_INIT_FAILED', `Restic media init failed: ${r2.stderr}`);
    } else if (this.engineName === 'borg') {
      const b1 = await this.commandRunner({
        command: this.binPath,
        args: ['init', '--encryption=keyfile-blake2', this.appRepo],
        env: this.getEnv('app')
      });
      if (b1.code !== 0) throw createSafetyError('ENGINE_INIT_FAILED', `Borg app init failed: ${b1.stderr}`);

      const b2 = await this.commandRunner({
        command: this.binPath,
        args: ['init', '--encryption=keyfile-blake2', this.mediaRepo],
        env: this.getEnv('media')
      });
      if (b2.code !== 0) throw createSafetyError('ENGINE_INIT_FAILED', `Borg media init failed: ${b2.stderr}`);

      // Export keyfiles to held key holders for clean recovery drill
      await this.commandRunner({
        command: this.binPath,
        args: ['key', 'export', this.appRepo, this.appExportKeyHolder],
        env: this.getEnv('app')
      });
      await this.commandRunner({
        command: this.binPath,
        args: ['key', 'export', this.mediaRepo, this.mediaExportKeyHolder],
        env: this.getEnv('media')
      });
    }
  }

  async backupSnapshot({ modality = 'app', inputDir, snapshotTag, scratchDir }) {
    const repo = modality === 'app' ? this.appRepo : this.mediaRepo;
    const env = this.getEnv(modality);

    const command = this.binPath;
    let args = [];

    if (this.engineName === 'restic') {
      args = ['backup', '--repo', repo, '--tag', snapshotTag, '--json', '.'];
    } else if (this.engineName === 'borg') {
      args = ['create', '--json', `${repo}::${snapshotTag}`, '.'];
    }

    const result = await runInstrumentedProcess({
      command,
      args,
      cwd: inputDir,
      env,
      scratchDir,
      sourceBoundary: inputDir,
      stagingBoundary: repo,
      timeoutMs: 60000
    });

    if (result.execResult.code !== 0 || result.execResult.signal !== null) {
      throw createSafetyError('ENGINE_BACKUP_FAILED', `Backup of ${modality} (${snapshotTag}) failed: ${result.execResult.stderr}`);
    }

    return result;
  }

  async restoreSnapshot({ modality = 'app', snapshotTag, targetDir, scratchDir, sourceBoundary }) {
    fs.mkdirSync(targetDir, { mode: 0o700, recursive: true });
    const repo = modality === 'app' ? this.appRepo : this.mediaRepo;

    // Use fresh empty clean HOME and cache for clean recovery drill
    const cleanHome = path.join(scratchDir, `clean-home-${crypto.randomBytes(4).toString('hex')}`);
    fs.mkdirSync(cleanHome, { mode: 0o700, recursive: true });

    const envOverrides = {
      HOME: cleanHome,
      TMPDIR: cleanHome,
      RESTIC_CACHE_DIR: cleanHome,
      BORG_CACHE_DIR: cleanHome
    };

    if (this.engineName === 'borg') {
      // During clean recovery, Borg imports the separately held exported keyfile
      const cleanKeysDir = path.join(cleanHome, 'clean-keys');
      fs.mkdirSync(cleanKeysDir, { mode: 0o700, recursive: true });
      envOverrides.BORG_KEYS_DIR = cleanKeysDir;
      envOverrides.BORG_SECURITY_DIR = path.join(cleanHome, 'clean-security');
      fs.mkdirSync(envOverrides.BORG_SECURITY_DIR, { mode: 0o700, recursive: true });

      const exportHolder = modality === 'app' ? this.appExportKeyHolder : this.mediaExportKeyHolder;
      if (fs.existsSync(exportHolder)) {
        await this.commandRunner({
          command: this.binPath,
          args: ['key', 'import', repo, exportHolder],
          env: sanitizeEnv({
            HOME: cleanHome,
            TMPDIR: cleanHome,
            BORG_PASSPHRASE: modality === 'app' ? this.appPassphrase : this.mediaPassphrase,
            BORG_KEYS_DIR: cleanKeysDir,
            BORG_CACHE_DIR: cleanHome,
            BORG_SECURITY_DIR: envOverrides.BORG_SECURITY_DIR,
            BORG_UNKNOWN_UNENCRYPTED_REPO_ACCESS_IS_OK: 'no',
            BORG_RELOCATED_REPO_ACCESS_IS_OK: 'yes'
          })
        });
      }
    }

    const env = this.getEnv(modality, envOverrides);

    const command = this.binPath;
    let args = [];

    if (this.engineName === 'restic') {
      args = ['restore', 'latest', '--repo', repo, '--tag', snapshotTag, '--target', targetDir];
    } else if (this.engineName === 'borg') {
      args = ['extract', `${repo}::${snapshotTag}`];
    }

    const result = await runInstrumentedProcess({
      command,
      args,
      cwd: targetDir,
      env,
      scratchDir,
      sourceBoundary, // We measure that source reads during restore are 0!
      stagingBoundary: repo,
      timeoutMs: 60000
    });

    if (result.execResult.code !== 0 || result.execResult.signal !== null) {
      throw createSafetyError('ENGINE_RESTORE_FAILED', `Restore of ${modality} (${snapshotTag}) failed: ${result.execResult.stderr}`);
    }

    return result;
  }

  async runFaultDrills(scratchDir) {
    const drills = {
      corruptedBase: { tested: true, passed: false, error: null },
      wrongPassphrase: { tested: true, passed: false, error: null },
      killedProcess: { tested: true, passed: false, error: null }
    };

    // 1. Wrong passphrase drill
    try {
      const badEnv = this.getEnv('app', {
        RESTIC_PASSWORD_FILE: undefined,
        RESTIC_PASSWORD: 'wrong-synthetic-password',
        BORG_PASSPHRASE: 'wrong-synthetic-password'
      });
      delete badEnv.RESTIC_PASSWORD_FILE;

      const args = this.engineName === 'restic'
        ? ['snapshots', '--repo', this.appRepo]
        : ['list', this.appRepo];

      const control = await this.commandRunner({ command: this.binPath, args, env: this.getEnv('app'), timeoutMs: 10000 });
      if (control.code !== 0 || control.signal || control.truncated) throw new Error('Correct-key control did not succeed');
      const res = await this.commandRunner({
        command: this.binPath,
        args,
        env: badEnv,
        timeoutMs: 10000
      });

      const stderrLower = (res.stderr || '').toLowerCase();
      const expectedAuth = this.engineName === 'restic'
        ? /wrong password or no key found/
        : /passphrase supplied in borg_passphrase.*is incorrect/;
      const isAuthError = res.code !== 0 && !res.signal && !res.truncated && expectedAuth.test(stderrLower);

      drills.wrongPassphrase.passed = isAuthError;
      if (!isAuthError) {
        drills.wrongPassphrase.error = `Command did not fail with auth error. Code: ${res.code}, Stderr: ${res.stderr}`;
      }
    } catch (err) {
      drills.wrongPassphrase.passed = false;
      drills.wrongPassphrase.error = err.message;
    }

    // 2. Corrupted repository base chunk drill on disposable copy
    if (!fs.existsSync(this.appRepo)) {
      drills.corruptedBase = { tested: true, passed: false, status: 'NOT_EVALUATED', error: 'appRepo does not exist on disk' };
      drills.killedProcess = { tested: true, passed: false, status: 'NOT_EVALUATED', error: 'appRepo does not exist on disk' };
      return drills;
    }

    const corruptRepoCopy = path.join(scratchDir, `corrupt-repo-copy-${crypto.randomBytes(4).toString('hex')}`);
    fs.cpSync(this.appRepo, corruptRepoCopy, { recursive: true });

    try {
      const checkArgs = this.engineName === 'restic'
        ? ['check', '--read-data', '--repo', corruptRepoCopy]
        : ['check', '--verify-data', corruptRepoCopy];

      // Step A: Verify copy passes BEFORE corruption
      const beforeRes = await this.commandRunner({
        command: this.binPath,
        args: checkArgs,
        env: this.getEnv('app'),
        timeoutMs: 20000
      });

      if (beforeRes.code !== 0) {
        drills.corruptedBase.passed = false;
        drills.corruptedBase.error = `Uncorrupted copy failed check: ${beforeRes.stderr}`;
      } else {
        // Step B: Find data pack/segment files to corrupt
        const targetFiles = [];
        function findFiles(dir) {
          if (!fs.existsSync(dir)) return;
          for (const f of fs.readdirSync(dir, { withFileTypes: true })) {
            const full = path.join(dir, f.name);
            if (f.isDirectory()) {
              findFiles(full);
            } else if (f.isFile() && f.name !== 'config' && f.name !== 'README') {
              targetFiles.push(full);
            }
          }
        }
        findFiles(path.join(corruptRepoCopy, 'data'));
        targetFiles.sort();

        if (targetFiles.length === 0) {
          drills.corruptedBase.passed = false;
          drills.corruptedBase.status = 'NOT_EVALUATED';
          drills.corruptedBase.error = 'No target data files found to corrupt';
        } else {
          // Corrupt exactly one referenced data file (chmod first as restic pack files are 0400)
          try {
            fs.chmodSync(targetFiles[0], 0o600);
          } catch (_) {}
          const fd = fs.openSync(targetFiles[0], 'r+');
          try {
            const byte = Buffer.alloc(1);
            if (fs.readSync(fd, byte, 0, 1, 0) !== 1) throw new Error('Empty corruption target');
            byte[0] ^= 0xff;
            fs.writeSync(fd, byte, 0, 1, 0);
            fs.fsyncSync(fd);
          } finally { fs.closeSync(fd); }

          // Step C: Verify check fails AFTER corruption
          const afterRes = await this.commandRunner({
            command: this.binPath,
            args: checkArgs,
            env: this.getEnv('app'),
            timeoutMs: 20000
          });

          const integrityError = /corrupt|integrity|invalid|checksum|decrypt|error|failed|segment/i.test(afterRes.stderr + afterRes.stdout);
          drills.corruptedBase.passed = afterRes.code !== 0 && !afterRes.signal && !afterRes.truncated && integrityError;
          if (afterRes.code === 0) {
            drills.corruptedBase.error = 'Engine check succeeded unexpectedly on corrupted repository';
          }
        }
      }
    } catch (err) {
      drills.corruptedBase.passed = false;
      drills.corruptedBase.error = err.message;
    }

    // 3. Process interruption / SIGKILL drill on disposable copy
    const killRepoCopy = path.join(scratchDir, `kill-repo-copy-${crypto.randomBytes(4).toString('hex')}`);
    fs.cpSync(this.appRepo, killRepoCopy, { recursive: true });

    try {
      const listArgs = this.engineName === 'restic' ? ['snapshots', '--json', '--repo', killRepoCopy] : ['list', '--json', killRepoCopy];
      const before = await this.commandRunner({ command: this.binPath, args: listArgs, env: this.getEnv('app'), timeoutMs: 10000 });
      if (before.code !== 0 || before.signal) throw new Error('Prior snapshot control unavailable');
      const backupArgs = this.engineName === 'restic'
        ? ['backup', '--repo', killRepoCopy, '--stdin', '--stdin-filename', 'interrupted-fixture.bin']
        : ['create', `${killRepoCopy}::interrupted-snap`, '-'];
      const child = spawn(this.binPath, backupArgs, { env: this.getEnv('app'), detached: true, stdio: ['pipe', 'ignore', 'pipe'] });
      child.stderr.on('data', () => {});
      child.stdin.on('error', () => {});
      const completion = new Promise((resolve, reject) => {
        child.once('error', reject);
        child.once('close', (code, signal) => resolve({ code, signal }));
      });
      child.stdin.write(Buffer.alloc(4096, 0x5a));
      let lockObserved = false;
      const deadline = Date.now() + 10000;
      while (Date.now() < deadline && child.exitCode === null && child.signalCode === null) {
        lockObserved = this.engineName === 'restic'
          ? fs.existsSync(path.join(killRepoCopy, 'locks')) && fs.readdirSync(path.join(killRepoCopy, 'locks')).length > 0
          : fs.existsSync(path.join(killRepoCopy, 'lock.exclusive'));
        if (lockObserved) break;
        await new Promise(resolve => setTimeout(resolve, 25));
      }
      if (child.exitCode === null && child.signalCode === null) process.kill(-child.pid, 'SIGKILL');
      const stopped = await completion;
      const killed = lockObserved && stopped.signal === 'SIGKILL';
      if (!killed) throw new Error('No confirmed active-lock SIGKILL; interruption not demonstrated');
      const breakLockArgs = this.engineName === 'restic' ? ['unlock', '--repo', killRepoCopy] : ['break-lock', killRepoCopy];
      const unlock = await this.commandRunner({ command: this.binPath, args: breakLockArgs, env: this.getEnv('app'), timeoutMs: 10000 });
      if (unlock.code !== 0 || unlock.signal) throw new Error('Owned fault-copy lock recovery failed');

      const listRes = await this.commandRunner({
        command: this.binPath,
        args: listArgs,
        env: this.getEnv('app'),
        timeoutMs: 10000
      });

      const checkArgs = this.engineName === 'restic' ? ['check', '--read-data', '--repo', killRepoCopy] : ['check', '--verify-data', killRepoCopy];
      const check = await this.commandRunner({ command: this.binPath, args: checkArgs, env: this.getEnv('app'), timeoutMs: 20000 });
      const snapshotIds = output => {
        const parsed = JSON.parse(output);
        return (Array.isArray(parsed) ? parsed : parsed.archives).map(row => row.id).sort();
      };
      drills.killedProcess.passed = killed && listRes.code === 0 && check.code === 0 && !check.signal &&
        JSON.stringify(snapshotIds(before.stdout)) === JSON.stringify(snapshotIds(listRes.stdout));
      drills.killedProcess.confirmed_signal = stopped.signal;
      drills.killedProcess.lock_observed = lockObserved;
      drills.killedProcess.previous_snapshots_preserved = drills.killedProcess.passed;
      if (listRes.code !== 0) {
        drills.killedProcess.error = `Repository list failed after interruption: ${listRes.stderr}`;
      }
    } catch (err) {
      drills.killedProcess.passed = false;
      drills.killedProcess.error = err.message;
    }

    return drills;
  }
}

module.exports = {
  RESTIC_SHA256,
  BORG_SHA256,
  verifyBinary,
  EngineContext
};
