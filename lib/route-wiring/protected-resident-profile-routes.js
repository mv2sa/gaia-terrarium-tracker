'use strict';
function mountProtectedResidentProfileRoutes(deps, registerApp, group, createResidentProfileRouter, options = {}) {
  const references = options.references || deps.references;
  const resolveScope = options.resolveScope || deps.resolveScope;
  registerApp(app => app.use(createResidentProfileRouter({
    ...deps.routeRuntime,
    profileService: group.profileService,
    mediaService: group.mediaService,
    references,
    resolveScope
  })));
}
module.exports = { mountProtectedResidentProfileRoutes };
