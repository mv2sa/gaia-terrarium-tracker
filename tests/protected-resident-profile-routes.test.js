'use strict';

const { mountProtectedResidentProfileRoutes } = require('../lib/route-wiring/protected-resident-profile-routes');

// Captures the router dependency object the wiring hands to `createResidentProfileRouter` so the
// option-override fallbacks can be asserted directly.
function capturedRouter(options, depsOverrides = {}) {
  const deps = { routeRuntime: {}, references: 'deps-references', resolveScope: 'deps-resolve', ...depsOverrides };
  let registration = null;
  mountProtectedResidentProfileRoutes(
    deps,
    fn => { registration = fn; },
    { profileService: 'profile-service', mediaService: 'media-service' },
    depsIn => depsIn,
    options
  );
  let router = null;
  registration({ use: value => { router = value; } });
  return router;
}

describe('protected resident profile route wiring', () => {
  test('falls back to the deps references and scope when no options are supplied', () => {
    expect(capturedRouter(undefined)).toMatchObject({
      profileService: 'profile-service',
      mediaService: 'media-service',
      references: 'deps-references',
      resolveScope: 'deps-resolve'
    });
  });

  test('explicit options override the deps references and scope', () => {
    expect(capturedRouter({ references: 'option-references', resolveScope: 'option-resolve' })).toMatchObject({
      references: 'option-references',
      resolveScope: 'option-resolve'
    });
  });

  test('partial options fall back per field', () => {
    expect(capturedRouter({ references: 'option-references' })).toMatchObject({
      references: 'option-references',
      resolveScope: 'deps-resolve'
    });
    expect(capturedRouter({ resolveScope: 'option-resolve' })).toMatchObject({
      references: 'deps-references',
      resolveScope: 'option-resolve'
    });
  });
});
