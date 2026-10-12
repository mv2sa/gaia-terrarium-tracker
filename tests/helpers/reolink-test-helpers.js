'use strict';

const VALID_JPEG = Buffer.from([0xFF, 0xD8, 0xFF, 0xE0, 0x00, 0x10, 0x4A, 0x46, 0x49, 0x46]);
const PINNED_FP = '11:22:33:44:55:66:77:88:99:aa:bb:cc:dd:ee:ff:00:11:22:33:44:55:66:77:88:99:aa:bb:cc:dd:ee:ff:00';

function mockPeerCert(fpHex = '112233445566778899aabbccddeeff00112233445566778899aabbccddeeff00') {
  return {
    fingerprint256: fpHex.match(/.{1,2}/g).join(':'),
    raw: Buffer.from(fpHex, 'hex')
  };
}

function buildTestClient(createReolinkClient, requestImpl, overrides = {}) {
  const password = 'super-secret-password-xyz';
  return createReolinkClient({
    host: '192.168.1.50',
    port: 443,
    channel: 0,
    username: 'admin',
    password,
    pinnedFingerprint: PINNED_FP,
    timeoutMs: 3000,
    maxBytes: 1_000_000,
    ...overrides
  }, {
    requestImpl,
    nowMs: overrides.nowMs || (() => 1000000),
    randomNonce: () => 'fixed-nonce',
    peerCertificate: overrides.peerCertificate !== undefined ? overrides.peerCertificate : mockPeerCert()
  });
}

module.exports = {
  VALID_JPEG,
  PINNED_FP,
  mockPeerCert,
  buildTestClient
};
