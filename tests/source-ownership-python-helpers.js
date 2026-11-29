'use strict';

const fs = require('fs');
const path = require('path');
const { spawnSync } = require('child_process');

// Read-only AST scan of candidate Python source, used only by the ownership tests.
// All requested sources are sent as JSON on stdin to ONE isolated, no-site stdlib
// interpreter (no-site standalone, bound isolation in snapshots); candidate modules
// are never imported or executed. Batching keeps the scan cheap under full CI.
const PYTHON_AST_BATCH = [
  'import ast, json, sys',
  'SUBPROCESS = {"run", "Popen", "call", "check_call", "check_output", "getoutput", "getstatusoutput"}',
  'OS_EXECUTION = {"fork", "execve"}',
  'files = json.load(sys.stdin)["files"]',
  'def scan(source):',
  '    records = []',
  '    def visit(node, scope):',
  '        if isinstance(node, (ast.FunctionDef, ast.AsyncFunctionDef, ast.ClassDef)):',
  '            scope = scope + [node.name]',
  '        if isinstance(node, ast.Call):',
  '            func = node.func',
  '            if (isinstance(func, ast.Attribute) and isinstance(func.value, ast.Name)',
  '                    and ((func.value.id == "subprocess" and func.attr in SUBPROCESS)',
  '                         or (func.value.id == "os" and func.attr in OS_EXECUTION))):',
  '                segment = ast.get_source_segment(source, node)',
  '                prefix = ".".join(scope)',
  '                records.append((prefix + ": " + segment) if prefix else segment)',
  '        for child in ast.iter_child_nodes(node):',
  '            visit(child, scope)',
  '    visit(ast.parse(source), [])',
  '    return records',
  'results = {}',
  'for key, source in files.items():',
  '    try:',
  '        results[key] = scan(source)',
  '    except SyntaxError as exc:',
  '        results[key] = {"error": str(exc)}',
  'json.dump({"results": results}, sys.stdout)'
].join('\n');

// Isolation arguments for the vetted stdlib AST program. The generated snapshot
// launcher (scripts/local-ci/toolset-prepare.js) strips leading -I/-B but rejects -S,
// so inside a bound snapshot we must omit -S; standalone keeps the stricter no-site form.
// This selects no interpreter and grants no exemption: the launcher remains bound via
// the inherited PATH/EX02_PYTHON_SNAPSHOT contract.
function pythonIsolationArgs(code, env = process.env) {
  return env && env.EX02_PYTHON_SNAPSHOT
    ? ['-I', '-B', '-c', code]
    : ['-I', '-B', '-S', '-c', code];
}

// Cache of parsed call strings keyed by absolute path, so the discovery walk, the
// inventory loop, and ad-hoc assertions reuse a single parse per real file.
const parsedCache = new Map();

function runPythonAstBatch(entries) {
  const files = {};
  for (const entry of entries) files[entry.key] = entry.source;
  const result = spawnSync('python3', pythonIsolationArgs(PYTHON_AST_BATCH), {
    input: JSON.stringify({ files }),
    encoding: 'utf8',
    timeout: 30000
  });
  if (result.error) throw result.error;
  if (result.status !== 0) {
    throw new Error(`Python AST scan failed: ${(result.stderr || '').trim()}`);
  }
  const parsed = JSON.parse(result.stdout).results;
  const calls = {};
  for (const key of Object.keys(files)) {
    const value = parsed[key];
    if (value && value.error) throw new Error(`Python AST scan failed for ${key}: ${value.error}`);
    calls[key] = value || [];
  }
  return calls;
}

function pythonExecutionCalls(filePath, source) {
  if (source !== undefined) {
    // Ad-hoc scan of candidate source that may not exist on disk; deliberately uncached.
    return runPythonAstBatch([{ key: filePath, source }])[filePath];
  }
  const absolute = path.resolve(filePath);
  if (!parsedCache.has(absolute)) {
    const scanned = runPythonAstBatch([{ key: absolute, source: fs.readFileSync(absolute, 'utf8') }]);
    parsedCache.set(absolute, scanned[absolute]);
  }
  return parsedCache.get(absolute);
}

// One isolated interpreter process parses every not-yet-cached file in a single batch.
function pythonExecutionCallsBatch(filePaths) {
  const keys = filePaths.map(filePath => path.resolve(filePath));
  const pending = keys
    .filter(key => !parsedCache.has(key))
    .map(key => ({ key, source: fs.readFileSync(key, 'utf8') }));
  if (pending.length) {
    const scanned = runPythonAstBatch(pending);
    for (const entry of pending) parsedCache.set(entry.key, scanned[entry.key]);
  }
  return keys.map(key => parsedCache.get(key));
}

module.exports = { pythonExecutionCalls, pythonExecutionCallsBatch, pythonIsolationArgs, PYTHON_AST_BATCH };
