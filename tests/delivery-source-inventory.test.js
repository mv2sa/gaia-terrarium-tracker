'use strict';

const fs = require('fs');
const path = require('path');
const { EXECUTION_SOURCE_INVENTORY, REPOSITORY_OPERATIONAL_TARGETS,
  APPROVED_PLATFORM_EXECUTABLES, assertExecutionSourceInventory } = require('../lib/source-ownership');

const root = path.resolve(__dirname, '..');
describe('exact delivery execution source inventory', () => {
  // AST correspondence and adverse extra-call cases use the single scanner in
  // source-ownership.test.js; this suite checks the closed delivery catalog schema.
  test('delivery entries retain explicit targets, executables and repository sources', () => {
    const inventory = EXECUTION_SOURCE_INVENTORY.filter(item => item.id.startsWith('delivery-'));
    for (const item of inventory) {
      expect(Object.isFrozen(item)).toBe(true);
      expect(item.approvedExecutables.every(name => APPROVED_PLATFORM_EXECUTABLES.has(name))).toBe(true);
      expect(fs.existsSync(path.join(root, item.source))).toBe(true);
      expect(item.target.length).toBeGreaterThan(30);
      expect(REPOSITORY_OPERATIONAL_TARGETS).toContain(item.callsite);
    }
  });
  test('catalog registers only the closed delivery transport identities and repository modules', () => {
    const inventory = EXECUTION_SOURCE_INVENTORY.filter(item => item.id.startsWith('delivery-'));
    expect(inventory).toHaveLength(14);
    expect([...new Set(inventory.flatMap(item => item.approvedExecutables))].sort())
      .toEqual(['curl', 'docker', 'gh', 'git', 'node', 'python3', 'sh', 'tar']);
    expect(inventory.filter(item => item.classification === 'repository-module').map(item => item.source))
      .toEqual(['scripts/local-ci/toolset-prepare.js', 'scripts/delivery/cli-worker.js',
        'scripts/delivery/deploy-mount-metadata.py', 'scripts/local-ci/commit-checks.js']);
    expect(assertExecutionSourceInventory({ repositoryRoot: root, path, inventory })).toBe(true);
    expect(() => assertExecutionSourceInventory({ repositoryRoot: root, path, inventory,
      dataRoots: [path.join(root, 'scripts')], operationalTargets: [] })).toThrow('data root');
    expect(() => assertExecutionSourceInventory({ repositoryRoot: root, path,
      inventory: [{ id: 'unregistered', executable: 'wget', source: 'scripts/delivery.js' }],
      operationalTargets: [] })).toThrow('Unapproved');
  });
});
