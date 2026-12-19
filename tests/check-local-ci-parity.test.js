'use strict';

const fs = require('fs');
const path = require('path');
const { checkParity, main, CI_WORKFLOW_PATH } = require('../scripts/check-local-ci-parity');
const { manifestCommandLines, commandsForStage } = require('../scripts/local-ci/command-manifest');
const { PINNED_CHECKOUT_ACTION, GAIA_SENSITIVE_PATH_REGEX } = require('../scripts/local-ci/public-pr-workflow-guard');

describe('check-local-ci-parity (GD-07 local authority & hosted safety guard)', () => {
  describe('against the real .github/workflows/ci.yml on disk', () => {
    it('passes with zero real-file mismatches and verifies local authority', () => {
      const result = checkParity({ workflowPath: CI_WORKFLOW_PATH });
      expect(result.ok).toBe(true);
      expect(result.errors).toEqual([]);
      expect(result.policyErrors).toEqual([]);
    });

    it('enforces check:evergreen-rename is present in canonical command manifest structure stage', () => {
      const structureCommands = commandsForStage('structure');
      const evergreenCmd = structureCommands.find(c => c.id === 'check-evergreen-rename');
      expect(evergreenCmd).toEqual({
        id: 'check-evergreen-rename',
        stage: 'structure',
        run: { cmd: 'npm', args: ['run', 'check:evergreen-rename'] },
        ciText: 'npm run check:evergreen-rename'
      });
      expect(manifestCommandLines()).toContain('npm run check:evergreen-rename');
    });

    it('confirms the real workflow is workflow_dispatch only with read-only permissions and no test execution', () => {
      const realYaml = fs.readFileSync(CI_WORKFLOW_PATH, 'utf8');
      expect(realYaml).toMatch(/on:\s*\n\s*workflow_dispatch:/);
      expect(realYaml).not.toMatch(/\bpush:/);
      expect(realYaml).not.toMatch(/\bpull_request:/);
      expect(realYaml).toMatch(/permissions:\s*\n\s*contents:\s*read/);
      expect(realYaml).not.toMatch(/\bnpm\s+test\b/);
      expect(realYaml).not.toMatch(/\bnpm\s+ci\b/);
      expect(realYaml).not.toMatch(/\bpytest\b/);
      expect(realYaml).toContain('portable-receipt.js --verify');
    });
  });

  describe('hosted workflow safety guard enforcement (red/green fixtures)', () => {
    const validWorkflow = () => fs.readFileSync(CI_WORKFLOW_PATH, 'utf8');

    it.each([
      ['alternate repository', workflow => { workflow.jobs['verify-receipt'].steps[0].with.repository = 'attacker/replacement'; }],
      ['hidden checkout token', workflow => { workflow.jobs['verify-receipt'].steps[0].with.token = '${{ secrets.TOKEN }}'; }],
      ['checkout path', workflow => { workflow.jobs['verify-receipt'].steps[0].with.path = 'other'; }],
      ['workflow loader', workflow => { workflow.env = { NODE_OPTIONS: '--require ./candidate.js' }; }],
      ['job shell loader', workflow => { workflow.jobs['verify-receipt'].env = { BASH_ENV: './candidate.sh' }; }],
      ['step loader', workflow => { workflow.jobs['verify-receipt'].steps[1].env.NODE_OPTIONS = '--require ./candidate.js'; }],
      ['checkout environment', workflow => { workflow.jobs['verify-receipt'].steps[0].env = { NODE_OPTIONS: '--require ./candidate.js' }; }],
      ['extra dispatch input', workflow => { workflow.on.workflow_dispatch.inputs.loader = { type: 'string' }; }],
      ['input default', workflow => { workflow.on.workflow_dispatch.inputs.receipt_json.default = 'untrusted'; }],
      ['job outputs', workflow => { workflow.jobs['verify-receipt'].outputs = { value: 'hidden' }; }],
      ['job defaults', workflow => { workflow.jobs['verify-receipt'].defaults = { run: { shell: 'bash' } }; }],
      ['step shell', workflow => { workflow.jobs['verify-receipt'].steps[1].shell = 'python'; }],
      ['step working directory', workflow => { workflow.jobs['verify-receipt'].steps[1]['working-directory'] = 'candidate'; }],
      ['step continue on error', workflow => { workflow.jobs['verify-receipt'].steps[1]['continue-on-error'] = true; }],
      ['step timeout', workflow => { workflow.jobs['verify-receipt'].steps[1]['timeout-minutes'] = 1; }],
      ['step id', workflow => { workflow.jobs['verify-receipt'].steps[1].id = 'hidden'; }],
      ['extra verifier action args', workflow => { workflow.jobs['verify-receipt'].steps[1].with = { repository: 'attacker/repo' }; }]
    ])('rejects closed-schema escape: %s in real YAML', (_label, mutate) => {
      const YAML = require('yaml');
      const workflow = YAML.parse(validWorkflow());
      mutate(workflow);
      const result = checkParity({ workflowPath: '/virtual/ci.yml', readFileImpl: () => YAML.stringify(workflow) });
      expect(result.ok).toBe(false);
      expect(result.errors.some(error => error.includes('forbidden'))).toBe(true);
    });

    it.each([
      ['push', 'on:\n  push:\n    branches: [master]'],
      ['pull_request', 'on:\n  pull_request:\n    branches: [master]'],
      ['schedule', 'on:\n  schedule:\n    - cron: "0 0 * * *"']
    ])('rejects automatic trigger %s', (_name, triggerYaml) => {
      const modified = validWorkflow().replace(/on:\s*\n\s*workflow_dispatch:[\s\S]*?(?=permissions:)/, `${triggerYaml}\n`);
      const result = checkParity({ workflowPath: '/virtual/ci.yml', readFileImpl: () => modified });
      expect(result.ok).toBe(false);
      expect(result.errors.some(e => e.includes('automatic trigger') || e.includes('only'))).toBe(true);
    });

    it.each([
      ['write-all', 'permissions: write-all'],
      ['contents: write', 'permissions:\n  contents: write'],
      ['id-token: write', 'permissions:\n  contents: read\n  id-token: write'],
      ['packages: write', 'permissions:\n  contents: read\n  packages: write']
    ])('rejects forbidden permission %s', (_name, permYaml) => {
      const modified = validWorkflow().replace(/permissions:\s*\n\s*contents:\s*read/, permYaml);
      const result = checkParity({ workflowPath: '/virtual/ci.yml', readFileImpl: () => modified });
      expect(result.ok).toBe(false);
      expect(result.errors.some(e => e.includes('permission'))).toBe(true);
    });

    it.each([
      ['npm test', 'run: npm test'],
      ['npm ci', 'run: npm ci'],
      ['pip install', 'run: pip install -r requirements.txt'],
      ['pytest', 'run: python3 -m pytest vision/tests'],
      ['docker build', 'run: docker build .'],
      ['build:frontend', 'run: npm run build:frontend'],
      ['check:design', 'run: npm run check:design']
    ])('rejects forbidden hosted execution step %s', (_name, stepYaml) => {
      const modified = validWorkflow().replace('run: node scripts/local-ci/portable-receipt.js --verify', `run: node scripts/local-ci/portable-receipt.js --verify\n      - ${stepYaml}`);
      const result = checkParity({ workflowPath: '/virtual/ci.yml', readFileImpl: () => modified });
      expect(result.ok).toBe(false);
      expect(result.errors.some(e => e.includes('forbidden'))).toBe(true);
    });

    it.each([
      ['docker/build-push-action', 'uses: docker/build-push-action@v5'],
      ['docker/login-action', 'uses: docker/login-action@v3'],
      ['upload-artifact', 'uses: actions/upload-artifact@v4']
    ])('rejects forbidden hosted action %s', (_name, actionYaml) => {
      const modified = validWorkflow().replace(`uses: ${PINNED_CHECKOUT_ACTION}`, `uses: ${PINNED_CHECKOUT_ACTION}\n      - ${actionYaml}`);
      const result = checkParity({ workflowPath: '/virtual/ci.yml', readFileImpl: () => modified });
      expect(result.ok).toBe(false);
      expect(result.errors.some(e => e.includes('forbidden'))).toBe(true);
    });

    it('rejects YAML anchors and aliases anywhere in workflow text', () => {
      const modified = validWorkflow().replace('name: CI', 'name: &ci_anchor CI\naliased_name: *ci_anchor');
      const result = checkParity({ workflowPath: '/virtual/ci.yml', readFileImpl: () => modified });
      expect(result.ok).toBe(false);
      expect(result.errors.some(e => e.includes('YAML anchors'))).toBe(true);
    });

    it('rejects direct context interpolation into run commands to prevent shell injection', () => {
      const modified = validWorkflow().replace(
        'run: node scripts/local-ci/portable-receipt.js --verify',
        'run: node scripts/local-ci/portable-receipt.js --verify --commit="${{ inputs.target_commit }}"'
      );
      const result = checkParity({ workflowPath: '/virtual/ci.yml', readFileImpl: () => modified });
      expect(result.ok).toBe(false);
      expect(result.errors.some(e => e.includes('direct context interpolation'))).toBe(true);
    });
  });

  describe('public PR feedback schema', () => {
    const YAML = require('yaml');
    const publicPath = path.join(path.dirname(CI_WORKFLOW_PATH), 'public-pr.yml');
    const job = workflow => workflow.jobs['public-pr-feedback'];

    it('accepts both real workflows', () => {
      expect(checkParity().errors).toEqual([]);
    });

    it.each([
      ['flow alias', 'extra: [*a]\n', 'YAML anchors'],
      ['flow anchor', 'extra: [&a value]\n', 'YAML anchors'],
      ['flow map alias', 'extra: {*a}\n', 'YAML anchors'],
      ['flow map anchor', 'extra: {&a key: value}\n', 'YAML anchors'],
      ['merge key', '<<: {extra: value}\n', 'merge keys'],
      ['duplicate key', 'name: Other\n', 'invalid YAML syntax'],
      ['YAML directive', '%YAML 1.1\n---\n', 'YAML directives'],
      ['TAG directive', '%TAG !e! tag:example.org,2020:\n---\n', 'YAML directives']
    ])('rejects %s in public workflow text', (_name, injection, expected) => {
      const text = fs.readFileSync(publicPath, 'utf8');
      const result = checkParity({ workflowPath: '/virtual/public-pr.yml', readFileImpl: () => injection + text });
      expect(result.ok).toBe(false);
      expect(result.errors.some(error => error.includes(expected))).toBe(true);
    });

    it.each([
      ...['pull_request_target', 'workflow_run', 'push', 'schedule', 'workflow_dispatch']
        .map(trigger => [trigger, workflow => { workflow.on[trigger] = {}; }]),
      ['contents write', workflow => { workflow.permissions.contents = 'write'; }],
      ...['packages', 'id-token', 'pull-requests']
        .map(key => [key, workflow => { workflow.permissions[key] = key === 'packages' ? 'read' : 'write'; }]),
      ['self-hosted', workflow => { job(workflow)['runs-on'] = 'self-hosted'; }],
      ['floating action', workflow => { job(workflow).steps[0].uses = 'actions/checkout@v4'; }],
      ['unknown action', workflow => { job(workflow).steps[1].uses = 'other/action@v1'; }],
      ['credentials', workflow => { job(workflow).steps[0].with['persist-credentials'] = true; }],
      ['cache', workflow => { job(workflow).steps[1].with.cache = 'npm'; }],
      ['secrets', workflow => { job(workflow).steps[3].run += '${{ secrets.TOKEN }}'; }],
      ['vars', workflow => { job(workflow).steps[3].run += '${{ vars.TOKEN }}'; }],
      ['PR title', workflow => { job(workflow).steps[3].run += '${{ github.event.pull_request.title }}'; }],
      ['head ref', workflow => { job(workflow).steps[3].run += '${{ github.head_ref }}'; }],
      ['base ref', workflow => { job(workflow).steps[3].run += '${{ github.base_ref }}'; }],
      ['concurrency', workflow => { delete workflow.concurrency['cancel-in-progress']; }],
      ['timeout', workflow => { job(workflow)['timeout-minutes'] = 21; }],
      ['extra job', workflow => { workflow.jobs.extra = {}; }],
      ['extra step', workflow => { job(workflow).steps.push({ run: 'true' }); }],
      ['artifact', workflow => { job(workflow).steps.push({ uses: 'actions/upload-artifact@v4' }); }],
      ['command drift', workflow => { job(workflow).steps[3].run += 'npm test\n'; }]
    ])('rejects %s', (_name, mutate) => {
      const workflow = YAML.parse(fs.readFileSync(publicPath, 'utf8'));
      mutate(workflow);
      const result = checkParity({ workflowPath: '/virtual/public-pr.yml', readFileImpl: () => YAML.stringify(workflow) });
      expect(result.ok).toBe(false);
      expect(result.errors.length).toBeGreaterThan(0);
    });

    it.each(['ci.yml', 'public-pr.yml', 'pr-intake.yml', 'issue-triage.yml', 'pr-review.yml'])('requires %s when scanning workflows', missing => {
      const entries = jest.spyOn(fs, 'readdirSync').mockReturnValue(
        ['ci.yml', 'public-pr.yml', 'pr-intake.yml', 'issue-triage.yml', 'pr-review.yml'].filter(name => name !== missing));
      try {
        const result = checkParity();
        expect(result.errors).toContain(`Missing required hosted workflow '${missing}'`);
      } finally {
        entries.mockRestore();
      }
    });

    it('rejects floating checkout in the receipt verifier', () => {
      const text = fs.readFileSync(CI_WORKFLOW_PATH, 'utf8').replace(
        PINNED_CHECKOUT_ACTION, 'actions/checkout@v4');
      expect(checkParity({ workflowPath: '/virtual/ci.yml', readFileImpl: () => text }).ok).toBe(false);
    });
  });

  describe('governed community workflows (pr-intake.yml, issue-triage.yml & pr-review.yml)', () => {
    const YAML = require('yaml');
    const prIntakePath = path.join(path.dirname(CI_WORKFLOW_PATH), 'pr-intake.yml');
    const issueTriagePath = path.join(path.dirname(CI_WORKFLOW_PATH), 'issue-triage.yml');
    const prReviewPath = path.join(path.dirname(CI_WORKFLOW_PATH), 'pr-review.yml');

    it('passes the active on-disk pr-intake.yml, issue-triage.yml, and pr-review.yml workflows', () => {
      expect(checkParity({ workflowPath: prIntakePath }).ok).toBe(true);
      expect(checkParity({ workflowPath: issueTriagePath }).ok).toBe(true);
      expect(checkParity({ workflowPath: prReviewPath }).ok).toBe(true);
      expect(checkParity().ok).toBe(true);
    });

    it.each([
      ['floating reusable ref', wf => { wf.jobs.intake.uses = 'mv2sa/.github/.github/workflows/pr-intake.yml@main'; }],
      ['contents write', wf => { wf.permissions.contents = 'write'; }],
      ['checks write', wf => { wf.permissions.checks = 'write'; }],
      ['extra trigger', wf => { wf.on.push = {}; }],
      ['extra trigger type', wf => { wf.on.pull_request_target.types.push('assigned'); }],
      ['cancel-in-progress true', wf => { wf.concurrency['cancel-in-progress'] = true; }],
      ['secrets inherit', wf => { wf.jobs.intake.secrets = 'inherit'; }],
      ['secrets context', wf => { wf.jobs.intake.secrets = { TOKEN: '${{ secrets.TOKEN }}' }; }],
      ['vars context', wf => { wf.jobs.intake.with['allowed-media-prefixes'] = '${{ vars.PREFIXES }}'; }],
      ['extra job', wf => { wf.jobs.extra = { 'runs-on': 'ubuntu-latest', steps: [{ run: 'true' }] }; }],
      ['inline run step', wf => { wf.jobs.intake.steps = [{ run: 'echo bad' }]; }],
      ['media prefix drift', wf => { wf.jobs.intake.with['allowed-media-prefixes'] = ''; }],
      ['extra-size-excludes drift', wf => { wf.jobs.intake.with['extra-size-excludes'] = ''; }]
    ])('rejects %s in pr-intake.yml', (_name, mutate) => {
      const workflow = YAML.parse(fs.readFileSync(prIntakePath, 'utf8'));
      mutate(workflow);
      const result = checkParity({ workflowPath: '/virtual/pr-intake.yml', readFileImpl: () => YAML.stringify(workflow) });
      expect(result.ok).toBe(false);
      expect(result.errors.length).toBeGreaterThan(0);
    });

    it.each([
      ['floating reusable ref', wf => { wf.jobs.triage.uses = 'mv2sa/.github/.github/workflows/issue-triage.yml@main'; }],
      ['secrets inherit', wf => { wf.jobs.triage.secrets = 'inherit'; }],
      ['unapproved secret', wf => { wf.jobs.triage.secrets.DEPLOY_KEY = '${{ secrets.DEPLOY_KEY }}'; }],
      ['bracket secret access', wf => { wf.jobs.triage.secrets.OPENCODE_API_KEY = "${{ secrets['OPENCODE_API_KEY'] }}"; }],
      ['unapproved var', wf => { wf.jobs.triage.with.models = '${{ vars.OTHER_VAR }}'; }],
      ['weakened trigger condition', wf => { wf.jobs.triage.if = 'true'; }],
      ['contents write', wf => { wf.permissions.contents = 'write'; }],
      ['pull_request_target trigger', wf => { wf.on.pull_request_target = {}; }],
      ['inline run step', wf => { wf.jobs.triage.steps = [{ run: 'echo bad' }]; }]
    ])('rejects %s in issue-triage.yml', (_name, mutate) => {
      const workflow = YAML.parse(fs.readFileSync(issueTriagePath, 'utf8'));
      mutate(workflow);
      const result = checkParity({ workflowPath: '/virtual/issue-triage.yml', readFileImpl: () => YAML.stringify(workflow) });
      expect(result.ok).toBe(false);
      expect(result.errors.length).toBeGreaterThan(0);
    });

    it.each([
      ['floating reusable ref', wf => { wf.jobs.review.uses = 'mv2sa/.github/.github/workflows/pr-review.yml@main'; }],
      ['secrets inherit', wf => { wf.jobs.review.secrets = 'inherit'; }],
      ['unapproved secret', wf => { wf.jobs.review.secrets.DEPLOY_KEY = '${{ secrets.DEPLOY_KEY }}'; }],
      ['bracket secret access', wf => { wf.jobs.review.secrets.OPENCODE_API_KEY = "${{ secrets['OPENCODE_API_KEY'] }}"; }],
      ['unapproved var', wf => { wf.jobs.review.with.models = '${{ vars.OTHER_VAR }}'; }],
      ['unapproved delta-models var', wf => { wf.jobs.review.with['delta-models'] = '${{ vars.OTHER_VAR }}'; }],
      ['disabled convergence-cap', wf => { wf.jobs.review.with['convergence-cap'] = 0; }],
      ['weakened trigger condition', wf => { wf.jobs.review.if = 'true'; }],
      ['contents write', wf => { wf.permissions.contents = 'write'; }],
      ['issues write', wf => { wf.permissions.issues = 'write'; }],
      ['statuses write', wf => { wf.permissions.statuses = 'write'; }],
      ['pull_request_target trigger', wf => { wf.on.pull_request_target = {}; }],
      ['weakened sensitive-path-regex', wf => { wf.jobs.review.with['sensitive-path-regex'] = '^$'; }],
      ['sensitive-path-regex missing .github/skills/', wf => { wf.jobs.review.with['sensitive-path-regex'] = wf.jobs.review.with['sensitive-path-regex'].replace('\\.github/skills/|', ''); }],
      ['sensitive-path-regex missing review-convergence.md', wf => { wf.jobs.review.with['sensitive-path-regex'] = wf.jobs.review.with['sensitive-path-regex'].replace('docs/agent/review-convergence\\.md$|', ''); }],
      ['inline run step', wf => { wf.jobs.review.steps = [{ run: 'echo bad' }]; }]
    ])('rejects %s in pr-review.yml', (_name, mutate) => {
      const workflow = YAML.parse(fs.readFileSync(prReviewPath, 'utf8'));
      mutate(workflow);
      const result = checkParity({ workflowPath: '/virtual/pr-review.yml', readFileImpl: () => YAML.stringify(workflow) });
      expect(result.ok).toBe(false);
      expect(result.errors.length).toBeGreaterThan(0);
    });

    it('matches .github/skills/, instructions, and review-convergence.md in GAIA_SENSITIVE_PATH_REGEX', () => {
      const pattern = new RegExp(GAIA_SENSITIVE_PATH_REGEX);
      expect(pattern.test('.github/skills/code-review/SKILL.md')).toBe(true);
      expect(pattern.test('.github/instructions/tools-and-cli.instructions.md')).toBe(true);
      expect(pattern.test('.github/instructions/repo-scripts.instructions.md')).toBe(true);
      expect(pattern.test('docs/agent/review-convergence.md')).toBe(true);
      expect(pattern.test('lib/services/sensors.js')).toBe(false);
    });
  });

  describe('main', () => {
    it('logs success message and exits 0 when safety guard passes', () => {
      const logger = { log: jest.fn(), error: jest.fn() };
      const exit = jest.fn();
      main({ logger, exit, workflowPath: CI_WORKFLOW_PATH });
      expect(logger.log).toHaveBeenCalledWith(expect.stringContaining('safety guard passed'));
      expect(exit).toHaveBeenCalledWith(0);
      expect(logger.error).not.toHaveBeenCalled();
    });

    it('logs actionable errors and exits 1 when safety guard fails', () => {
      const logger = { log: jest.fn(), error: jest.fn() };
      const exit = jest.fn();
      main({
        logger,
        exit,
        workflowPath: '/virtual/bad.yml',
        readFileImpl: () => 'on:\n  push:\n    branches: [master]\npermissions: write-all\njobs:\n  t:\n    steps:\n      - run: npm test'
      });
      expect(exit).toHaveBeenCalledWith(1);
      expect(logger.error).toHaveBeenCalledWith(expect.stringContaining('safety guard FAILED'));
      expect(logger.log).not.toHaveBeenCalled();
    });
  });
});
