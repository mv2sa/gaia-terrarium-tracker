'use strict';

const path = require('path');
const { authStoragePaths } = require('./auth-bootstrap');
const { authStatePath } = require('./local-auth');
const { safetyAcceptancePath } = require('./safety-acceptance');
const { checklistFilePath } = require('./onboarding-checklist');
const { betaPrivacyConsentPath } = require('./beta-privacy-consent');

class AuthProtectedPathError extends Error {
  constructor(targetPath) {
    super(`Refusing to include or overwrite Local Auth protected path: ${targetPath}`);
    this.name = 'AuthProtectedPathError';
    this.code = 'AUTH_PROTECTED_PATH';
    this.path = targetPath;
  }
}

function isPathInside(parentPath, childPath) {
  const relative = path.relative(path.resolve(parentPath), path.resolve(childPath));
  return relative === '' ||
    (!!relative && relative !== '..' && !relative.startsWith(`..${path.sep}`) && !path.isAbsolute(relative));
}

function authProtectedPathInfo(notesDir) {
  const paths = authStoragePaths(notesDir);
  return {
    authDir: paths.authDir,
    authDbFile: paths.authDbFile,
    setupTokenFile: paths.setupTokenFile,
    localAuthStateFile: authStatePath(notesDir),
    safetyAcceptanceFile: safetyAcceptancePath(notesDir),
    onboardingChecklistFile: checklistFilePath(notesDir),
    betaPrivacyConsentFile: betaPrivacyConsentPath(notesDir)
  };
}

function isAuthProtectedPath(notesDir, candidatePath) {
  if (typeof candidatePath !== 'string' || !candidatePath.trim()) return false;
  const protectedPaths = authProtectedPathInfo(notesDir);
  const resolvedCandidate = path.resolve(candidatePath);
  return resolvedCandidate === path.resolve(protectedPaths.setupTokenFile) ||
    resolvedCandidate === path.resolve(protectedPaths.safetyAcceptanceFile) ||
    resolvedCandidate === path.resolve(protectedPaths.onboardingChecklistFile) ||
    resolvedCandidate === path.resolve(protectedPaths.betaPrivacyConsentFile) ||
    isPathInside(protectedPaths.authDir, resolvedCandidate);
}

function filterAuthProtectedPaths(notesDir, candidatePaths) {
  return (Array.isArray(candidatePaths) ? candidatePaths : []).filter(candidatePath => !isAuthProtectedPath(notesDir, candidatePath));
}

function assertNotAuthProtectedPath(notesDir, candidatePath) {
  if (isAuthProtectedPath(notesDir, candidatePath)) {
    throw new AuthProtectedPathError(path.resolve(candidatePath));
  }
  return true;
}

function isMisplacedSecretSegment(segment) {
  const s = segment.toLowerCase();
  if (s === '.env' || (s.startsWith('.env.') && s.length > 5)) {
    return true;
  }
  if (s.endsWith('.key') || s.endsWith('.pem')) {
    return true;
  }
  return s === 'support.log';
}

function isMisplacedSecretPath(candidatePath, notesDir = null) {
  if (Array.isArray(candidatePath)) {
    return candidatePath.some(item => isMisplacedSecretPath(item, notesDir));
  }
  if (typeof candidatePath !== 'string' || !candidatePath.trim()) {
    return false;
  }
  let target = candidatePath.trim();
  if (notesDir && typeof notesDir === 'string') {
    const resolvedNotes = path.resolve(notesDir);
    const resolvedCandidate = path.resolve(notesDir, target);
    if (isPathInside(resolvedNotes, resolvedCandidate)) {
      target = path.relative(resolvedNotes, resolvedCandidate);
    }
  }
  const normalized = target.replace(/\\/g, '/');
  const segments = normalized.split('/').filter(Boolean);
  return segments.some(seg => isMisplacedSecretSegment(seg));
}

module.exports = {
  AuthProtectedPathError,
  authProtectedPathInfo,
  isAuthProtectedPath,
  filterAuthProtectedPaths,
  assertNotAuthProtectedPath,
  isPathInside,
  isMisplacedSecretPath
};
