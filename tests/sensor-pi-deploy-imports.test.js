const { execFileSync } = require('node:child_process');
const fs = require('node:fs');
const path = require('node:path');

const repoRoot = path.resolve(__dirname, '..');
const deployScriptPath = path.join(repoRoot, 'deploy-to-pi.sh');
const sensorsDirectory = path.join(repoRoot, 'sensors');

function deployedSensorFiles(scriptText) {
  return new Set(
    [...scriptText.matchAll(/^\s*cp\s+"\$\{REPO_DIR\}\/sensors\/([^"\s]+\.py)"/gm)]
      .map((match) => match[1]),
  );
}

function daemonImportClosure() {
  const astScript = String.raw`
import ast
import json
import pathlib
import sys

directory = pathlib.Path(sys.argv[1])
modules = {file.stem for file in directory.glob("*.py")}
graph = {}

for module in modules:
    tree = ast.parse((directory / f"{module}.py").read_text(encoding="utf-8"))
    imports = set()
    for node in ast.walk(tree):
        if isinstance(node, ast.Import):
            for alias in node.names:
                name = alias.name
                if name.startswith("sensors."):
                    name = name.removeprefix("sensors.")
                if name in modules:
                    imports.add(name)
        elif isinstance(node, ast.ImportFrom):
            name = node.module or ""
            if name.startswith("sensors."):
                name = name.removeprefix("sensors.")
            if name in modules:
                imports.add(name)
            elif name in ("", "sensors"):
                imports.update(alias.name for alias in node.names if alias.name in modules)
            elif node.level and name in modules:
                imports.add(name)
    graph[module] = imports

root = "sensor_daemon"
if root not in modules:
    raise SystemExit("sensor_daemon.py is missing from sensors/")
reachable = set()
pending = [root]
while pending:
    module = pending.pop()
    if module in reachable:
        continue
    reachable.add(module)
    pending.extend(graph[module] - reachable)
print(json.dumps(sorted(f"{module}.py" for module in reachable)))
`;

  return new Set(JSON.parse(execFileSync('python3', ['-c', astScript, sensorsDirectory], {
    cwd: repoRoot,
    encoding: 'utf8',
  })));
}

function missingClosureModules(closure, copiedFiles) {
  return [...closure].filter((module) => !copiedFiles.has(module)).sort();
}

test('Pi deploy manifest copies the complete flat sensor-daemon import closure', () => {
  const scriptText = fs.readFileSync(deployScriptPath, 'utf8');
  const closure = daemonImportClosure();
  const copiedFiles = deployedSensorFiles(scriptText);

  expect(closure.size).toBeGreaterThan(0);
  expect(closure).toContain('sensor_daemon.py');
  expect(closure).toContain('sensor_outbox_sender.py');
  expect(closure).toContain('sensor_v1_transport.py');
  expect(closure).toContain('sensor_migration_evidence.py');
  expect([...closure].filter(module => module.startsWith('sensor_migration_')))
    .toEqual(['sensor_migration_evidence.py']);
  expect([...copiedFiles].filter(module => module.startsWith('sensor_migration_')))
    .toEqual(['sensor_migration_evidence.py']);
  expect(copiedFiles).not.toContain('bw07_fault_manifest.py');
  expect(missingClosureModules(closure, copiedFiles)).toEqual([]);
});

test('manifest closure check catches an omitted shared v1 transport module', () => {
  const scriptText = fs.readFileSync(deployScriptPath, 'utf8');
  const withoutTransport = scriptText.replace(
    /^cp "\$\{REPO_DIR\}\/sensors\/sensor_v1_transport\.py"[^\n]*\n/m,
    '',
  );

  expect(withoutTransport).not.toBe(scriptText);
  expect(missingClosureModules(daemonImportClosure(), deployedSensorFiles(withoutTransport)))
    .toContain('sensor_v1_transport.py');
});
