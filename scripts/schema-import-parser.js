'use strict';

const fs = require('fs');
const path = require('path');
const { spawnSync } = require('child_process');
const acorn = require('acorn');

const JS_BUILTINS = new Set([
  'assert', 'async_hooks', 'buffer', 'child_process', 'cluster', 'console',
  'constants', 'crypto', 'dgram', 'diagnostics_channel', 'dns', 'domain',
  'events', 'fs', 'http', 'http2', 'https', 'inspector', 'module', 'net',
  'os', 'path', 'perf_hooks', 'process', 'punycode', 'querystring', 'readline',
  'repl', 'stream', 'string_decoder', 'test', 'timers', 'tls', 'trace_events',
  'tty', 'url', 'util', 'v8', 'vm', 'wasi', 'worker_threads', 'zlib'
]);

const PY_STDLIB = new Set([
  'abc', 'argparse', 'array', 'ast', 'asyncio', 'base64', 'binascii', 'bisect',
  'builtins', 'bz2', 'calendar', 'cmath', 'cmd', 'code', 'codecs', 'collections',
  'colorsys', 'compileall', 'concurrent', 'configparser', 'contextlib', 'contextvars',
  'copy', 'copyreg', 'cProfile', 'csv', 'ctypes', 'curses', 'dataclasses',
  'datetime', 'dbm', 'decimal', 'difflib', 'dis', 'doctest', 'email', 'encodings',
  'enum', 'errno', 'faulthandler', 'fcntl', 'filecmp', 'fileinput', 'fnmatch',
  'fractions', 'ftplib', 'functools', 'gc', 'getopt', 'getpass', 'gettext', 'glob',
  'graphlib', 'grp', 'gzip', 'hashlib', 'heapq', 'hmac', 'html', 'http', 'idlelib',
  'imaplib', 'imghdr', 'importlib', 'inspect', 'io', 'ipaddress', 'itertools',
  'json', 'keyword', 'linecache', 'locale', 'logging', 'lzma', 'mailbox', 'mailcap',
  'marshal', 'math', 'mimetypes', 'mmap', 'modulefinder', 'multiprocessing', 'netrc',
  'nntplib', 'numbers', 'operator', 'optparse', 'os', 'ossaudiodev', 'pathlib',
  'pdb', 'pickle', 'pickletools', 'pipes', 'pkgutil', 'platform', 'plistlib',
  'poplib', 'posix', 'pprint', 'profile', 'pstats', 'pty', 'pwd', 'py_compile',
  'pyclbr', 'pydoc', 'queue', 'quopri', 'random', 're', 'readline', 'reprlib',
  'resource', 'rlcompleter', 'runpy', 'sched', 'secrets', 'select', 'selectors',
  'shelve', 'shlex', 'shutil', 'signal', 'site', 'smtpd', 'smtplib', 'sndhdr',
  'socket', 'socketserver', 'spwd', 'sqlite3', 'ssl', 'stat', 'statistics',
  'string', 'stringprep', 'struct', 'subprocess', 'sunau', 'symtable', 'sys',
  'sysconfig', 'syslog', 'tabnanny', 'tarfile', 'telnetlib', 'tempfile', 'termios',
  'test', 'textwrap', 'threading', 'time', 'timeit', 'tkinter', 'token', 'tokenize',
  'tomllib', 'trace', 'traceback', 'tracemalloc', 'tty', 'turtle', 'turtledemo',
  'types', 'typing', 'unicodedata', 'unittest', 'urllib', 'uu', 'uuid', 'venv',
  'warnings', 'wave', 'weakref', 'webbrowser', 'wsgiref', 'xdrlib', 'xml',
  'xmlrpc', 'zipapp', 'zipfile', 'zipimport', 'zlib', 'zoneinfo', '__future__'
]);

const PY_EXTERNAL = new Set([
  'cv2', 'numpy', 'np', 'PIL', 'pytest', 'pytest_cov', 'onnxruntime', 'torch',
  'scipy', 'sklearn', 'matplotlib'
]);

const STATIC_CLOSURE_ROOTS = Object.freeze({
  currentAuthority: [
    'lib/sensor-authority-current-schema.js',
    'lib/sensor-authority-schema-v10.js',
    'lib/sensor-authority-store-v10.js',
    'lib/services/sensor-authority.js'
  ],
  assignmentCurrentService: [
    'lib/sensor-assignment-domain.js',
    'lib/sensor-logical-series-domain.js',
    'lib/services/sensor-assignment-browser.js',
    'lib/services/sensor-assignment-machine.js',
    'lib/services/sensors.js'
  ],
  visionWorker: [
    'vision/timelapse_stabilization.py',
    'vision/timelapse_stabilization_worker.py',
    'vision/stabilization_admission.py'
  ],
  currentSelectors: [
    'lib/sensor-authority-config.js',
    'lib/server-wiring/sensor-recovery-config.js',
    'lib/sensor-logical-authority-export-snapshot.js'
  ]
});

