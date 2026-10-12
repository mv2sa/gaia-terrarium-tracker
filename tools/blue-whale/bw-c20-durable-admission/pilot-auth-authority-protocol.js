'use strict';

const { canonicalJson } = require('./db-projection');
const { parseStrict } = require('./core-artifacts');
const { DOMAIN_ENROLLMENT, verifyFramedAttestation, computeAttestationSha256 } = require('./pilot-component-authority-crypto');
const { assertDisjointAuthPaths, createAuthCustody } = require('./pilot-auth-custody');
const { fail, validateAuthCustody } = require('./pilot-auth-validation');

function createAuthAuthorityProtocol(deps) {
  function create(options) {
    let inst, enrolled;
    try { inst = deps.assertAuthorityInstance(options.authority); enrolled = deps.assertEnrollmentCap(options.enrollment); }
    catch (_) { fail('AUTHORITY_INSTANCE_REQUIRED', 'Genuine authority and enrollment capabilities are required'); }
    const payload = enrolled.payload;
    require('./pilot-component-authority-contract').assertSourceContractBindings(payload);
    if (payload.authorityId !== inst.authorityId || payload.contractVersion !== 6 ||
        !verifyFramedAttestation({ publicKey: inst.publicKey, domain: DOMAIN_ENROLLMENT, payload, signatureHex: enrolled.signature })) fail('REFUSED_AUTH_OPERATION_BINDING', 'Signed v6 enrollment belongs to another authority');
    const row = inst.db.prepare('SELECT enrollment_sha256 FROM authority_enrollments WHERE terrarium_id=?').get(payload.terrariumId);
    if (row?.enrollment_sha256 !== computeAttestationSha256(DOMAIN_ENROLLMENT, payload)) fail('REFUSED_AUTH_OPERATION_BINDING', 'Auth enrollment no longer current');
    deps.validatePilotContext(options.fileContext, 'file', options.cohort);
    if (enrolled.fileContext !== options.fileContext) fail('REFUSED_AUTH_OPERATION_BINDING', 'Auth file context differs from enrollment');
    const binding = require('./pilot-file-continuity').assertInstallationContext(options.installationContext, { cohort: options.cohort });
    if (canonicalJson(binding.roots) !== canonicalJson(payload.roots)) fail('REFUSED_AUTH_OPERATION_BINDING', 'Auth installation is foreign');
    if (enrolled.session) deps.assertCurrentComponentSession({ authority: options.authority, session: enrolled.session });
    if (options.authDir !== payload.authSource?.authDir) fail('REFUSED_AUTH_SOURCE_ALLOCATION', 'Auth path is not the signed source');
    assertDisjointAuthPaths(payload.authSource.authFilePath, { ...payload.roots, authority: inst.authorityRoot, journal: payload.journalRoot }, options.scratchRoot);
    validateAuthCustody(inst, payload);
    const custody = createAuthCustody(inst, payload, row.enrollment_sha256);
    const releaseScope = deps.registerScope(options.enrollment, custody);
    try {
      return require('./pilot-auth-factory').createAuthRuntime({ inst, enrollment: payload, custody,
        cohort: options.cohort, installationContext: options.installationContext, fault: options.crashInjector, releaseScope });
    } catch (error) { releaseScope(); custody.release(); throw error; }
  }
  return Object.freeze({ createAuthCustody: create,
    openAuthCustodyRecovery: options => require('./pilot-auth-recovery').createAuthRecovery(options, deps) });
}
module.exports = { createAuthAuthorityProtocol };
