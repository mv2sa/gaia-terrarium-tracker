'use strict';

const fs = require('fs');
const path = require('path');
const { makeFixture, caught } = require('./helpers/release-reservation-v2-fixture');
const { validateReleaseReservationV2 } = require('../scripts/delivery/release-reservation-v2-core');
const { createReleaseReservationV2Store } = require('../scripts/delivery/release-reservation-v2-store');
const { checkReleaseAvailability } = require('../scripts/delivery/admin-acceptance-private');
const { loadProjects, run: runProjectDocsChecker } = require('../scripts/check-project-docs');
const { noCollisionAvailabilityExec } = require('./helpers/release-reservation-v2-admission');

describe('inactive release-reservation-v2 fresh validation', () => {
  let fixture;
  afterEach(() => { if (fixture) fs.rmSync(fixture.root, { recursive: true, force: true }); });

  test('native snapshot refuses a real fixed project-docs checker failure and publishes neither v2 nor v1 evidence', async () => {
    const corruptProjectTracker = ({ cwd }) => {
      const directory = path.join(cwd, 'docs/projects');
      const tracker = fs.readdirSync(directory).find(name => /^project-[a-z0-9-]+\.md$/.test(name));
      if (!tracker) throw new Error('Pinned full-tree fixture lacks a project tracker.');
      fs.writeFileSync(path.join(directory, tracker), 'invalid project metadata\n', { mode: 0o644 });
    };
    fixture = makeFixture({ fullTree: true, nativeRuntime: true, baseMutation: corruptProjectTracker });
    fixture.commitReservation();
    const projectDir = path.join(fixture.cwd, 'docs/projects');
    expect(() => runProjectDocsChecker({
      loadProjectsImpl: () => loadProjects({ projectDir, readFileSync: fs.readFileSync }),
      readFileSync: file => path.basename(file) === 'README.md'
        ? fs.readFileSync(path.join(projectDir, 'README.md'), 'utf8')
        : fs.readFileSync(file, 'utf8'),
      logger: { log() {}, error() {} }
    })).toThrow('missing project metadata frontmatter');
    const error = await caught(validateReleaseReservationV2(fixture.baseOptions({
      captureCandidateImpl: fixture.captureCandidateImpl,
      snapshotImpl: undefined,
      runSnapshotProcessImpl: undefined,
      checkAvailabilityImpl: checkReleaseAvailability,
      availabilityExecImpl: noCollisionAvailabilityExec,
      scratchParent: path.resolve(__dirname, '../..')
    })));
    expect(error.category).toBe('profile-failed');
    expect(createReleaseReservationV2Store({ commonDir: fixture.commonDir, fsImpl: fs }).listEvidence()).toEqual([]);
    expect(fixture.store.listEvidence()).toEqual([]);
    expect(fs.existsSync(path.join(fixture.gitDir, 'ex02-full-gate', 'current.json'))).toBe(false);
    expect(fs.existsSync(path.join(fixture.gitDir, 'ex02-full-gate', 'lock'))).toBe(false);
  }, 300000);
});
