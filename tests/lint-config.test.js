'use strict';

// Guards the warn-first ESLint gate (Project Sane Tiger). The lint job is non-blocking, so a config
// that silently degrades to linting *nothing* (wrong globs, wrong parser, disabled rules) would pass
// CI unnoticed. These tests prove the flat config actually lints, wires the right globals per layer,
// and enforces the intended tiny ruleset — the same "never silently no-op" concern the repo applies
// to seam registration.

const { execFileSync } = require('child_process');
const fs = require('fs');
const path = require('path');

const repoRoot = path.join(__dirname, '..');
const eslintBin = path.join(repoRoot, 'node_modules', 'eslint', 'bin', 'eslint.js');

function lint(code, filename) {
  const args = [eslintBin, '--stdin', '--stdin-filename', filename, '-f', 'json'];
  let stdout;
  try {
    stdout = execFileSync(process.execPath, args, { input: code, cwd: repoRoot, encoding: 'utf8' });
  } catch (err) {
    // ESLint exits non-zero when it reports errors; the JSON report is still on stdout.
    stdout = err.stdout;
  }
  return JSON.parse(stdout)[0].messages;
}

const ruleIds = (messages) => messages.map((m) => m.ruleId);

describe('eslint flat config', () => {
  test('config file exists at the repo root', () => {
    expect(fs.existsSync(path.join(repoRoot, 'eslint.config.mjs'))).toBe(true);
  });

  test('lints CommonJS backend files and enforces no-var', () => {
    const messages = lint('var x = 1;\nmodule.exports = x;\n', 'lib/_fixture.js');
    expect(ruleIds(messages)).toContain('no-var');
  });

  test('accepts clean backend code without findings', () => {
    const messages = lint('const x = 1;\nmodule.exports = x;\n', 'lib/_fixture.js');
    expect(messages).toHaveLength(0);
  });

  test('wires Node globals for backend (no false no-undef on require/module)', () => {
    const messages = lint('const os = require("os");\nmodule.exports = os.platform();\n', 'lib/_fixture.js');
    expect(ruleIds(messages)).not.toContain('no-undef');
  });

  test('wires browser globals for frontend ES modules (no false no-undef on document)', () => {
    const messages = lint('export const el = document.querySelector(".x");\n', 'public/app/_fixture.js');
    expect(ruleIds(messages)).not.toContain('no-undef');
  });

  test('flags genuine undefined references', () => {
    const messages = lint('module.exports = totallyUndefinedGlobal;\n', 'lib/_fixture.js');
    expect(ruleIds(messages)).toContain('no-undef');
  });

  test('ignores test files in the source-first pass', () => {
    const messages = lint('var x = 1;\n', 'tests/_fixture.test.js');
    expect(ruleIds(messages)).not.toContain('no-var');
    expect(messages.some((m) => /File ignored/.test(m.message || ''))).toBe(true);
  });
});