function normalizePath(filePath) {
  return String(filePath || '').replace(/\\/g, '/').replace(/^\.\//, '');
}

function loadPackageDependencies(root) {
  const pkgPath = path.join(root, 'package.json');
  if (!fs.existsSync(pkgPath)) return new Set();
  try {
    const pkg = JSON.parse(fs.readFileSync(pkgPath, 'utf8'));
    return new Set([
      ...Object.keys(pkg.dependencies || {}),
      ...Object.keys(pkg.devDependencies || {}),
      ...Object.keys(pkg.optionalDependencies || {})
    ]);
  } catch (_) {
    return new Set();
  }
}

function parseJsImports(source, filePath) {
  const imports = [];
  let ast;
  try {
    ast = acorn.parse(source, { ecmaVersion: 'latest', sourceType: 'script' });
  } catch (err1) {
    try {
      ast = acorn.parse(source, { ecmaVersion: 'latest', sourceType: 'module' });
    } catch (err2) {
      return { error: 'JS_SYNTAX_ERROR', message: (err1 || err2).message, imports: [] };
    }
  }

  let dynamicError = null;
  function walk(node) {
    if (!node || typeof node !== 'object' || dynamicError) return;

    if (node.type === 'CallExpression') {
      if (node.callee && node.callee.type === 'Identifier' && node.callee.name === 'require') {
        const arg = node.arguments[0];
        if (!arg || arg.type !== 'Literal' || typeof arg.value !== 'string') {
          dynamicError = {
            error: 'DYNAMIC_REQUIRE_REJECTED',
            message: `Dynamic require() expression rejected in guarded closure file "${filePath}".`
          };
          return;
        }
        imports.push(arg.value);
      }
    } else if (node.type === 'ImportExpression') {
      const sourceArg = node.source;
      if (!sourceArg || sourceArg.type !== 'Literal' || typeof sourceArg.value !== 'string') {
        dynamicError = {
          error: 'DYNAMIC_IMPORT_REJECTED',
          message: `Dynamic import() expression rejected in guarded closure file "${filePath}".`
        };
        return;
      }
      imports.push(sourceArg.value);
    } else if (node.type === 'ImportDeclaration' || node.type === 'ExportNamedDeclaration' || node.type === 'ExportAllDeclaration') {
      if (node.source && node.source.type === 'Literal' && typeof node.source.value === 'string') {
        imports.push(node.source.value);
      }
    }

    for (const key of Object.keys(node)) {
      if (key === 'loc' || key === 'range') continue;
      const child = node[key];
      if (Array.isArray(child)) {
        for (const item of child) walk(item);
      } else if (child && typeof child === 'object') {
        walk(child);
      }
    }
  }

  walk(ast);
  if (dynamicError) return { ...dynamicError, imports: [] };
  return { error: null, imports };
}

const PY_AST_PARSER_SCRIPT = `
import sys, json, ast

source = sys.stdin.read()
try:
    tree = ast.parse(source)
except Exception as e:
    sys.stdout.write(json.dumps({'error': 'PY_SYNTAX_ERROR', 'message': str(e), 'imports': []}))
    sys.exit(0)

imports = []
for node in ast.walk(tree):
    if isinstance(node, ast.Import):
        for n in node.names:
            imports.append({'type': 'import', 'module': n.name})
    elif isinstance(node, ast.ImportFrom):
        names = [n.name for n in node.names]
        imports.append({'type': 'from', 'module': node.module, 'level': node.level, 'names': names})

sys.stdout.write(json.dumps({'error': None, 'imports': imports}))
`;

function parsePyImports(source) {
  const result = spawnSync('python3', ['-c', PY_AST_PARSER_SCRIPT], {
    input: source,
    encoding: 'utf8',
    maxBuffer: 16 * 1024 * 1024
  });

  if (result.status !== 0 || !result.stdout) {
    return {
      error: 'PY_PARSER_FAILED',
      message: result.stderr || 'Python AST parser failed to execute',
      imports: []
    };
  }

  try {
    return JSON.parse(result.stdout);
  } catch (err) {
    return { error: 'PY_PARSER_FAILED', message: err.message, imports: [] };
  }
}

function resolveJsImport(specifier, fromFile, root, externalDeps) {
  if (specifier.startsWith('node:')) return [{ type: 'builtin' }];
  if (JS_BUILTINS.has(specifier)) return [{ type: 'builtin' }];
  const pkgName = specifier.startsWith('@') ? specifier.split('/').slice(0, 2).join('/') : specifier.split('/')[0];
  if (externalDeps.has(pkgName)) return [{ type: 'external' }];

  if (specifier.startsWith('.')) {
    const targetDir = path.dirname(fromFile);
    const targetBase = path.resolve(targetDir, specifier);
    const candidates = [
      targetBase,
      targetBase + '.js',
      targetBase + '.json',
      targetBase + '.mjs',
      path.join(targetBase, 'index.js'),
      path.join(targetBase, 'index.json')
    ];
    for (const c of candidates) {
      if (fs.existsSync(c) && fs.statSync(c).isFile()) {
        const rel = normalizePath(path.relative(root, c));
        if (rel.startsWith('..') || path.isAbsolute(rel)) {
          return [{ type: 'escapes_root', specifier, fromFile }];
        }
        return [{ type: 'internal', path: rel }];
      }
    }
    return [{ type: 'unresolved', specifier, fromFile }];
  }
  return [{ type: 'unresolved', specifier, fromFile }];
}

function resolvePyImportEdge(edge, fromFile, root) {
  const results = [];
  if (edge.type === 'import') {
    const mod = edge.module;
    const top = mod.split('.')[0];
    if (PY_STDLIB.has(mod) || PY_STDLIB.has(top) || mod.startsWith('urllib.') || mod.startsWith('collections.')) {
      return [{ type: 'stdlib' }];
    }
    if (PY_EXTERNAL.has(top)) return [{ type: 'external' }];

    if (mod.startsWith('vision.') || mod === 'vision') {
      const parts = mod.split('.');
      const targetBase = path.join(root, ...parts);
      for (const c of [targetBase + '.py', path.join(targetBase, '__init__.py')]) {
        if (fs.existsSync(c)) {
          results.push({ type: 'internal', path: normalizePath(path.relative(root, c)) });
          return results;
        }
      }
      return [{ type: 'unresolved', specifier: mod, fromFile }];
    }
    return [{ type: 'unresolved', specifier: mod, fromFile }];
  }

  if (edge.type === 'from') {
    const mod = edge.module;
    const level = edge.level || 0;
    let baseDir = path.dirname(fromFile);

    if (level > 0) {
      for (let i = 1; i < level; i++) baseDir = path.dirname(baseDir);
      if (mod) {
        const modFile = path.join(baseDir, ...mod.split('.')) + '.py';
        if (fs.existsSync(modFile)) {
          results.push({ type: 'internal', path: normalizePath(path.relative(root, modFile)) });
        }
        baseDir = path.join(baseDir, ...mod.split('.'));
      }
    } else if (mod) {
      const top = mod.split('.')[0];
      if (PY_STDLIB.has(mod) || PY_STDLIB.has(top) || mod.startsWith('urllib.') || mod.startsWith('collections.')) {
        return [{ type: 'stdlib' }];
      }
      if (PY_EXTERNAL.has(top)) return [{ type: 'external' }];
      if (mod.startsWith('vision.') || mod === 'vision') {
        const modFile = path.join(root, ...mod.split('.')) + '.py';
        if (fs.existsSync(modFile)) {
          results.push({ type: 'internal', path: normalizePath(path.relative(root, modFile)) });
        }
        baseDir = path.join(root, ...mod.split('.'));
      } else {
        return [{ type: 'unresolved', specifier: mod, fromFile }];
      }
    }

    const packageInit = path.join(baseDir, '__init__.py');
    if (fs.existsSync(packageInit)) {
      results.push({ type: 'internal', path: normalizePath(path.relative(root, packageInit)) });
    }

    for (const name of (edge.names || [])) {
      const childPy = path.join(baseDir, name + '.py');
      const childDirInit = path.join(baseDir, name, '__init__.py');
      if (fs.existsSync(childPy)) {
        results.push({ type: 'internal', path: normalizePath(path.relative(root, childPy)) });
      } else if (fs.existsSync(childDirInit)) {
        results.push({ type: 'internal', path: normalizePath(path.relative(root, childDirInit)) });
      }
    }

    if (results.length > 0) return results;
    return [{ type: 'unresolved', specifier: `${mod || ''} (${(edge.names || []).join(', ')})`, fromFile }];
  }

  return [{ type: 'unresolved', specifier: 'unknown-edge', fromFile }];
}

function checkForbiddenTarget(targetRel, fromFile, violations) {
  if (/(?:^|\/)sensor-authority-(?:schema|store)-v([0-9]+)\.(?:js|mjs)$/.test(targetRel)) {
    const match = /(?:^|\/)sensor-authority-(?:schema|store)-v([0-9]+)\.(?:js|mjs)$/.exec(targetRel);
    const ver = parseInt(match[1], 10);
    if (ver < 10) {
      violations.push({
        rule: 'runtime-imports-old-store',
        file: fromFile,
        target: targetRel,
        message: `Current runtime file "${fromFile}" imports retired predecessor schema/store "${targetRel}".`
      });
      return true;
    }
  } else if (targetRel === 'lib/sensor-authority-schema.js') {
    violations.push({
      rule: 'runtime-imports-old-store',
      file: fromFile,
      target: targetRel,
      message: `Current runtime file "${fromFile}" imports retired predecessor V7 schema "${targetRel}".`
    });
    return true;
  }

  if (targetRel.startsWith('scripts/') || targetRel.startsWith('tools/') ||
      targetRel.startsWith('lib/sensor-recovery-runtime/') ||
      targetRel.includes('migrate-sensor-authority') ||
      targetRel.includes('offline-migration') ||
      targetRel.includes('offline-domain')) {
    violations.push({
      rule: 'runtime-imports-offline-tooling',
      file: fromFile,
      target: targetRel,
      message: `Current runtime file "${fromFile}" imports offline recovery/migration tooling "${targetRel}".`
    });
    return true;
  }

  if (((targetRel.startsWith('tests/') || targetRel.startsWith('vision/tests/')) &&
       !targetRel.startsWith('tests/fixtures/chronos-schema-policy/')) ||
      /\.(?:test|spec|vitest)\.(?:js|mjs)$/.test(targetRel) ||
      /\/test_[^/]+\.py$/.test(targetRel) ||
      targetRel.includes('references/')) {
    violations.push({
      rule: 'runtime-imports-test-reference',
      file: fromFile,
      target: targetRel,
      message: `Current runtime file "${fromFile}" imports test reference "${targetRel}".`
    });
    return true;
  }

  return false;
}

function checkStaticImportClosure(root, violations, customRoots = null) {
  const externalDeps = loadPackageDependencies(root);
  const allRoots = customRoots || Object.values(STATIC_CLOSURE_ROOTS).flat();
  const queue = [...allRoots];
  const visited = new Set();

  while (queue.length > 0) {
    const currentRel = queue.shift();
    if (visited.has(currentRel)) continue;
    visited.add(currentRel);

    const fullPath = path.join(root, currentRel);
    if (!fs.existsSync(fullPath)) continue;

    const isPy = currentRel.endsWith('.py');
    let source;
    try {
      source = fs.readFileSync(fullPath, 'utf8');
    } catch (_) {
      violations.push({
        rule: 'unreadable-closure-file',
        file: currentRel,
        message: `Failed to read closure file: ${currentRel}`
      });
      continue;
    }

    const parsed = isPy ? parsePyImports(source) : parseJsImports(source, currentRel);

    if (parsed.error) {
      violations.push({
        rule: parsed.error === 'JS_SYNTAX_ERROR' ? 'js-syntax-error' :
              parsed.error === 'PY_SYNTAX_ERROR' ? 'py-syntax-error' :
              parsed.error === 'DYNAMIC_REQUIRE_REJECTED' ? 'dynamic-require-rejected' :
              parsed.error === 'DYNAMIC_IMPORT_REJECTED' ? 'dynamic-import-rejected' : 'closure-parse-error',
        file: currentRel,
        message: parsed.message
      });
      continue;
    }

    const importEdges = parsed.imports;

    for (const edge of importEdges) {
      const resolvedList = isPy
        ? resolvePyImportEdge(edge, fullPath, root)
        : resolveJsImport(edge, fullPath, root, externalDeps);

      for (const res of resolvedList) {
        if (res.type === 'unresolved') {
          violations.push({
            rule: 'unresolved-import',
            file: currentRel,
            specifier: res.specifier,
            message: `Unresolved static import "${res.specifier}" in guarded closure file "${currentRel}".`
          });
        } else if (res.type === 'escapes_root') {
          violations.push({
            rule: 'unsafe-import-escape',
            file: currentRel,
            specifier: res.specifier,
            message: `Import "${res.specifier}" in "${currentRel}" escapes repository root.`
          });
        } else if (res.type === 'internal') {
          const forbidden = checkForbiddenTarget(res.path, currentRel, violations);
          if (!forbidden && !visited.has(res.path)) {
            queue.push(res.path);
          }
        }
      }
    }
  }
}

module.exports = {
  JS_BUILTINS,
  PY_STDLIB,
  PY_EXTERNAL,
  STATIC_CLOSURE_ROOTS,
  normalizePath,
  loadPackageDependencies,
  parseJsImports,
  parsePyImports,
  resolveJsImport,
  resolvePyImportEdge,
  checkForbiddenTarget,
  checkStaticImportClosure
};
