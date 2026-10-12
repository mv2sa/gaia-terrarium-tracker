'use strict';

const fs = require('fs');
const path = require('path');
const { spawnSync } = require('child_process');
const { getCanonicalSpecDataSha256 } = require('../lib/sensor-authority-dla/source-spec');

const GOLDEN_SPEC_DATA_SHA256 = 'b3dbbb1ce265d21dc80d06bf40860cfeda5fe57fdbca782b428ea172a50927f4';
const SPEC_FILE_PATH = path.resolve(__dirname, '../lib/sensor-authority-dla/spec.json');

function resolvePythonBinary() {
  if (process.env.VENV_PYTHON && fs.existsSync(process.env.VENV_PYTHON)) {
    return process.env.VENV_PYTHON;
  }
  try {
    const gitDir = spawnSync('git', ['rev-parse', '--git-dir'], { encoding: 'utf8' }).stdout.trim();
    if (gitDir) {
      const venvPy = path.join(gitDir, 'ex02-toolset/venv/bin/python');
      if (fs.existsSync(venvPy)) {
        return venvPy;
      }
    }
  } catch (_err) {
    // Fall back to python3
  }
  return 'python3';
}

function scanForNumbersAndAscii(value, pathStr = '$') {
  if (typeof value === 'string') {
    for (let i = 0; i < value.length; i += 1) {
      if (value.charCodeAt(i) > 127) {
        throw new Error(`Non-ASCII character found at ${pathStr}[${i}]: code ${value.charCodeAt(i)}`);
      }
    }
  } else if (typeof value === 'number') {
    if (!Number.isInteger(value)) {
      throw new Error(`Floating-point number found at ${pathStr}: ${value}`);
    }
  } else if (Array.isArray(value)) {
    for (let i = 0; i < value.length; i += 1) {
      scanForNumbersAndAscii(value[i], `${pathStr}[${i}]`);
    }
  } else if (value !== null && typeof value === 'object') {
    for (const [k, v] of Object.entries(value)) {
      for (let i = 0; i < k.length; i += 1) {
        if (k.charCodeAt(i) > 127) {
          throw new Error(`Non-ASCII key found at ${pathStr}.${k}`);
        }
      }
      scanForNumbersAndAscii(v, `${pathStr}.${k}`);
    }
  }
}

describe('sensor-authority-dla-spec-digest', () => {
  test('spec.json contains strictly ASCII-only bytes', () => {
    const rawBuffer = fs.readFileSync(SPEC_FILE_PATH);
    for (let i = 0; i < rawBuffer.length; i += 1) {
      expect(rawBuffer[i]).toBeLessThanOrEqual(127);
    }
  });

  test('spec.json contains only integer numbers (no floating-point values)', () => {
    const rawContent = fs.readFileSync(SPEC_FILE_PATH, 'utf8');
    const parsed = JSON.parse(rawContent);
    expect(() => scanForNumbersAndAscii(parsed)).not.toThrow();
  });

  test('Node encoder matches golden SPEC_DATA_SHA256 constant', () => {
    const actualSha = getCanonicalSpecDataSha256();
    expect(actualSha).toBe(GOLDEN_SPEC_DATA_SHA256);
  });

  test('reproduces golden SPEC_DATA_SHA256 independently with Python stdlib json.dumps(sort_keys=True, separators=(",", ":")) using prepared venv -I -B', () => {
    const pythonBin = resolvePythonBinary();
    const pythonScript = `
import json, hashlib, sys

with open(sys.argv[1], 'rb') as f:
    raw = f.read()

# Assert ASCII-only
for idx, byte in enumerate(raw):
    if byte > 127:
        raise ValueError(f"Non-ASCII byte at index {idx}: {byte}")

data = json.loads(raw.decode('ascii'))

# Assert all numbers are integers
def check_types(val, path=''):
    if isinstance(val, dict):
        for k, v in val.items():
            check_types(v, f"{path}.{k}")
    elif isinstance(val, list):
        for i, item in enumerate(val):
            check_types(item, f"{path}[{i}]")
    elif isinstance(val, float):
        raise ValueError(f"Floating-point number found at {path}: {val}")
    elif not isinstance(val, (int, str, bool, type(None))):
        raise TypeError(f"Unexpected type at {path}: {type(val)}")

check_types(data)

canon = json.dumps(data, sort_keys=True, separators=(',', ':'))
digest = hashlib.sha256(canon.encode('utf-8')).hexdigest()
print(digest)
`;

    const result = spawnSync(pythonBin, ['-I', '-B', '-c', pythonScript, SPEC_FILE_PATH], {
      encoding: 'utf8'
    });

    expect(result.error).toBeUndefined();
    expect(result.status).toBe(0);
    const pythonDigest = result.stdout.trim();
    expect(pythonDigest).toBe(GOLDEN_SPEC_DATA_SHA256);
    expect(pythonDigest).toBe(getCanonicalSpecDataSha256());
  });

  test('scanForNumbersAndAscii catches floating-point numbers or non-ASCII characters', () => {
    expect(() => scanForNumbersAndAscii({ valid: 42, invalid: 3.14 })).toThrow(/Floating-point number found/);
    expect(() => scanForNumbersAndAscii({ valid: 'ascii', invalid: 'accenté' })).toThrow(/Non-ASCII character found/);
    expect(() => scanForNumbersAndAscii({ 'kèy': 123 })).toThrow(/Non-ASCII key found/);
  });
});
