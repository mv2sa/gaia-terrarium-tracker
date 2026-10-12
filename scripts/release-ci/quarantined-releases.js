'use strict';

const QUARANTINED_INTERNAL_RELEASES = Object.freeze({
  '2.1.0': Object.freeze({
    reason: 'superseded unapproved identity',
    digests: Object.freeze([
      'd0d21114f08aa3f662de85694b59174231b45a8f13cc20076117b8125a653886',
      '0f80dbf1ffc3fe615fb92b5be3548dbb984ee187fc715311671bf35c10bc0b63',
      '8064e0288fe81b89323ed00cd968bde6fb4278eb8baf7cde96bcba7ffdd2576f'
    ])
  }),
  '2.1.1': Object.freeze({
    reason: 'populated legacy baselines require a supervised forward migration',
    digests: Object.freeze([
      '1f0547937bf33a607b214b3835289002fc2c70f2369d761737f89fb5c1a95e6b',
      '2436d1fc8fcd5d432b5efa8f6552e079e51a2e836559238e713f34004c81f4d3',
      'dfed7baaefa07a927e9a3e6b3d9cb5b4d841675f376c4dea05fbb294e727f98c'
    ])
  }),
  '2.1.2': Object.freeze({
    reason: 'the read-only populated-install probe initializes writable application staging state',
    digests: Object.freeze([
      '5abfbf11a315ca54c1804ba9a199aaaa90735adb7d8dc913383c7f2eedcadb10',
      'b7301d307f70e72bba299048a71b75702de037ebe41fca7a0d2fe9c9cc021c7f',
      '34b1f1050ff83b28ffca1bed45799424f6f87468d5957e759645831f617bbc88'
    ])
  }),
  '2.1.3': Object.freeze({
    reason: 'the shared ACL planner cannot safely represent a nested private auth root',
    digests: Object.freeze([
      '5e7f3638b47932c262df83649f31437e57b4fbbbb9a85491b608b286203ca5c3',
      'a8306e9cd3dc20ba61dd94447f827298fb3287ffe60b911d22ed9bea3cbf1c71',
      'ea5e734175e0e74d6577d9cdfa0a72cb12a7c0a725fcd42d957e3f4738614065'
    ])
  }),
  '2.1.4': Object.freeze({
    reason: 'shared ACL validation requires payload write-open on files owned by another host UID',
    digests: Object.freeze([
      '96ae2565e539af814a8ac8e996a6527aea9083dd7413d1031330205fe436e7f8',
      '5291be6b38b7382af4bb5bf3778c02b2d4791f05a06d54c52c78109a7149565a',
      'a867ada0000ef24149364592e5fb3f679dbff8238bf78f2fc5b3f3b49050c727'
    ])
  }),
  '2.1.5': Object.freeze({
    reason: 'recovery confirmation depends on evidence generated from the immutable request',
    digests: Object.freeze([
      '6ba9b74313954bf99f0bf17152066e9cc02e740438ec5e7ed44700a2ee040ab7',
      'c468a8ac9a461c7d5fcfb1fcfce27d6e41daab9c74df825ce7282e4412d6529e',
      'a50ddd292a8dd51ae56813154efe96cb57561161ba6df77fd9b22892dcd0fc8a'
    ])
  }),
  '2.1.6': Object.freeze({
    reason: 'host backup preflight and target image compute different migration plans',
    digests: Object.freeze([
      'b1b251855eba91ab64a3267ef59389f5d322c9c83abca08f2283285bcdd5e786',
      '23864683699aa9c95df848e0bfc9e7388cd93dba11b6940021da347a0b110ef1',
      'b8587c3e067b7b444f984291459ea64ea58de891ecbd2243237407eb1b92cbbc'
    ])
  }),
  '2.1.7': Object.freeze({
    reason: 'target Compose does not mount persistent app-data format marker state',
    digests: Object.freeze([
      'c4884369fc005b2b73a0d4d4e0607a0e319a639b2c789c7c9f9eb5d60ce6cc34',
      '0bae87e3473a05497c763a28b8ad6180edaed894f4f0e6e5f873b36c080eba40',
      'd77fef868d2740a061e5696158c16690f2ecc39be5ae08009a328346d7f47855'
    ])
  }),
  '2.1.8': Object.freeze({
    reason: 'post-migration verification requires the marker before marker initialization',
    digests: Object.freeze([
      '5613c70f3ed36cde8a41da995506c56ed8bec66f9e217a1177232ee4784330c3',
      '1d6fa3e64dfeb83f1e3dbcc3c086274667f650f36b71c0f18718d50153fa45dc',
      '88c36dee0346a8f4a9cf1b186cc5528e8586f772749668b6b5decec08fd787aa'
    ])
  }),
  '2.1.9': Object.freeze({
    reason: 'environment activation omits bound host paths and recovery drops shared ACL masks',
    digests: Object.freeze([
      'a76d9b53f117d2d81de1b8cb5a81ab90457d9ad81c2b2664ff4daff59705b815',
      'de0b3edff48fd2f180638663a211a4c404380595bc800415e6bdbfadbd9db159',
      '84efe139b46794212997a45f07a9e355a61ed149e6d0bd13018a864fa5b9a076'
    ])
  }),
  '2.1.10': Object.freeze({
    reason: 'shared ACL replay can expose execute mask bits on regular data files',
    digests: Object.freeze([
      'd9481831f5e50e7d6c092eb8f0592cfe18259e9f077582077a35414afb3fdb9e',
      '21aec895617d4824141a3b1fdb602c904eb6f0844a0af05cd489b9b4c5de5312',
      '50f96e2cb993a1ad4315b596669ead631d8f68c9fd0818bbceed6a0e4f253807'
    ])
  }),
  '2.1.11': Object.freeze({
    reason: 'post-migration atomic replacements lose UID10001 ACL access, mixed resident-profile host paths lack required base binding, and marker recovery expectation is not journal-derived',
    digests: Object.freeze([
      '7ecb2adf47ad98b651a938b8637a647573b4f779d8415c5e93fc9993741f9153',
      '33c249562a5e8b79dbd82cdd0497dadbf3f9557100b572e144b24bb0f8f57858',
      '1525c81297b2ec7553a1f4c71532f85bd7e856164af357e4f2280813d458f50f'
    ])
  })
});

