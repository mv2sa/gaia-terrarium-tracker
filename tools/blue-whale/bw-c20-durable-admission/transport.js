'use strict';

const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const {
  EngineContext,
  verifyBinary,
  RESTIC_SHA256,
  BORG_SHA256
} = require('../bw-c20-synthetic-evaluation/engines');
const {
  backupEnginePoint,
  restoreEnginePoint
} = require('../bw-c20-source-proof/engine-points');
const {
  IntegrationContractError,
  sha256Hex
} = require('./contracts');

function verifyDirectoryTreesMatch(srcDir, restoredDir) {
  function scan(dir, base) {
    const list = [];
    if (!fs.existsSync(dir)) return list;
    const entries = fs.readdirSync(dir, { withFileTypes: true });
    for (const ent of entries) {
      const rel = base ? path.posix.join(base, ent.name) : ent.name;
      const full = path.join(dir, ent.name);
      if (ent.isDirectory()) {
        list.push(...scan(full, rel));
      } else if (ent.isFile()) {
        const buf = fs.readFileSync(full);
        list.push({ rel, hash: sha256Hex(buf), size: buf.length });
      }
    }
    return list;
  }

  const srcList = scan(srcDir, '').sort((a, b) => a.rel.localeCompare(b.rel));
  const restoredList = scan(restoredDir, '').sort((a, b) => a.rel.localeCompare(b.rel));

  if (srcList.length !== restoredList.length) {
    throw new IntegrationContractError(
      'READBACK_VERIFICATION_FAILED',
      `File count mismatch in readback: staged has ${srcList.length}, restored has ${restoredList.length}`,
      { srcDir, restoredDir }
    );
  }

  for (let i = 0; i < srcList.length; i++) {
    const s = srcList[i];
    const r = restoredList[i];
    if (s.rel !== r.rel || s.hash !== r.hash || s.size !== r.size) {
      throw new IntegrationContractError(
        'READBACK_VERIFICATION_FAILED',
        `Artifact content mismatch at ${s.rel}: src (${s.hash}, ${s.size}) !== restored (${r.hash}, ${r.size})`,
        { staged: s, restored: r }
      );
    }
  }

  return sha256Hex(JSON.stringify(srcList));
}

class SimulatedTransportProvider {
  constructor({ scratchDir }) {
    this.scratchDir = scratchDir;
    this.storageDir = path.join(scratchDir, 'simulated-engine-storage');
    fs.mkdirSync(this.storageDir, { recursive: true, mode: 0o700 });
  }

  async initRepos() {}

  async backupEngine({ engineName, modality, viewDir, snapshotTag }) {
    const backupId = crypto.createHash('sha256').update(`simulated:${engineName}:${modality}:${snapshotTag}:${Date.now()}`).digest('hex');
    const destDir = path.join(this.storageDir, engineName, modality, backupId);
    fs.mkdirSync(destDir, { recursive: true, mode: 0o700 });

    function copyRecursive(src, dst) {
      fs.mkdirSync(dst, { recursive: true, mode: 0o700 });
      for (const ent of fs.readdirSync(src, { withFileTypes: true })) {
        const sPath = path.join(src, ent.name);
        const dPath = path.join(dst, ent.name);
        if (ent.isDirectory()) {
          copyRecursive(sPath, dPath);
        } else if (ent.isFile()) {
          fs.copyFileSync(sPath, dPath);
        }
      }
    }
    copyRecursive(viewDir, destDir);

    return {
      engine: engineName,
      modality,
      nativeId: backupId,
      snapshotTag
    };
  }

  async restoreEngine({ engineName, modality, nativeId, targetDir }) {
    const backupDir = path.join(this.storageDir, engineName, modality, nativeId);
    if (!fs.existsSync(backupDir)) {
      throw new IntegrationContractError('RESTORE_FAILED', `Simulated backup not found: ${nativeId}`);
    }

    function copyRecursive(src, dst) {
      fs.mkdirSync(dst, { recursive: true, mode: 0o700 });
      for (const ent of fs.readdirSync(src, { withFileTypes: true })) {
        const sPath = path.join(src, ent.name);
        const dPath = path.join(dst, ent.name);
        if (ent.isDirectory()) {
          copyRecursive(sPath, dPath);
        } else if (ent.isFile()) {
          fs.copyFileSync(sPath, dPath);
        }
      }
    }
    copyRecursive(backupDir, targetDir);

    return {
      engine: engineName,
      modality,
      nativeId,
      targetDir
    };
  }
}

