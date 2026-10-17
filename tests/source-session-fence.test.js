'use strict';

const fs = require('fs');
const os = require('os');
const path = require('path');
const { EventEmitter } = require('events');
const { createSourceWorkspace, createTemporarySourceSession, withCoherentSourceCut } = require('../lib/source-lease');

test('a tracked writer remains BUSY even if its inherited descriptor is no longer held', async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'source-session-tracked-'));
  fs.chmodSync(root, 0o700);
  const workspace = createSourceWorkspace({ workspaceDir: path.join(root, 'source') });
  const child = new EventEmitter();
  const session = createTemporarySourceSession({
    sessionDir: path.join(root, 'session'), ownedWorkspace: workspace, roots: workspace.roots,
    namedWriters: { server: { executable: 'node' } }, spawn: () => child
  });
  try {
    session.launchWriter('server', [path.resolve(__dirname, '../server.js')]);
    const capture = jest.fn();
    await expect(withCoherentSourceCut({ session }, capture)).rejects.toMatchObject({ code: 'SOURCE_LEASE_BUSY' });
    expect(capture).not.toHaveBeenCalled();
    child.emit('exit', 0);
    await withCoherentSourceCut({ session }, async ({ sourcePaths }) => expect(sourcePaths).toEqual(workspace.roots));
    session.close();
    workspace.close();
  } finally { fs.rmSync(root, { recursive: true }); }
});
