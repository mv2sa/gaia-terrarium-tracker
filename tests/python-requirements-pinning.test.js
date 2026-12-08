'use strict';

const fs = require('fs');
const path = require('path');
const { REQUIREMENTS } = require('../scripts/local-ci/toolset-profile');

const REPO_ROOT = path.resolve(__dirname, '..');
const EXACT_PIN_RE = /^[A-Za-z0-9][A-Za-z0-9._-]*==[0-9]+(?:\.[0-9A-Za-z]+)*(?:\+[A-Za-z0-9.]+)?$/;

function findUnpinnedLines(content, label) {
  const violations = [];
  const entries = [];
  const lines = String(content).replace(/\r\n/g, '\n').split('\n');
  for (let i = 0; i < lines.length; i += 1) {
    const line = lines[i].trim();
    if (!line || line.startsWith('#')) continue;
    if (!EXACT_PIN_RE.test(line)) {
      violations.push(`${label}:${i + 1}: unpinned or unsupported requirement "${line}"`);
      continue;
    }
    entries.push(line);
  }
  return { entries, violations };
}

describe('Python requirement exact pinning contract', () => {
  test.each(REQUIREMENTS)('%s uses exact == pins for every non-comment entry', relPath => {
    const content = fs.readFileSync(path.join(REPO_ROOT, relPath), 'utf8');
    const { entries, violations } = findUnpinnedLines(content, relPath);
    expect(violations).toEqual([]);
    expect(entries.length).toBeGreaterThan(0);
  });

  test('rejects unpinned names, range specifiers, direct URLs, and includes', () => {
    const sample = [
      '# comment line',
      'fastapi==0.165.2',
      'uvicorn',
      'pytest>=9.0.0',
      'httpx~=0.29',
      'pkg @ https://example.invalid/pkg.whl',
      '-r other.txt',
      '-e .'
    ].join('\n');
    const { entries, violations } = findUnpinnedLines(sample, 'sample.txt');
    expect(entries).toEqual(['fastapi==0.165.2']);
    expect(violations).toHaveLength(6);
  });
});
