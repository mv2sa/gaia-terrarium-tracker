'use strict';

const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const { privateDirectory, assertStrictAncestors } = require('./pilot-file-security');
const { generateAuthorityKeyPair, loadPublicKey, loadPrivateKey } = require('./pilot-component-authority-crypto');
const { initAuthorityDatabase, openAuthorityDatabase, readCurrentHead } = require('./pilot-component-authority-store');
const { checkRegularPrivateFile, checkDirectoryIdentity } = require('./pilot-source-allocation');

// Authority instance provisioning/opening. The capability constructors and assertions are injected by
// the main authority registry so only its per-module registry can mint genuine opaque instances.
function createAuthorityInstances({ createAuthorityInstance, assertAuthorityInstance, getAuthorityInstanceIfOpen }) {
  function provisionFixtureAuthority({ authorityRoot } = {}) {
    if (!authorityRoot || typeof authorityRoot !== 'string') {
      throw new TypeError('authorityRoot string path is required');
    }

    const resolved = path.resolve(authorityRoot);
    assertStrictAncestors(resolved);

    if (fs.existsSync(resolved)) {
      const entries = fs.readdirSync(resolved);
      if (entries.length > 0) {
        const err = new Error(`Authority root directory must be empty for exclusive provisioning: ${resolved}`);
        err.code = 'AUTHORITY_ALREADY_EXISTS';
        throw err;
      }
    } else {
      privateDirectory(resolved, true);
    }
    privateDirectory(resolved);

    const { publicKeyPem, privateKeyPem, keyId, publicKeySha256 } = generateAuthorityKeyPair();
    const authorityId = `auth_${crypto.randomBytes(16).toString('hex')}`;

    const privKeyPath = path.join(resolved, 'private_key.pem');
    let privFd;
    try {
      privFd = fs.openSync(
        privKeyPath,
        fs.constants.O_CREAT | fs.constants.O_EXCL | fs.constants.O_WRONLY | (fs.constants.O_NOFOLLOW || 0),
        0o600
      );
      fs.writeSync(privFd, Buffer.from(privateKeyPem, 'utf8'));
      fs.fsyncSync(privFd);
    } finally {
      if (privFd !== undefined) fs.closeSync(privFd);
    }

    let db;
    try {
      db = initAuthorityDatabase(resolved, {
        authorityId,
        keyId,
        publicKeyPem,
        publicKeySha256
      });
    } catch (err) {
      if (fs.existsSync(privKeyPath)) {
        try { fs.unlinkSync(privKeyPath); } catch (_) {}
      }
      throw err;
    }

    const privateKey = loadPrivateKey(privateKeyPem);
    const publicKey = loadPublicKey(publicKeyPem);

    const trustedPin = Object.freeze({
      format: 'bw-c20-authority-pin-v1',
      authorityRoot: resolved,
      authorityId,
      keyId,
      publicKeySha256,
      publicKeyPem
    });

    const publicAuthority = createAuthorityInstance(
      {
        authorityId,
        keyId,
        authorityRoot: resolved,
        readHead() {
          const inst = assertAuthorityInstance(publicAuthority);
          return readCurrentHead(inst.db);
        },
        close() {
          const inst = getAuthorityInstanceIfOpen(publicAuthority);
          if (inst) {
            inst.isClosed = true;
            try { inst.db.close(); } catch (_) {}
          }
        }
      },
      {
        authorityId,
        keyId,
        authorityRoot: resolved,
        db,
        privateKey,
        publicKey,
        publicKeyPem,
        publicKeySha256,
        trustedPin,
        isClosed: false
      }
    );

    return { authority: publicAuthority, trustedPin };
  }

  function openPinnedFixtureAuthority({ authorityRoot, trustedPin } = {}) {
    if (!authorityRoot || typeof authorityRoot !== 'string') {
      throw new TypeError('authorityRoot string path is required');
    }
    if (!trustedPin || typeof trustedPin !== 'object' || trustedPin.format !== 'bw-c20-authority-pin-v1') {
      const err = new Error('Valid independent trustedPin is required to open pinned fixture authority');
      err.code = 'INVALID_TRUSTED_PIN';
      throw err;
    }

    const resolved = path.resolve(authorityRoot);
    assertStrictAncestors(resolved);
    checkDirectoryIdentity(resolved);
    if (trustedPin.authorityRoot !== resolved) {
      throw Object.assign(new Error('Authority root differs from independently provisioned pin'), { code: 'PIN_MISMATCH' });
    }

    const { db, meta } = openAuthorityDatabase(resolved);

    try {
      if (meta.authority_id !== trustedPin.authorityId ||
          meta.key_id !== trustedPin.keyId ||
          meta.public_key_sha256 !== trustedPin.publicKeySha256 ||
          meta.public_key_pem !== trustedPin.publicKeyPem) {
        const err = new Error('Authority key pin mismatch: database metadata differs from trusted pin');
        err.code = 'PIN_MISMATCH';
        throw err;
      }

      const privKeyPath = path.join(resolved, 'private_key.pem');
      checkRegularPrivateFile(privKeyPath, 1);
      const privKeyPem = require('./pilot-file-security').readPrivateFile(privKeyPath, 'utf8');

      const privateKey = loadPrivateKey(privKeyPem);
      const publicKey = loadPublicKey(meta.public_key_pem);
      const actualKeyId = crypto.createHash('sha256').update(publicKey.export({ type: 'spki', format: 'der' })).digest('hex');
      const actualPublicHash = crypto.createHash('sha256').update(meta.public_key_pem).digest('hex');
      if (actualKeyId !== trustedPin.keyId || actualPublicHash !== trustedPin.publicKeySha256) {
        throw Object.assign(new Error('Independent key identity does not match actual public key bytes'), { code: 'PIN_MISMATCH' });
      }

      const testBuf = Buffer.from('pin-verification-canonical', 'utf8');
      const sig = crypto.sign(null, testBuf, privateKey);
      if (!crypto.verify(null, testBuf, publicKey, sig)) {
        const err = new Error('Private key at authority root does not match pinned public key');
        err.code = 'KEY_PAIR_MISMATCH';
        throw err;
      }

      const publicAuthority = createAuthorityInstance(
        {
          authorityId: meta.authority_id,
          keyId: meta.key_id,
          authorityRoot: resolved,
          readHead() {
            const inst = assertAuthorityInstance(publicAuthority);
            return readCurrentHead(inst.db);
          },
          close() {
            const inst = getAuthorityInstanceIfOpen(publicAuthority);
            if (inst) {
              inst.isClosed = true;
              try { inst.db.close(); } catch (_) {}
            }
          }
        },
        {
          authorityId: meta.authority_id,
          keyId: meta.key_id,
          authorityRoot: resolved,
          db,
          privateKey,
          publicKey,
          publicKeyPem: meta.public_key_pem,
          publicKeySha256: meta.public_key_sha256,
          trustedPin: Object.freeze({ ...trustedPin }),
          isClosed: false
        }
      );

      return publicAuthority;
    } catch (err) {
      db.close();
      throw err;
    }
  }

  return Object.freeze({ provisionFixtureAuthority, openPinnedFixtureAuthority });
}

module.exports = { createAuthorityInstances };
