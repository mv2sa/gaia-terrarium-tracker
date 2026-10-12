const guard = require('../scripts/check-architecture');

function msgs(v) {
  return v.map(x => x.message).join('\n');
}

describe('architecture boundary guard', () => {
  it('explicitly inventories the Overview/Timeline composition root without exempting its utilities', () => {
    const root = 'lib/route-wiring/overview-timeline-routes.js';
    const utility = 'lib/overview-timeline-scope.js';
    const adjacent = 'lib/route-wiring/unregistered-overview-helper.js';
    expect(guard.COMPOSITION_ROOT.has(root)).toBe(true);
    expect(guard.COMPOSITION_ROOT.has(utility)).toBe(false);
    expect(guard.COMPOSITION_ROOT.has(adjacent)).toBe(false);
    const sources = {
      [root]: "require('../services/overview'); require('../../routes/timeline');",
      [utility]: "require('./services/overview'); require('../routes/timeline');",
      [adjacent]: "require('../services/overview'); require('../../routes/timeline');"
    };
    // Explicit input list includes new/untracked files: git ls-files cannot hide this regression.
    expect(guard.checkArchitecture({ files: [root], readFile: file => sources[file] })).toEqual({ ok: true, violations: [] });
    const result = guard.checkArchitecture({ files: [root, utility, adjacent], readFile: file => sources[file] });
    expect(result.ok).toBe(false);
    expect(result.violations.map(({ file, target }) => ({ file, target }))).toEqual([
      { file: utility, target: 'lib/services/overview.js' }, { file: utility, target: 'routes/timeline.js' },
      { file: adjacent, target: 'lib/services/overview.js' }, { file: adjacent, target: 'routes/timeline.js' }
    ]);
  });
  describe('classification helpers', () => {
    it('classifies files by layer', () => {
      expect(guard.serviceName('lib/services/uploads.js')).toBe('uploads');
      expect(guard.routeName('routes/uploads.js')).toBe('uploads');
      expect(guard.featureName('public/app/features/trends/index.js')).toBe('trends');
      expect(guard.featureName('public/app/features/observation-identity.js')).toBe('observation-identity');
      expect(guard.isLibNonService('lib/pi-fetch.js')).toBe(true);
      expect(guard.isLibNonService('lib/services/uploads.js')).toBe(false);
      expect(guard.isLibNonService('lib/create-app.js')).toBe(false); // composition root
      expect(guard.isLibNonService('lib/route-wiring/backup-diagnostics-routes.js')).toBe(false);
      expect(guard.isLibNonService('lib/route-wiring/passkey-reauth-wiring.js')).toBe(false);
      expect(guard.isLibNonService('lib/server-wiring/media-sensors-group.js')).toBe(false);
      expect(guard.isLibNonService('lib/route-wiring/arcadia-route-deps.js')).toBe(true);
      expect(guard.isLibNonService('lib/server-wiring/ai-prompt-defaults.js')).toBe(true);
      expect(guard.isLibNonService('lib/server-wiring/runtime-constants.js')).toBe(true);
      expect(guard.isLibNonService('lib/server-wiring/route-wiring-deps.js')).toBe(true);
      expect(guard.isDomain('public/app/domain/temperature.js')).toBe(true);
    });
  });

  describe('resolveSpecifier', () => {
    it('resolves relative specifiers to repo-relative paths and passes through bare specifiers', () => {
      expect(guard.resolveSpecifier('lib/services/x.js', './y')).toBe('lib/services/y.js');
      expect(guard.resolveSpecifier('lib/services/x.js', '../pi-fetch')).toBe('lib/pi-fetch.js');
      expect(guard.resolveSpecifier('public/app/features/terrarium-manager/index.js', '../settings/index.js')).toBe('public/app/features/settings/index.js');
      expect(guard.resolveSpecifier('lib/services/x.js', 'express')).toBeNull();
      expect(guard.resolveSpecifier('lib/services/x.js', 'node:fs')).toBeNull();
    });
  });

  describe('importSpecifiers', () => {
    it('collects require, import-from, and bare import specifiers', () => {
      const specs = guard.importSpecifiers(`
        const a = require('./a');
        import { b } from '../b.js';
        export { c } from './c.js';
        import '../side-effect.js';
      `);
      expect(specs).toEqual(expect.arrayContaining(['./a', '../b.js', './c.js', '../side-effect.js']));
    });

    it('ignores require/import specifiers that appear inside comments', () => {
      const specs = guard.importSpecifiers(`
        // moved from require('../../server')
        /* example: import { x } from '../features/trends/index.js' */
        const real = require('./real');
      `);
      expect(specs).toEqual(['./real']);
    });

    it('does not strip // or /* that occur inside a string literal', () => {
      const specs = guard.importSpecifiers(`const url = 'http://x'; const a = require('./a');`);
      expect(specs).toEqual(['./a']);
    });
  });

  describe('backendViolations', () => {
    it('forbids a service importing server, a route, or another service', () => {
      const v = guard.backendViolations('lib/services/uploads.js', ['server.js', 'routes/care.js', 'lib/services/residents.js']);
      expect(v).toHaveLength(3);
      expect(msgs(v)).toContain('must not import the server entry');
      expect(msgs(v)).toContain('must not import a route');
      expect(msgs(v)).toContain('must not import another service');
    });

    it('allows a service importing a lib utility', () => {
      expect(guard.backendViolations('lib/services/uploads.js', ['lib/pi-fetch.js', 'lib/atomic-write.js'])).toEqual([]);
    });

    it('allows a route importing its own service but forbids another route / non-matching service / server', () => {
      expect(guard.backendViolations('routes/uploads.js', ['lib/services/uploads.js'])).toEqual([]);
      const v = guard.backendViolations('routes/uploads.js', ['routes/care.js', 'lib/services/residents.js', 'server.js']);
      expect(v).toHaveLength(3);
      expect(msgs(v)).toContain('must not import another route');
      expect(msgs(v)).toContain('only import its own service');
      expect(msgs(v)).toContain('must not import the server entry');
    });

    it('forbids a lib utility importing server, routes, or services', () => {
      const v = guard.backendViolations('lib/pi-fetch.js', ['server.js', 'routes/care.js', 'lib/services/uploads.js']);
      expect(v).toHaveLength(3);
    });

    it('allows a lib utility importing another lib utility', () => {
      expect(guard.backendViolations('lib/pi-fetch.js', ['lib/time-format.js'])).toEqual([]);
    });
  });

  describe('frontendViolations (domain purity)', () => {
    it('forbids a domain module importing appState or a feature', () => {
      const v = guard.frontendViolations('public/app/domain/temperature.js', ['../app-state.js', '../features/trends/index.js']);
      expect(v).toHaveLength(2);
      expect(msgs(v)).toContain('must stay pure');
    });

    it('allows a domain module importing another domain module or npm', () => {
      expect(guard.frontendViolations('public/app/domain/temperature.js', ['./units.js', 'chart.js'])).toEqual([]);
    });

    it('does not restrict feature-to-feature imports (not currently an invariant)', () => {
      expect(guard.frontendViolations('public/app/features/uploads/cards.js', ['../observations/cards.js'])).toEqual([]);
    });
  });

  describe('sensorAuthorityReadViolations', () => {
    it('requires canonical authority reads unless a physical purpose is explicit', () => {
      expect(guard.sensorAuthorityReadViolations('lib/services/history.js', "db.prepare('SELECT * FROM sensor_events')")).toHaveLength(1);
      expect(guard.sensorAuthorityReadViolations('lib/services/history.js', `db.prepare(\`
        SELECT producer_id, generation_id, sequence
        FROM sensor_events
        ORDER BY sequence
      \`)`)).toHaveLength(1);
      expect(guard.sensorAuthorityReadViolations('lib/services/history.js', "db.prepare('SELECT * FROM sensor_canonical_events')")).toEqual([]);
      expect(guard.sensorAuthorityReadViolations('lib/services/ingest.js', "db.prepare('SELECT /* physical-authority: idempotence */ payload_hash FROM sensor_events')")).toEqual([]);
      expect(guard.sensorAuthorityReadViolations('lib/services/ingest.js', `db.prepare(\`
        SELECT /* physical-authority: continuity */ sequence
        FROM sensor_events
      \`)`)).toEqual([]);
    });

    it('does not classify schema definitions as read-authority queries', () => {
      expect(guard.sensorAuthorityReadViolations('lib/sensor-authority-schema.js', 'CREATE VIEW x AS SELECT * FROM sensor_events')).toEqual([]);
    });
  });

  describe('checkArchitecture', () => {
    it('skips composition-root files', () => {
      const r = guard.checkArchitecture({
        files: ['lib/server-route-wiring.js'],
        readFile: () => `require('./services/backup'); require('../routes/backup');`
      });
      expect(r).toEqual({ ok: true, violations: [] });
    });

    it('detects a real cross-service import', () => {
      const r = guard.checkArchitecture({
        files: ['lib/services/uploads.js'],
        readFile: () => `const { createResidentsService } = require('./residents');`
      });
      expect(r.ok).toBe(false);
      expect(msgs(r.violations)).toContain('must not import another service');
    });

    it('passes a clean route importing its own service', () => {
      const r = guard.checkArchitecture({
        files: ['routes/care.js'],
        readFile: () => `const express = require('express'); const { createCareService } = require('../lib/services/care');`
      });
      expect(r).toEqual({ ok: true, violations: [] });
    });
  });

  describe('main', () => {
    it('exits 0 when boundaries are respected', () => {
      const logger = { log: jest.fn(), error: jest.fn() };
      const exit = jest.fn();
      guard.main({ logger, exit, trackedFilesImpl: () => ['lib/services/a.js'], readFile: () => `require('../pi-fetch');` });
      expect(exit).toHaveBeenCalledWith(0);
      expect(logger.log).toHaveBeenCalledWith(expect.stringContaining('passed'));
    });

    it('exits 1 and reports a boundary violation', () => {
      const logger = { log: jest.fn(), error: jest.fn() };
      const exit = jest.fn();
      guard.main({ logger, exit, trackedFilesImpl: () => ['lib/services/a.js'], readFile: () => `require('../../server');` });
      expect(exit).toHaveBeenCalledWith(1);
      expect(logger.error).toHaveBeenCalledWith(expect.stringContaining('FAILED'));
    });
  });

  describe('defaultTrackedFiles', () => {
    it('splits NUL-delimited git output', () => {
      expect(guard.defaultTrackedFiles({ execImpl: () => 'lib/a.js\0routes/b.js\0' })).toEqual(['lib/a.js', 'routes/b.js']);
    });
  });
});