const DIGEST_TO_VERSION = new Map(Object.entries(QUARANTINED_INTERNAL_RELEASES)
  .flatMap(([version, entry]) => entry.digests.map(digest => [digest, version])));

function quarantinedVersion(version) {
  return Object.prototype.hasOwnProperty.call(QUARANTINED_INTERNAL_RELEASES, version)
    ? version
    : null;
}

function quarantinedReleaseForImage(image) {
  if (typeof image !== 'string') return null;
  const match = /^ghcr\.io\/mv2sa\/(?:terrarium-tracker|gaia-terrarium-tracker)@sha256:([a-f0-9]{64})$/.exec(image);
  return match ? DIGEST_TO_VERSION.get(match[1]) || null : null;
}

function quarantineError(version) {
  const entry = QUARANTINED_INTERNAL_RELEASES[version];
  return new Error(`Release ${version} is quarantined and undeployable/unpublishable due to ${entry.reason}.`);
}

function assertReleasePublishable(version) {
  const quarantined = quarantinedVersion(version);
  if (quarantined) throw quarantineError(quarantined);
  return true;
}

function assertImageDeployable(image) {
  const quarantined = quarantinedReleaseForImage(image);
  if (quarantined) throw quarantineError(quarantined);
  return true;
}

module.exports = {
  QUARANTINED_INTERNAL_RELEASES,
  quarantinedVersion,
  quarantinedReleaseForImage,
  quarantineError,
  assertReleasePublishable,
  assertImageDeployable
};
