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
    expect(inventory).toHaveLength(41);
    expect([...new Set(inventory.flatMap(item => item.approvedExecutables))].sort())
      .toEqual(['curl', 'docker', 'flock', 'gh', 'git', 'node', 'python3', 'sh', 'tar']);
    expect(inventory.filter(item => item.approvedExecutables.includes('flock'))).toMatchObject([{
      id: 'delivery-source-native-directory-lock', callsite: 'scripts/delivery/source-native-directory-lock.js',
      classification: 'approved-platform-executable', approvedExecutables: ['flock']
    }]);
    expect(inventory.filter(item => item.classification === 'repository-module').map(item => item.source))
      .toEqual(['scripts/local-ci/toolset-prepare.js', 'scripts/delivery/cli-worker.js',
        'scripts/delivery/deploy-mount-metadata.py']);
    expect(inventory.map(item => item.id).sort()).toEqual([
      'delivery-setup-child',
      'delivery-operation-worker',
      'delivery-rehearsal-native',
      'delivery-deploy-native',
      'delivery-deploy-dispatch',
      'delivery-deploy-mounts-native',
      'delivery-deploy-readiness-docker',
      'delivery-release-identity',
      'delivery-source-transport',
      'delivery-source-hook-git',
      'delivery-change-impact-git',
      'delivery-source-command-child',
      'delivery-source-command-git',
      'delivery-source-command-fetch-object',
      'delivery-source-command-gh',
      'delivery-source-journal-common-dir',
      'delivery-source-supervision-common-dir',
      'delivery-source-native-directory-lock',
      'delivery-source-admission-git-scope',
      'delivery-source-history-fixture-common-dir',
      'delivery-source-history-fixture-init',
      'delivery-source-history-bundle-rename',
      'delivery-admin-anchor-git',
      'delivery-admin-store-common-dir',
      'delivery-admin-private-git-text',
      'delivery-admin-private-git-buffer',
      'delivery-admin-availability-transport',
      'delivery-hook-readiness-injected-git',
      'delivery-hook-readiness-run-git',
      'delivery-hook-readiness-default-git',
      'delivery-checkout-hooks-query',
      'delivery-checkout-repository-top-level',
      'delivery-checkout-repository-git-dir',
      'delivery-checkout-repository-common-dir',
      'delivery-checkout-config-query',
      'delivery-checkout-husky-shell',
      'delivery-checkout-set-hooks-path',
      'delivery-release-preview-git-query',
      'delivery-release-preview-git-commit-existence',
      'delivery-release-preview-target-commit-existence',
      'delivery-release-preview-ancestor-query'
    ].sort());
    expect(assertExecutionSourceInventory({ repositoryRoot: root, path, inventory })).toBe(true);
    expect(() => assertExecutionSourceInventory({ repositoryRoot: root, path, inventory,
      dataRoots: [path.join(root, 'scripts')], operationalTargets: [] })).toThrow('data root');
    expect(() => assertExecutionSourceInventory({ repositoryRoot: root, path,
      inventory: [{ id: 'unregistered', executable: 'wget', source: 'scripts/delivery.js' }],
      operationalTargets: [] })).toThrow('Unapproved');
  });
});
