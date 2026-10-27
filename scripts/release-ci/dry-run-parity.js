'use strict';

// Release dry-run parity checker (Amora 2.0 A2-12.3c, docs/release-distribution.md §4/§7).
//
// Deterministic parsing and allowlisting of:
//   1. Workflow top-level triggers (workflow_dispatch only) and permissions (contents: read only)
//   2. Executable dry-run build invocation (exact safe docker buildx build shape)
//   3. Required runtime guarantees (disposable OCI output, ledger reservation check, exit cleanup)
//   4. Prohibiting publication commands, credential logins, signing, and write scopes
//
// Reads files statically; never executes Docker or credentialed commands.

const fs = require('fs');
const path = require('path');
const { BUILD_PARAMETERS } = require('./command-manifest');
const {
  leadingSpaces,
  stripComments,
  spliceLineContinuations,
  tokenizeShellWords,
  splitShellStatements,
  extractAllShellStatements
} = require('./shell-tokenize');

const REPO_ROOT = path.resolve(__dirname, '../..');
const WORKFLOW_PATH = path.join(REPO_ROOT, '.github/workflows/release-dry-run.yml');
const LOCAL_SCRIPT_PATH = path.join(REPO_ROOT, 'scripts/release-ci/local-dry-run.sh');

// Parameters that must appear (dry run replaces `push` with OCI output)
const DRY_RUN_PARAMETERS = BUILD_PARAMETERS.filter(p => p.id !== 'push');

// Patterns that MUST appear in both files
const REQUIRED_PATTERNS = [
  { id: 'oci-output', pattern: /type=oci/, description: 'disposable OCI output' },
  { id: 'ledger-validation', pattern: /isVersionReserved/, description: 'ledger reservation check' },
  { id: 'cleanup', pattern: /rm -rf/, description: 'output cleanup on exit' }
];