async function createTransportManager({
  toolsDir,
  scratchDir,
  engines = ['restic', 'borg'],
  traceMode = 'classic',
  simulated = false
}) {
  if (!scratchDir || typeof scratchDir !== 'string') {
    throw new IntegrationContractError('SCRATCH_DIR_REQUIRED', 'scratchDir string required');
  }

  const resolvedScratch = path.resolve(scratchDir);
  fs.mkdirSync(resolvedScratch, { recursive: true, mode: 0o700 });

  const activeEngines = Array.isArray(engines) ? [...engines] : [engines];
  if (activeEngines.length === 0) {
    throw new IntegrationContractError('ENGINES_REQUIRED', 'At least one engine must be specified');
  }

  // 1. Explicit simulation branch: ONLY if simulated=true was explicitly requested
  if (simulated) {
    const provider = new SimulatedTransportProvider({ scratchDir: resolvedScratch });
    return {
      isSimulated: true,
      engines: activeEngines,
      engineContexts: {},
      async transportAndVerifyCut({ appViewDir, mediaViewDir, snapshotTag, accounting = null }) {
        const receipts = [];
        const readbacks = {};

        for (const engineName of activeEngines) {
          const appBackup = await provider.backupEngine({
            engineName,
            modality: 'app',
            viewDir: appViewDir,
            snapshotTag
          });
          const mediaBackup = await provider.backupEngine({
            engineName,
            modality: 'media',
            viewDir: mediaViewDir,
            snapshotTag
          });

          // Readback
          const appReadbackDir = path.join(resolvedScratch, 'readback', engineName, 'app', snapshotTag);
          const mediaReadbackDir = path.join(resolvedScratch, 'readback', engineName, 'media', snapshotTag);
          fs.mkdirSync(appReadbackDir, { recursive: true, mode: 0o700 });
          fs.mkdirSync(mediaReadbackDir, { recursive: true, mode: 0o700 });

          await provider.restoreEngine({
            engineName,
            modality: 'app',
            nativeId: appBackup.nativeId,
            targetDir: appReadbackDir
          });
          await provider.restoreEngine({
            engineName,
            modality: 'media',
            nativeId: mediaBackup.nativeId,
            targetDir: mediaReadbackDir
          });

          const appTreeHash = verifyDirectoryTreesMatch(appViewDir, appReadbackDir);
          const mediaTreeHash = verifyDirectoryTreesMatch(mediaViewDir, mediaReadbackDir);
          const readbackSha256 = sha256Hex(`${appTreeHash}:${mediaTreeHash}`);

          // Notice: Clearly labeled SIMULATED_NOT_QUALIFYING per contract
          receipts.push({
            engine: engineName,
            app: { native_id: appBackup.nativeId, snapshot_tag: snapshotTag },
            media: { native_id: mediaBackup.nativeId, snapshot_tag: snapshotTag },
            readback_sha256: readbackSha256,
            receipt_status: 'SIMULATED_NOT_QUALIFYING',
            simulated: true
          });

          readbacks[engineName] = {
            appReadbackDir,
            mediaReadbackDir,
            readbackSha256,
            appBackup,
            mediaBackup
          };
        }

        verifiedReadbackMap.set(receipts, { isSimulated: true });
        return { receipts, readbacks };
      }
    };
  }

  // 2. Strict Native Path: MUST NOT silently fall back to simulation!
  if (!toolsDir || typeof toolsDir !== 'string' || !fs.existsSync(path.resolve(toolsDir))) {
    throw new IntegrationContractError(
      'ENGINE_TOOLS_INVALID',
      `toolsDir does not exist or is missing: ${toolsDir}. Native proof requires verified binaries; implicit simulation is forbidden.`
    );
  }

  const resolvedToolsDir = path.resolve(toolsDir);
  const engineContexts = {};

  // Verify binary checksums for requested engines
  for (const eng of activeEngines) {
    if (eng === 'restic') {
      const resticBin = path.join(resolvedToolsDir, 'restic');
      verifyBinary(resticBin, RESTIC_SHA256);
    } else if (eng === 'borg') {
      const borgBin = path.join(resolvedToolsDir, 'borg');
      verifyBinary(borgBin, BORG_SHA256);
    } else {
      throw new IntegrationContractError('UNSUPPORTED_ENGINE', `Unsupported engine: ${eng}`);
    }

    const ctx = new EngineContext({
      engineName: eng,
      toolsDir: resolvedToolsDir,
      scratchDir: resolvedScratch
    });
    await ctx.initRepos();
    engineContexts[eng] = ctx;
  }

  async function transportAndVerifyCut({ appViewDir, mediaViewDir, snapshotTag, accounting = null, capture = null }) {
    const receipts = [];
    const readbacks = {};
    const manifest = JSON.parse(fs.readFileSync(path.join(appViewDir, 'capture-manifest.json'), 'utf8'));
    if (capture && capture.manifest.sha256 !== manifest.sha256) throw new Error('Transport capture descriptor differs from staged cut');

    for (const engineName of activeEngines) {
      const ctx = engineContexts[engineName];
      if (!ctx) continue;

      const appBackup = await backupEnginePoint({
        engineCtx: ctx,
        modality: 'app',
        viewDir: appViewDir,
        snapshotTag,
        scratchDir: resolvedScratch,
        traceMode
      });

      const mediaBackup = await backupEnginePoint({
        engineCtx: ctx,
        modality: 'media',
        viewDir: mediaViewDir,
        snapshotTag,
        scratchDir: resolvedScratch,
        traceMode
      });

      if (accounting) {
        accounting.recordEngineTrace({
          engine: engineName,
          modality: 'app',
          snapshotTag,
          trace: appBackup.backupResult
        });
        accounting.recordEngineTrace({
          engine: engineName,
          modality: 'media',
          snapshotTag,
          trace: mediaBackup.backupResult
        });
      }

      // Restore and verify readback
      const appReadbackDir = path.join(resolvedScratch, 'readback', engineName, 'app', snapshotTag);
      const mediaReadbackDir = path.join(resolvedScratch, 'readback', engineName, 'media', snapshotTag);
      fs.mkdirSync(appReadbackDir, { recursive: true, mode: 0o700 });
      fs.mkdirSync(mediaReadbackDir, { recursive: true, mode: 0o700 });

      const appRestore = await restoreEnginePoint({
        engineCtx: ctx,
        modality: 'app',
        nativeId: appBackup.nativeId,
        snapshotTag,
        targetDir: appReadbackDir,
        scratchDir: resolvedScratch,
        sourceBoundary: appViewDir,
        traceMode
      });

      const mediaRestore = await restoreEnginePoint({
        engineCtx: ctx,
        modality: 'media',
        nativeId: mediaBackup.nativeId,
        snapshotTag,
        targetDir: mediaReadbackDir,
        scratchDir: resolvedScratch,
        sourceBoundary: mediaViewDir,
        traceMode
      });

      for (const result of [appBackup.backupResult, mediaBackup.backupResult, appRestore, mediaRestore]) {
        const trace = result?.straceMetrics || result?.restoreResult?.straceMetrics;
        if (!trace || trace.status !== 'COMPLETE' || trace.mmap_source_detected || trace.unparsed_source_calls > 0) throw new Error('Native I/O attribution is incomplete; no qualifying receipt');
      }
      if (accounting) {
        for (const [modality, result] of [['app', appRestore], ['media', mediaRestore]]) {
          accounting.recordEngineTrace({ engine: engineName, modality, snapshotTag, operation: 'readback',
            trace: result.restoreResult || result });
        }
      }

      const appTreeHash = verifyDirectoryTreesMatch(appViewDir, appReadbackDir);
      const mediaTreeHash = verifyDirectoryTreesMatch(mediaViewDir, mediaReadbackDir);
      const readbackSha256 = sha256Hex(`${appTreeHash}:${mediaTreeHash}`);

      receipts.push({
        engine: engineName,
        app: { native_id: appBackup.nativeId, snapshot_tag: snapshotTag },
        media: { native_id: mediaBackup.nativeId, snapshot_tag: snapshotTag },
        readback_sha256: readbackSha256,
        receipt_status: 'VERIFIED_NATIVE'
      });

      readbacks[engineName] = {
        appReadbackDir,
        mediaReadbackDir,
        readbackSha256,
        appBackup,
        mediaBackup,
        appRestore,
        mediaRestore
      };
    }

    verifiedReadbackMap.set(receipts, {
      isSimulated: false,
      appViewDir,
      mediaViewDir,
      snapshotTag,
      manifestSha256: manifest.sha256,
      sealSha256: manifest.seal_sha256,
      receiptsCanonical: JSON.stringify(receipts),
      verifiedAt: Date.now()
    });

    return { receipts, readbacks };
  }

  return {
    isSimulated: false,
    engines: activeEngines,
    engineContexts,
    transportAndVerifyCut
  };
}

