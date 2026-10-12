'use strict';

const { UnknownTerrariumError } = require('./file-errors');

function assertTerrariumInRegistry(registry, terrariumId) {
  if (typeof terrariumId !== 'string' || !terrariumId || !/^[a-zA-Z0-9_-]+$/.test(terrariumId)) {
    throw new UnknownTerrariumError(`Invalid terrarium identifier: ${terrariumId}`);
  }
  const match = registry?.terrariums?.some(t => t.id === terrariumId);
  if (!match) {
    throw new UnknownTerrariumError(
      `Unknown explicit terrarium ID "${terrariumId}" rejected before resolving paths; zero default fallback disallowed`
    );
  }
}

module.exports = {
  assertTerrariumInRegistry
};
