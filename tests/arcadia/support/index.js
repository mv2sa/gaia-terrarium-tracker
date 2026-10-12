'use strict';

// Barrel re-export for tests/arcadia/support -- lets test files do
// `const { ... } = require('./support')` instead of reaching into each helper module by path.

module.exports = {
  ...require('./scenario-fixtures'),
  ...require('./workspace-materializer'),
  ...require('./budgets'),
  ...require('./app-harness'),
  ...require('./auth-sessions'),
  ...require('./outbound-tripwire'),
  ...require('./route-introspection'),
  ...require('./demo-scope-isolation'),
  ...require('./assertions')
};