const verifiedReadbackMap = new WeakMap();

function isVerifiedTransportReadbacks(transportReadbacks, capture) {
  if (!transportReadbacks || typeof transportReadbacks !== 'object') {
    return false;
  }
  const receipts = transportReadbacks.receipts;
  if (!Array.isArray(receipts) || receipts.length === 0) {
    return false;
  }

  const prov = verifiedReadbackMap.get(receipts) || verifiedReadbackMap.get(transportReadbacks);
  if (!prov || prov.isSimulated === true) {
    // Simulation must return false per core interface contract
    return false;
  }
  if (prov.receiptsCanonical !== JSON.stringify(receipts) || !capture?.manifest ||
      prov.manifestSha256 !== capture.manifest.sha256 || prov.sealSha256 !== capture.seal.sha256) return false;

  if (capture) {
    if (prov.appViewDir && capture.appViewDir && path.resolve(prov.appViewDir) !== path.resolve(capture.appViewDir)) {
      return false;
    }
    if (prov.mediaViewDir && capture.mediaViewDir && path.resolve(prov.mediaViewDir) !== path.resolve(capture.mediaViewDir)) {
      return false;
    }
  }

  for (const r of receipts) {
    if (!r.engine || r.simulated === true || r.receipt_status !== 'VERIFIED_NATIVE') {
      return false;
    }
    if (!/^[0-9a-f]{64}$/.test(r.app?.native_id || '') || !/^[0-9a-f]{64}$/.test(r.media?.native_id || '')) {
      return false;
    }
    if (!/^[0-9a-f]{64}$/.test(r.readback_sha256 || '')) {
      return false;
    }
  }

  return true;
}

module.exports = {
  verifyDirectoryTreesMatch,
  createTransportManager,
  isVerifiedTransportReadbacks
};
