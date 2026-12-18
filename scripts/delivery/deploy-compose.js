'use strict';

const path = require('path');
const YAML = require('yaml');
const composePolicy = require('../check-compose-env');
const { hash, fail, canonical } = require('./deploy-policy');

function createCompose({ storage, docker, checkPosixAcls = undefined }) {
  const { fs } = storage;
  function args(request, files, envFile) {
    return ['compose', '--project-directory', request.installation, '--project-name', request.projectName,
      '--env-file', envFile, ...files.flatMap(file => ['-f', file])];
  }
  async function render(request, bytes, preview = true) {
    const files = request.composeFiles.map(file => path.join(request.installation, file));
    const temporary = preview ? fs.mkdtempSync(path.join(request.stateDir, 'render-')) : null;
    try {
      const envFile = preview ? path.join(temporary, 'candidate.env') : path.join(request.installation, '.env');
      if (preview) storage.exclusive(envFile, bytes);
      const staged = [];
      for (const file of files) {
        const raw = storage.read(file).toString('utf8');
        const parsed = YAML.parse(raw, { uniqueKeys: true });
        // All service env_file inputs must be this one installation environment.
        // No arbitrary include/extends or alternate service environment sources.
        if (parsed.include || !parsed.services || Object.keys(parsed.services).some(name => name !== 'app')) fail('DEPLOY_PROFILE');
        const app = parsed.services.app;
        if (app.extends || app.profiles) fail('DEPLOY_PROFILE');
        if (app.env_file) {
          if (!Array.isArray(app.env_file) || app.env_file.length !== 1) fail('DEPLOY_PROFILE');
          const item = app.env_file[0];
          if ((typeof item === 'string' ? item : item.path) !== '.env') fail('DEPLOY_PROFILE');
          if (preview) app.env_file = [typeof item === 'string' ? envFile : { ...item, path: envFile }];
        }
        if (preview) {
          const stagedFile = path.join(temporary, path.basename(file));
          storage.exclusive(stagedFile, YAML.stringify(parsed));
          staged.push(stagedFile);
        }
      }
      const output = await docker([...args(request, preview ? staged : files, envFile), 'config', '--format', 'json']);
      const rendered = JSON.parse(output);
      const baselineOutput = files.length === 3 ? await docker([
        ...args(request, (preview ? staged : files).slice(0, 2), envFile), 'config', '--format', 'json'
      ]) : output;
      const envText = bytes.toString('utf8');
      let prefetchedLineage = null;
      let lineageProbed = false;
      const probeTarget = composePolicy.needsRuntimeScheduleLineageProbe({
        cwd: request.installation,
        envContent: envText,
        composeConfig: rendered,
        lstatSync: fs.lstatSync.bind(fs),
        readdirSync: fs.readdirSync.bind(fs)
      });
      if (probeTarget) {
        const runArgs = composePolicy.buildRuntimeScheduleLineageArgs({ ...probeTarget, context: null });
        if (runArgs) {
          lineageProbed = true;
          try { prefetchedLineage = await docker(runArgs); }
          catch (_) { prefetchedLineage = null; }
        }
      }
      // Reuse the complete repository preflight, including optional recovery overlay,
      // but bind its render/process and environment reads to these exact candidate bytes.
      composePolicy.run({ cwd: request.installation,
        argv: request.composeFiles.flatMap(file => ['--compose-file', file]),
        readFileSync: (file, encoding) => path.resolve(file) === path.join(request.installation, '.env') ? envText : storage.read(file).toString(encoding || 'utf8'),
        existsSync: fs.existsSync.bind(fs), lstatSync: fs.lstatSync.bind(fs), realpathSync: fs.realpathSync.bind(fs),
        readdirSync: fs.readdirSync.bind(fs),
        inspectRuntimeLineage: () => (lineageProbed ? prefetchedLineage : null),
        ...(typeof checkPosixAcls === 'function' ? { checkPosixAcls } : {}),
        execFile: (_command, requested) => {
          // The third-file policy also renders the two-file baseline. It must not
          // accidentally validate the recovery overlay against itself.
          const count = requested.filter(item => item === '-f').length;
          if (count !== files.length && count !== 2) fail('DEPLOY_PROFILE');
          return count === files.length ? output : baselineOutput;
        }, logger: { log() {} } });
      if (Object.keys(rendered.services).length !== 1 || !rendered.services.app) fail('DEPLOY_PROFILE');
      return { rendered, hash: hash(canonical(rendered)) };
    } finally { if (temporary) fs.rmSync(temporary, { recursive: true }); }
  }
  async function start(request) {
    const files = request.composeFiles.map(file => path.join(request.installation, file));
    await docker([...args(request, files, path.join(request.installation, '.env')), 'up', '-d', '--no-build', '--no-deps', 'app']);
  }
  async function container(request, { all = false } = {}) {
    const files = request.composeFiles.map(file => path.join(request.installation, file));
    const output = (await docker([...args(request, files, path.join(request.installation, '.env')), 'ps', ...(all ? ['--all'] : []), '-q', 'app'])).trim();
    if (!/^[a-f0-9]{12,64}$/.test(output)) fail('DEPLOY_RUNTIME_IDENTITY');
    const value = JSON.parse(await docker(['container', 'inspect', output]));
    if (!Array.isArray(value) || value.length !== 1) fail('DEPLOY_RUNTIME_IDENTITY');
    const labels = value[0].Config?.Labels || {};
    if (labels['com.docker.compose.project'] !== request.projectName || labels['com.docker.compose.service'] !== 'app' ||
        labels['com.docker.compose.project.working_dir'] !== request.installation) fail('DEPLOY_RUNTIME_IDENTITY');
    return value[0];
  }
  return { render, start, container };
}

module.exports = { createCompose };