// Patterns that must NOT appear in either file
const FORBIDDEN_PATTERNS = [
  { id: 'ghcr-login', pattern: /(?:docker|podman|gh\s+auth|regctl\s+registry|skopeo|oras)\s+login\b|docker\/login-action/i, description: 'login commands or actions' },
  { id: 'push-flag', pattern: /--push\b/, description: '--push flag (must use OCI output)' },
  { id: 'push-true', pattern: /push:\s*true\b|type=image.*push=true|type=registry/i, description: 'push: true (must use OCI output)' },
  { id: 'docker-pull', pattern: /\bdocker\s+pull\b/i, description: 'docker pull command' },
  { id: 'docker-push', pattern: /\bdocker\s+push\b/i, description: 'docker push command' },
  { id: 'docker-tag', pattern: /\bdocker\s+tag\b/i, description: 'docker tag command' },
  { id: 'docker-manifest-create', pattern: /\bdocker\s+manifest\s+create\b/i, description: 'docker manifest create command' },
  { id: 'docker-manifest-push', pattern: /\bdocker\s+manifest\s+push\b/i, description: 'docker manifest push command' },
  { id: 'docker-buildx-imagetools', pattern: /\bdocker\s+buildx\s+imagetools\s+create\b/i, description: 'docker buildx imagetools create command' },
  { id: 'podman-push', pattern: /\bpodman\s+push\b/i, description: 'podman push command' },
  { id: 'crane-copy', pattern: /\bcrane\s+(?:copy|push)\b/i, description: 'crane publication command' },
  { id: 'regctl-copy', pattern: /\bregctl\s+image\s+(?:copy|push)\b/i, description: 'regctl image copy command' },
  { id: 'skopeo-sync', pattern: /\bskopeo\s+(?:sync|copy)\b/i, description: 'skopeo sync/copy command' },
  { id: 'oras-push', pattern: /\boras\s+push\b/i, description: 'oras push command' },
  { id: 'oras-copy', pattern: /\boras\s+copy\b/i, description: 'oras copy command' },
  { id: 'skopeo-copy', pattern: /\bskopeo\s+copy\b/i, description: 'skopeo copy command' },
  { id: 'git-tag-write', pattern: /\bgit\s+tag\b(?!\s+(?:--list|-l\b))/i, description: 'git tag write' },
  { id: 'attest-provenance', pattern: /attest-build-provenance/i, description: 'GitHub Artifact Attestations (unavailable)' },
  { id: 'attestation-verify', pattern: /gh\s+attestation\s+verify/i, description: 'gh attestation verify (unavailable)' },
  { id: 'cosign', pattern: /\bcosign\b/i, description: 'Cosign signing or verification' },
  { id: 'contents-write', pattern: /contents:\s*write\b/i, description: 'contents: write scope' },
  { id: 'id-token-write', pattern: /id-token:\s*write\b/i, description: 'id-token: write scope' },
  { id: 'attestations-write', pattern: /attestations:\s*write\b/i, description: 'attestations: write scope' },
  { id: 'packages-write', pattern: /packages:\s*write\b/i, description: 'packages: write scope' },
  { id: 'actions-write', pattern: /actions:\s*write\b/i, description: 'actions: write scope' },
  { id: 'write-all', pattern: /permissions:\s*write-all\b/i, description: 'permissions: write-all' },
  { id: 'load-flag', pattern: /--load\b/, description: '--load flag (incompatible with multi-platform)' },
  { id: 'workflow-dispatch-call', pattern: /workflow_dispatch\s*\(|gh\s+workflow\s+run\b/i, description: 'actual workflow dispatch' },
  { id: 'ledger-mutation', pattern: /atomicAppend|apply:\s*true\b/i, description: 'ledger mutation' }
];

const FORBIDDEN_COMMAND_PREFIXES = [
  { prefix: ['docker', 'push'], id: 'docker-push', desc: 'docker push command' },
  { prefix: ['docker', 'tag'], id: 'docker-tag', desc: 'docker tag command' },
  { prefix: ['docker', 'pull'], id: 'docker-pull', desc: 'docker pull command' },
  { prefix: ['docker', 'login'], id: 'ghcr-login', desc: 'login commands or actions' },
  { prefix: ['docker', 'manifest', 'create'], id: 'docker-manifest-create', desc: 'docker manifest create command' },
  { prefix: ['docker', 'manifest', 'push'], id: 'docker-manifest-push', desc: 'docker manifest push command' },
  { prefix: ['docker', 'manifest'], id: 'docker-manifest', desc: 'docker manifest command' },
  { prefix: ['docker', 'buildx', 'imagetools', 'create'], id: 'docker-buildx-imagetools', desc: 'docker buildx imagetools create command' },
  { prefix: ['docker', 'buildx', 'imagetools'], id: 'docker-buildx-imagetools', desc: 'docker buildx imagetools create command' },
  { prefix: ['podman', 'push'], id: 'podman-push', desc: 'podman push command' },
  { prefix: ['podman', 'tag'], id: 'podman-tag', desc: 'podman tag command' },
  { prefix: ['podman', 'login'], id: 'ghcr-login', desc: 'login commands or actions' },
  { prefix: ['podman', 'manifest'], id: 'podman-manifest', desc: 'podman manifest command' },
  { prefix: ['crane', 'copy'], id: 'crane-copy', desc: 'crane publication command' },
  { prefix: ['crane', 'push'], id: 'crane-copy', desc: 'crane publication command' },
  { prefix: ['crane', 'auth', 'login'], id: 'ghcr-login', desc: 'login commands or actions' },
  { prefix: ['regctl', 'image', 'copy'], id: 'regctl-copy', desc: 'regctl image copy command' },
  { prefix: ['regctl', 'image', 'push'], id: 'regctl-copy', desc: 'regctl image copy command' },
  { prefix: ['regctl', 'registry', 'login'], id: 'ghcr-login', desc: 'login commands or actions' },
  { prefix: ['skopeo', 'sync'], id: 'skopeo-sync', desc: 'skopeo sync/copy command' },
  { prefix: ['skopeo', 'copy'], id: 'skopeo-copy', desc: 'skopeo copy command' },
  { prefix: ['skopeo', 'login'], id: 'ghcr-login', desc: 'login commands or actions' },
  { prefix: ['oras', 'push'], id: 'oras-push', desc: 'oras push command' },
  { prefix: ['oras', 'copy'], id: 'oras-copy', desc: 'oras copy command' },
  { prefix: ['oras', 'login'], id: 'ghcr-login', desc: 'login commands or actions' },
  { prefix: ['cosign'], id: 'cosign', desc: 'Cosign signing or verification' },
  { prefix: ['gh', 'auth', 'login'], id: 'ghcr-login', desc: 'login commands or actions' },
  { prefix: ['gh', 'workflow', 'run'], id: 'workflow-dispatch-call', desc: 'actual workflow dispatch' },
  { prefix: ['gh', 'attestation', 'verify'], id: 'attestation-verify', desc: 'gh attestation verify (unavailable)' }
];

// Applies a single buildx flag to the flags record.
function applyBuildxFlag(flags, flagName, flagValue, nextArg) {
  let consumedNext = false;
  const resolveVal = () => {
    if (flagValue !== null) return flagValue;
    consumedNext = true;
    return nextArg;
  };

  switch (flagName) {
    case '--push':
      flags.push = true;
      break;
    case '--load':
      flags.load = true;
      break;
    case '--target': {
      const v = resolveVal();
      if (v !== undefined) flags.target.push(v);
      break;
    }
    case '--platform': {
      const v = resolveVal();
      if (v !== undefined) flags.platform.push(v);
      break;
    }
    case '--output':
    case '-o': {
      const v = resolveVal();
      if (v !== undefined) flags.output.push(v);
      break;
    }
    case '--tag':
    case '-t': {
      const v = resolveVal();
      if (v !== undefined) flags.tag.push(v);
      break;
    }
    case '--build-arg': {
      const v = resolveVal();
      if (v !== undefined) flags.buildArg.push(v);
      break;
    }
    case '--attest': {
      const v = resolveVal();
      if (v !== undefined) flags.attest.push(v);
      break;
    }
    case '--sbom': {
      const v = flagValue !== null ? flagValue : (nextArg && !nextArg.startsWith('-') ? (consumedNext = true, nextArg) : 'true');
      flags.sbom.push(v);
      break;
    }
    case '--provenance': {
      const v = flagValue !== null ? flagValue : (nextArg && !nextArg.startsWith('-') ? (consumedNext = true, nextArg) : 'mode=max');
      flags.provenance.push(v);
      break;
    }
    default:
      flags.unknownFlags.push(flagName);
      break;
  }

  return consumedNext;
}

// Parses docker buildx build flags from tokenized arguments.
function parseDockerBuildxFlags(tokens) {
  let startIndex = 0;
  if (tokens[0] === 'docker') startIndex++;
  if (tokens[startIndex] === 'buildx') startIndex++;
  if (tokens[startIndex] === 'build') startIndex++;

  const args = tokens.slice(startIndex);
  const flags = {
    target: [], platform: [], output: [], tag: [], buildArg: [],
    attest: [], sbom: [], provenance: [], push: false, load: false,
    context: null, unknownFlags: []
  };

  let i = 0;
  while (i < args.length) {
    const arg = args[i];
    if (arg === '.') {
      flags.context = '.';
      i++;
      continue;
    }
    if (arg.startsWith('-')) {
      let flagName = arg;
      let flagValue = null;
      const eqIdx = arg.indexOf('=');
      if (eqIdx !== -1) {
        flagName = arg.slice(0, eqIdx);
        flagValue = arg.slice(eqIdx + 1);
      }
      const consumedNext = applyBuildxFlag(flags, flagName, flagValue, args[i + 1]);
      i += consumedNext ? 2 : 1;
      continue;
    }
    if (flags.context === null) flags.context = arg;
    else flags.unknownFlags.push(arg);
    i++;
  }

  return flags;
}

// Validates the parsed docker buildx build flags against the safe dry-run specification.
function validateBuildInvocation(flags, label) {
  const errors = [];
  if (flags.push) errors.push(`${label}: contains forbidden pattern '--push flag (must use OCI output)' (push-flag)`);
  if (flags.load) errors.push(`${label}: contains forbidden pattern '--load flag (incompatible with multi-platform)' (load-flag)`);
  if (flags.unknownFlags.length > 0) errors.push(`${label}: contains unknown or unapproved flag '${flags.unknownFlags.join(', ')}'`);

  const validTargets = new Set(label === 'workflow' ? ['runtime'] : ['${BUILD_TARGET}']);
  if (flags.target.length === 0) errors.push(`${label}: missing manifest parameter 'target'`);
  else if (flags.target.length > 1 || !validTargets.has(flags.target[0])) errors.push(`${label}: target must be 'runtime' (found '${flags.target.join(', ')}')`);

  const validPlatforms = new Set(label === 'workflow' ? ['linux/amd64,linux/arm64'] : ['${PLATFORMS}']);
  if (flags.platform.length === 0) errors.push(`${label}: missing manifest parameter 'platforms'`);
  else if (flags.platform.length > 1 || !validPlatforms.has(flags.platform[0])) errors.push(`${label}: platforms must be 'linux/amd64,linux/arm64' (found '${flags.platform.join(', ')}')`);

  if (flags.output.length === 0) {
    errors.push(`${label}: missing required pattern 'disposable OCI output' (oci-output)`);
  } else if (flags.output.length > 1) {
    errors.push(`${label}: multiple output destinations found (expected exactly one OCI output)`);
  } else {
    const out = flags.output[0];
    if (/type=registry\b/i.test(out)) {
      errors.push(`${label}: contains forbidden pattern 'push: true (must use OCI output)' (push-true)`);
      errors.push(`${label}: forbidden registry output type (type=registry)`);
    } else if (/type=image\b/i.test(out)) {
      if (/push(?:=true|=1|\b)/i.test(out)) errors.push(`${label}: contains forbidden pattern 'push: true (must use OCI output)' (push-true)`);
      errors.push(`${label}: forbidden image output type (type=image)`);
    } else if (out !== 'type=oci,dest=${DRY_RUN_OUTPUT}/image.tar') {
      errors.push(`${label}: missing required pattern 'disposable OCI output' (oci-output)`);
    }
  }

  if (flags.tag.length === 0) errors.push(`${label}: missing manifest parameter 'tag'`);
  else if (flags.tag.length > 1) errors.push(`${label}: multiple tags found (expected exactly one tag)`);
  else {
    const expectedTag = label === 'workflow'
      ? '${IMAGE_REPOSITORY}:${RELEASE_VERSION}'
      : '${IMAGE_REF}';
    if (flags.tag[0] !== expectedTag) errors.push(`${label}: tag must be exactly '${expectedTag}'`);
  }

  const expectedBuildArgs = ['IMAGE_REVISION=${IMAGE_REVISION}', 'IMAGE_VERSION=${RELEASE_VERSION}', 'APP_DATA_FORMAT_VERSION=2'];
  if (flags.buildArg.length !== expectedBuildArgs.length ||
      expectedBuildArgs.some((value, index) => flags.buildArg[index] !== value)) {
    errors.push(`${label}: build arguments must be exactly IMAGE_REVISION, IMAGE_VERSION, and APP_DATA_FORMAT_VERSION once, in order`);
  }

  if (flags.sbom.length > 0 || flags.provenance.length > 0 ||
      flags.attest.length !== 2 ||
      flags.attest[0] !== 'type=sbom' ||
      flags.attest[1] !== 'type=provenance,mode=max') {
    errors.push(`${label}: attestations must be exactly SBOM and provenance mode=max once, in order`);
  }

  if (flags.context !== '.') errors.push(`${label}: missing manifest parameter 'context'`);
  return errors;
}

// Checks command tokens against publication, registry-modifying, or credentialed commands.
function checkForbiddenExecutableCommands(statements, label) {
  const errors = [];

  for (const stmt of statements) {
    const tokens = tokenizeShellWords(stmt);
    if (tokens.length === 0) continue;

    for (const entry of FORBIDDEN_COMMAND_PREFIXES) {
      if (entry.prefix.every((word, idx) => tokens[idx] === word)) {
        errors.push(`${label}: contains forbidden pattern '${entry.desc}' (${entry.id})`);
      }
    }

    if (tokens[0] === 'git' && tokens[1] === 'tag') {
      const isList = tokens.some(t => t === '-l' || t === '--list');
      if (!isList) errors.push(`${label}: contains forbidden pattern 'git tag write' (git-tag-write)`);
    }

    if (/workflow_dispatch\s*\(/i.test(stmt)) {
      errors.push(`${label}: contains forbidden pattern 'actual workflow dispatch' (workflow-dispatch-call)`);
    }
    if (/atomicAppend|apply:\s*true\b/i.test(stmt)) {
      errors.push(`${label}: contains forbidden pattern 'ledger mutation' (ledger-mutation)`);
    }
  }

  return errors;
}

function checkForbiddenExecutableText(executableScript, label) {
  const errors = [];
  const normalized = executableScript
    .replace(/\\([A-Za-z])/g, '$1')
    .replace(/["']/g, '');
  for (const forbidden of FORBIDDEN_PATTERNS) {
    forbidden.pattern.lastIndex = 0;
    if (forbidden.pattern.test(normalized)) {
      errors.push(`${label}: contains forbidden pattern '${forbidden.description}' (${forbidden.id})`);
    }
  }
  return errors;
}

function checkExactShellAssignment(statements, name, expectedValue, label) {
  const assignments = [];
  for (const statement of statements) {
    const tokens = tokenizeShellWords(statement);
    const matchingTokens = tokens.filter(token => token.startsWith(`${name}=`));
    for (const token of matchingTokens) {
      assignments.push({ value: token.slice(name.length + 1), standalone: tokens.length === 1 });
    }
  }
  if (assignments.length !== 1 || !assignments[0].standalone || assignments[0].value !== expectedValue) {
    return [`${label}: ${name} must be assigned exactly once to '${expectedValue}'`];
  }
  return [];
}

function checkCanonicalWorkflowSyntax(content) {
  const errors = [];
  const clean = content.replace(/\r\n/g, '\n').split('\n').map(stripComments);
  for (const line of clean) {
    const trimmed = line.trim();
    if (!trimmed) continue;
    if (/^(?:-\s*)?(?:run|uses|permissions)\s+:/.test(trimmed)) {
      errors.push('workflow: noncanonical spacing around run/uses/permissions key is forbidden');
    }
    if (/^(?:-\s*)?["'](?:run|uses|permissions)["']\s*:/.test(trimmed)) {
      errors.push('workflow: quoted run/uses/permissions keys are forbidden');
    }
    if (/^-\s*\{[^}]*\b(?:run|uses|permissions)\s*:/.test(trimmed)) {
      errors.push('workflow: flow-mapping steps are forbidden');
    }
    if (/^(?:-\s*)?run:\s*(?:>|>-|>\+|\|\d+|\|-\d+|\|\+\d+|&|\*)/.test(trimmed)) {
      errors.push('workflow: run steps must use the canonical literal block form `run: |`');
    }
    if (/^(?:-\s*)?uses:\s*(?:&|\*)/.test(trimmed) || /^<<:/.test(trimmed)) {
      errors.push('workflow: YAML anchors, aliases, and merge keys are forbidden');
    }
    if (/(?:^|[\s{[,])[&*][^\s\[\]{},]+(?=$|[\s}\],])/.test(trimmed)) {
      errors.push('workflow: YAML anchors and aliases are forbidden anywhere in workflow source');
    }
  }
  return [...new Set(errors)];
}

// Parses and strictly validates workflow triggers: workflow_dispatch only.
function parseWorkflowTriggers(lines) {
  const errors = [];
  const onIndex = lines.findIndex(l => /^on:/m.test(l.trim()));
  if (onIndex === -1) return ['workflow: must be triggered by workflow_dispatch only'];

  const onLine = lines[onIndex].trim();
  if (onLine.startsWith('on:') && onLine.length > 3) {
    const inline = onLine.slice(3).trim();
    if (inline === 'workflow_dispatch') return [];
    if (inline.startsWith('[') && inline.endsWith(']')) {
      const items = inline.slice(1, -1).split(',').map(s => s.trim()).filter(Boolean);
      if (items.length === 1 && items[0] === 'workflow_dispatch') return [];
    }
    return ['workflow: must be triggered by workflow_dispatch only'];
  }

  const triggers = [];
  let i = onIndex + 1;
  const onIndent = leadingSpaces(lines[onIndex]);

  while (i < lines.length) {
    const line = lines[i];
    const trimmed = line.trim();
    if (trimmed === '') { i++; continue; }
    const indent = leadingSpaces(line);
    if (indent <= onIndent) break;

    if (indent === onIndent + 2 || (onIndent === 0 && indent === 2)) {
      if (trimmed.startsWith('-')) {
        triggers.push(trimmed.slice(1).trim());
      } else {
        const colonIdx = trimmed.indexOf(':');
        triggers.push((colonIdx !== -1 ? trimmed.slice(0, colonIdx) : trimmed).trim());
      }
    }
    i++;
  }

  if (triggers.length === 0 || triggers.some(t => t !== 'workflow_dispatch')) {
    errors.push('workflow: must be triggered by workflow_dispatch only');
    if (triggers.includes('push')) errors.push('workflow: must not trigger on push');
    if (triggers.includes('pull_request')) errors.push('workflow: must not trigger on pull_request');
  }

  return errors;
}

// Parses and strictly validates workflow permissions: contents: read only.
function parseWorkflowPermissionsBlock(lines) {
  const errors = [];
  const permIndex = lines.findIndex(l => /^permissions:/m.test(l.trim()));
  if (permIndex === -1) return ['workflow: must declare contents: read permission'];

  const permLine = lines[permIndex].trim();
  if (leadingSpaces(lines[permIndex]) !== 0) {
    return ['workflow: permissions must be a single top-level mapping containing exactly contents: read'];
  }
  if (permLine.startsWith('permissions:') && permLine.length > 12) {
    const inline = permLine.slice(12).trim();
    if (inline === 'contents: read') return [];
    if (inline === 'write-all') errors.push('workflow: contains forbidden pattern \'write-all\' (write-all)');
    else if (inline === 'read-all') errors.push('workflow: permissions must be exactly contents: read (no read-all)');
    errors.push('workflow: must declare contents: read permission');
    return errors;
  }

  const permissions = {};
  let i = permIndex + 1;
  const permIndent = leadingSpaces(lines[permIndex]);

  while (i < lines.length) {
    const line = lines[i];
    const trimmed = line.trim();
    if (trimmed === '') { i++; continue; }
    const indent = leadingSpaces(line);
    if (indent <= permIndent) break;

    const colonIdx = trimmed.indexOf(':');
    if (colonIdx !== -1) {
      permissions[trimmed.slice(0, colonIdx).trim()] = trimmed.slice(colonIdx + 1).trim();
    }
    i++;
  }

  const permKeys = Object.keys(permissions);
  if (permKeys.length === 0 || permissions.contents !== 'read') {
    errors.push('workflow: must declare contents: read permission');
  }

  const extraKeys = permKeys.filter(k => k !== 'contents');
  if (extraKeys.length > 0) {
    errors.push(`workflow: permissions must be exactly contents: read (found extra keys: ${extraKeys.join(', ')})`);
    for (const key of extraKeys) {
      if (key === 'actions' && permissions[key] === 'write') {
        errors.push('workflow: contains forbidden pattern \'actions: write scope\' (actions-write)');
      } else if (permissions[key] === 'write') {
        errors.push(`workflow: contains forbidden pattern '${key}: write scope' (${key}-write)`);
      }
    }
  }

  if (permissions.contents === 'write') {
    errors.push('workflow: contains forbidden pattern \'contents: write scope\' (contents-write)');
  }

  const additionalPermissionBlocks = lines
    .map((line, index) => ({ line, index }))
    .filter(item => item.index !== permIndex && /^permissions:/m.test(item.line.trim()));
  if (additionalPermissionBlocks.length > 0) {
    errors.push('workflow: job-level or duplicate permissions blocks are forbidden');
  }

  return errors;
}

// Extracts run step code and uses actions from workflow YAML.
function extractWorkflowRunSteps(yamlContent) {
  const lines = yamlContent.replace(/\r\n/g, '\n').split('\n');
  const runBlocks = [];
  const usesActions = [];
  let inRunBlock = false;
  let runIndent = 0;
  let currentRunLines = [];

  for (let i = 0; i < lines.length; i++) {
    const rawLine = lines[i];
    const stripped = stripComments(rawLine);
    const trimmed = stripped.trim();

    if (inRunBlock) {
      if (trimmed === '') {
        currentRunLines.push('');
        continue;
      }
      const indent = leadingSpaces(stripped);
      if (indent <= runIndent) {
        inRunBlock = false;
        runBlocks.push(currentRunLines.join('\n'));
        currentRunLines = [];
      } else {
        currentRunLines.push(stripped);
        continue;
      }
    }

    const usesMatch = /^(?:-\s+)?uses:\s*(.+)$/.exec(trimmed);
    if (usesMatch) {
      usesActions.push(usesMatch[1].trim());
      continue;
    }

    const runMatch = /^(\s*)(?:-\s+)?run:\s*(.*)$/.exec(stripped);
    if (runMatch) {
      const baseIndent = runMatch[1].length;
      const rest = runMatch[2].trim();
      if (rest === '|' || rest === '|-' || rest === '|+') {
        inRunBlock = true;
        runIndent = baseIndent;
        currentRunLines = [];
      } else if (rest.length > 0) {
        runBlocks.push(rest);
      }
    }
  }

  if (inRunBlock && currentRunLines.length > 0) runBlocks.push(currentRunLines.join('\n'));
  return { runBlocks, usesActions };
}

// Validates uses actions in workflow steps against forbidden actions.
function checkWorkflowUses(usesActions, label) {
  const errors = [];
  const allowedActions = new Set([
    'actions/checkout@v4',
    'docker/setup-qemu-action@v3',
    'docker/setup-buildx-action@v3'
  ]);
  for (const action of usesActions) {
    if (!allowedActions.has(action)) {
      errors.push(`${label}: action is not in the closed dry-run allowlist: ${action}`);
    }
    if (/docker\/login-action/i.test(action)) {
      errors.push(`${label}: contains forbidden pattern 'login commands or actions' (ghcr-login)`);
    }
    if (/docker\/build-push-action/i.test(action)) {
      errors.push(`${label}: contains forbidden build-push action (must use dry-run buildx script)`);
    }
    if (/upload-artifact/i.test(action)) {
      errors.push(`${label}: contains forbidden pattern 'artifact upload'`);
    }
    if (/attest-build-provenance/i.test(action)) {
      errors.push(`${label}: contains forbidden pattern 'GitHub Artifact Attestations (unavailable)' (attest-provenance)`);
    }
    if (/cosign/i.test(action)) {
      errors.push(`${label}: contains forbidden pattern 'Cosign signing or verification' (cosign)`);
    }
  }
  return errors;
}

// Validates raw file content for release dry-run parity and safety contracts.
function checkContent(content, label, { isWorkflow = false } = {}) {
  const errors = [];
  if (typeof content !== 'string') return [`${label}: invalid content`];

  let executableScript = content;

  if (isWorkflow) {
    const rawLines = content.replace(/\r\n/g, '\n').split('\n');
    const strippedLines = rawLines.map(l => stripComments(l));

    errors.push(...checkCanonicalWorkflowSyntax(content));
    errors.push(...parseWorkflowTriggers(strippedLines));
    errors.push(...parseWorkflowPermissionsBlock(strippedLines));

    const { runBlocks, usesActions } = extractWorkflowRunSteps(content);
    errors.push(...checkWorkflowUses(usesActions, label));
    executableScript = runBlocks.join('\n\n');
  }

  const statements = extractAllShellStatements(executableScript);

  if (!statements.some(s => /isVersionReserved\b/.test(s) || /release-source-cli\.js["']?\s+--prepare\b/.test(s))) {
    errors.push(`${label}: missing required pattern 'ledger reservation check' (ledger-validation)`);
  }
  if (!statements.some(s => /rm\s+-rf\b/.test(s))) {
    errors.push(`${label}: missing required pattern 'output cleanup on exit' (cleanup)`);
  }

  errors.push(...checkForbiddenExecutableCommands(statements, label));
  errors.push(...checkForbiddenExecutableText(spliceLineContinuations(stripComments(executableScript)), label));

  if (label === 'local-script') {
    errors.push(...checkExactShellAssignment(statements, 'BUILD_TARGET', 'runtime', label));
    errors.push(...checkExactShellAssignment(statements, 'PLATFORMS', 'linux/amd64,linux/arm64', label));
    errors.push(...checkExactShellAssignment(
      statements,
      'IMAGE_REF',
      '${IMAGE_REPOSITORY}:${RELEASE_VERSION}',
      label
    ));
  }

  const buildxInvocations = [];
  for (const stmt of statements) {
    const tokens = tokenizeShellWords(stmt);
    if (tokens.length >= 3 && tokens[0] === 'docker' && tokens[1] === 'buildx' && tokens[2] === 'build') {
      buildxInvocations.push(tokens);
    }
  }

  if (buildxInvocations.length === 0) {
    if (!statements.some(s => /type=oci\b/.test(s))) {
      errors.push(`${label}: missing required pattern 'disposable OCI output' (oci-output)`);
    }
    errors.push(`${label}: missing executable docker buildx build invocation`);
  } else if (buildxInvocations.length > 1) {
    errors.push(`${label}: multiple docker buildx build invocations found (expected exactly 1)`);
  } else {
    const flags = parseDockerBuildxFlags(buildxInvocations[0]);
    errors.push(...validateBuildInvocation(flags, label));
  }

  return [...new Set(errors)];
}

function checkFile(filePath, label) {
  if (!fs.existsSync(filePath)) {
    if (label === 'workflow' && filePath === WORKFLOW_PATH) {
      // Hosted release dry-run workflow is retired under Gandalf GD-07.
      return [];
    }
    return [`${label}: file not found at ${path.relative(REPO_ROOT, filePath)}`];
  }

  const content = fs.readFileSync(filePath, 'utf8');
  const isWorkflow = label === 'workflow' || filePath.endsWith('.yml') || filePath.endsWith('.yaml');
  return checkContent(content, label, { isWorkflow });
}

function checkParameterPresence(content, param, label) {
  if (typeof content !== 'string' || !param || !param.id) return false;

  const clean = stripComments(content);
  if (!clean.trim()) return false;

  switch (param.id) {
    case 'context':
      return /(?:^|\s)\.\s*$/m.test(clean) || /context:\s*\./.test(clean);
    case 'target':
      return /--target(?:\s+|=)(?:"runtime"|runtime|"\$\{BUILD_TARGET\}"|\$\{BUILD_TARGET\}|\$BUILD_TARGET|"\$BUILD_TARGET")|target:\s*runtime/i.test(clean);
    case 'platforms':
      return /linux\/amd64.*linux\/arm64|\$\{PLATFORMS\}|\$PLATFORMS/i.test(clean);
    case 'tag':
      return /--(?:tag|t)(?:\s+|=)|tags:\s*/i.test(clean);
    case 'build-arg-revision':
      return /IMAGE_REVISION/i.test(clean);
    case 'build-arg-version':
      return /IMAGE_VERSION/i.test(clean);
    case 'build-arg-data-format':
      return /APP_DATA_FORMAT_VERSION=2/i.test(clean);
    case 'sbom':
      return /type=sbom|sbom:\s*true/i.test(clean);
    case 'provenance':
      return /type=provenance|provenance:/i.test(clean);
    default:
      return false;
  }
}

function checkWorkflowPermissions(workflowPath = WORKFLOW_PATH) {
  if (typeof workflowPath === 'string' && !fs.existsSync(workflowPath)) {
    if (workflowPath === WORKFLOW_PATH) {
      // Retired hosted release workflow has no triggers or permissions.
      return [];
    }
    return [`workflow: file not found at ${path.relative(REPO_ROOT, workflowPath)}`];
  }

  const content = typeof workflowPath === 'string' ? fs.readFileSync(workflowPath, 'utf8') : '';
  const lines = content.replace(/\r\n/g, '\n').split('\n').map(l => stripComments(l));

  const errors = [];
  errors.push(...parseWorkflowTriggers(lines));
  errors.push(...parseWorkflowPermissionsBlock(lines));
  return [...new Set(errors)];
}

function runParityCheck({ workflowPath = WORKFLOW_PATH, localScriptPath = LOCAL_SCRIPT_PATH, logger = console } = {}) {
  const errors = [];

  if (fs.existsSync(workflowPath)) {
    errors.push(...checkFile(workflowPath, 'workflow'));
  } else if (workflowPath === WORKFLOW_PATH) {
    logger.log('Hosted release dry-run workflow is retired (all release rehearsals are strictly local).');
  } else {
    errors.push(`workflow: file not found at ${path.relative(REPO_ROOT, workflowPath)}`);
  }

  errors.push(...checkFile(localScriptPath, 'local-script'));

  const uniqueErrors = [...new Set(errors)];

  if (uniqueErrors.length > 0) {
    logger.error('Release dry-run parity check FAILED:');
    for (const error of uniqueErrors) {
      logger.error(`  ✗ ${error}`);
    }
    process.exitCode = 1;
    return { passed: false, errors: uniqueErrors };
  }

  logger.log('Release dry-run parity check passed.');
  return { passed: true, errors: [] };
}

module.exports = {
  DRY_RUN_PARAMETERS,
  REQUIRED_PATTERNS,
  FORBIDDEN_PATTERNS,
  FORBIDDEN_COMMAND_PREFIXES,
  stripComments,
  spliceLineContinuations,
  tokenizeShellWords,
  splitShellStatements,
  extractAllShellStatements,
  applyBuildxFlag,
  parseDockerBuildxFlags,
  validateBuildInvocation,
  parseWorkflowTriggers,
  parseWorkflowPermissionsBlock,
  extractWorkflowRunSteps,
  checkWorkflowUses,
  checkForbiddenExecutableCommands,
  checkForbiddenExecutableText,
  checkExactShellAssignment,
  checkCanonicalWorkflowSyntax,
  checkContent,
  checkFile,
  checkParameterPresence,
  checkWorkflowPermissions,
  runParityCheck,
  WORKFLOW_PATH,
  LOCAL_SCRIPT_PATH
};

if (require.main === module) {
  runParityCheck();
}
