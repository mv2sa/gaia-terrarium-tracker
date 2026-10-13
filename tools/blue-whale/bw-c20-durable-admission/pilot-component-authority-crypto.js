'use strict';

const crypto = require('crypto');
const { canonicalJson } = require('./db-projection');

const DOMAIN_ENROLLMENT = 'bw-c20-authority-attestation:enrollment:v1\n';
const DOMAIN_HANDOFF = 'bw-c20-authority-attestation:handoff:v1\n';
const DOMAIN_STATE = 'bw-c20-authority-attestation:state:v1\n';
const DOMAIN_LENGTH_PREFERENCE_VERSION = 'bw-c20-authority-attestation:length-preference-version:v1\n';

const ALLOWED_DOMAINS = Object.freeze(new Set([
  DOMAIN_ENROLLMENT,
  DOMAIN_HANDOFF,
  DOMAIN_STATE,
  DOMAIN_LENGTH_PREFERENCE_VERSION
]));

function sha256Hex(bufOrStr) {
  const buf = Buffer.isBuffer(bufOrStr) ? bufOrStr : Buffer.from(String(bufOrStr), 'utf8');
  return crypto.createHash('sha256').update(buf).digest('hex');
}

function generateAuthorityKeyPair() {
  const { publicKey, privateKey } = crypto.generateKeyPairSync('ed25519');
  const publicKeyPem = publicKey.export({ type: 'spki', format: 'pem' });
  const privateKeyPem = privateKey.export({ type: 'pkcs8', format: 'pem' });
  const publicKeyDer = publicKey.export({ type: 'spki', format: 'der' });
  const keyId = sha256Hex(publicKeyDer);
  const publicKeySha256 = sha256Hex(publicKeyPem);

  return {
    publicKeyPem,
    privateKeyPem,
    keyId,
    publicKeySha256
  };
}

function loadPublicKey(publicKeyPem) {
  if (typeof publicKeyPem !== 'string' || !publicKeyPem.includes('BEGIN PUBLIC KEY')) {
    const err = new Error('Invalid SPKI PEM public key');
    err.code = 'INVALID_PUBLIC_KEY';
    throw err;
  }
  const key = crypto.createPublicKey({
    key: publicKeyPem,
    format: 'pem',
    type: 'spki'
  });
  if (key.asymmetricKeyType !== 'ed25519') {
    throw Object.assign(new Error('Only the pinned Ed25519 authority algorithm is supported'), { code: 'INVALID_PUBLIC_KEY' });
  }
  return key;
}

function loadPrivateKey(privateKeyPem) {
  if (typeof privateKeyPem !== 'string' || !privateKeyPem.includes('BEGIN PRIVATE KEY')) {
    const err = new Error('Invalid PKCS8 PEM private key');
    err.code = 'INVALID_PRIVATE_KEY';
    throw err;
  }
  const key = crypto.createPrivateKey({
    key: privateKeyPem,
    format: 'pem',
    type: 'pkcs8'
  });
  if (key.asymmetricKeyType !== 'ed25519') {
    throw Object.assign(new Error('Only the pinned Ed25519 authority algorithm is supported'), { code: 'INVALID_PRIVATE_KEY' });
  }
  return key;
}

function framePayload(domain, payload) {
  if (!ALLOWED_DOMAINS.has(domain)) {
    const err = new Error(`Framing domain not permitted: ${domain}`);
    err.code = 'UNSUPPORTED_ATTESTATION_DOMAIN';
    throw err;
  }
  if (!payload || typeof payload !== 'object') {
    const err = new Error('Attestation payload must be an object');
    err.code = 'INVALID_ATTESTATION_PAYLOAD';
    throw err;
  }
  const canonicalStr = canonicalJson(payload);
  const domainBuf = Buffer.from(domain, 'utf8');
  const payloadBuf = Buffer.from(canonicalStr, 'utf8');
  return Buffer.concat([domainBuf, payloadBuf]);
}

function signFramedAttestation({ privateKey, domain, payload }) {
  const framed = framePayload(domain, payload);
  const sig = crypto.sign(null, framed, privateKey);
  return sig.toString('hex');
}

function verifyFramedAttestation({ publicKey, domain, payload, signatureHex }) {
  if (typeof signatureHex !== 'string' || !/^[0-9a-f]{128}$/i.test(signatureHex)) {
    return false;
  }
  try {
    const framed = framePayload(domain, payload);
    const sigBuf = Buffer.from(signatureHex, 'hex');
    return crypto.verify(null, framed, publicKey, sigBuf);
  } catch {
    return false;
  }
}

function computeAttestationSha256(domain, payload) {
  const framed = framePayload(domain, payload);
  return sha256Hex(framed);
}

module.exports = {
  DOMAIN_ENROLLMENT,
  DOMAIN_HANDOFF,
  DOMAIN_STATE,
  DOMAIN_LENGTH_PREFERENCE_VERSION,
  sha256Hex,
  generateAuthorityKeyPair,
  loadPublicKey,
  loadPrivateKey,
  signFramedAttestation,
  verifyFramedAttestation,
  computeAttestationSha256
};
