'use strict';

'use strict';

const policyModule = require('../lib/image-repository-policy');
const {
  DEFAULT_IMAGE_REPOSITORY_SELECTOR,
  OLD_IMAGE_REPOSITORY_SELECTOR,
  GAIA_IMAGE_REPOSITORY_SELECTOR,
  IMAGE_REPOSITORY_SELECTORS,
  DEFAULT_IMAGE_REPOSITORY,
  OLD_IMAGE_REPOSITORY,
  GAIA_IMAGE_REPOSITORY,
  IMAGE_REPOSITORY,
  IMAGE_REPOSITORIES,
  resolveImageRepository,
  resolveImageRepositorySelector,
  PLATFORMS,
  BUILD_PARAMETERS,
  buildParameters,
  workflowTagLine,
  workflowLines,
  localLines,
  parameterIds
} = require('../scripts/release-ci/command-manifest');

describe('release-ci/command-manifest and image-repository-policy', () => {
  describe('image repository policy constants and module', () => {
    it('exports identical constants from policy module and command-manifest', () => {
      expect(policyModule.DEFAULT_IMAGE_REPOSITORY_SELECTOR).toBe(DEFAULT_IMAGE_REPOSITORY_SELECTOR);
      expect(policyModule.OLD_IMAGE_REPOSITORY_SELECTOR).toBe(OLD_IMAGE_REPOSITORY_SELECTOR);
      expect(policyModule.GAIA_IMAGE_REPOSITORY_SELECTOR).toBe(GAIA_IMAGE_REPOSITORY_SELECTOR);
      expect(policyModule.IMAGE_REPOSITORY_SELECTORS).toEqual(IMAGE_REPOSITORY_SELECTORS);
      expect(policyModule.DEFAULT_IMAGE_REPOSITORY).toBe(DEFAULT_IMAGE_REPOSITORY);
      expect(policyModule.OLD_IMAGE_REPOSITORY).toBe(OLD_IMAGE_REPOSITORY);
      expect(policyModule.GAIA_IMAGE_REPOSITORY).toBe(GAIA_IMAGE_REPOSITORY);
      expect(policyModule.IMAGE_REPOSITORIES).toEqual(IMAGE_REPOSITORIES);
      expect(policyModule.resolveImageRepository).toBe(resolveImageRepository);
      expect(policyModule.resolveImageRepositorySelector).toBe(resolveImageRepositorySelector);
    });

    it('exports exact selectors and default selector', () => {
      expect(DEFAULT_IMAGE_REPOSITORY_SELECTOR).toBe('old');
      expect(OLD_IMAGE_REPOSITORY_SELECTOR).toBe('old');
      expect(GAIA_IMAGE_REPOSITORY_SELECTOR).toBe('gaia');
      expect(IMAGE_REPOSITORY_SELECTORS).toEqual(['old', 'gaia']);
      expect(Object.isFrozen(IMAGE_REPOSITORY_SELECTORS)).toBe(true);
    });

    it('exports exact repository constants matching old and gaia paths', () => {
      expect(IMAGE_REPOSITORY).toBe('ghcr.io/mv2sa/terrarium-tracker');
      expect(DEFAULT_IMAGE_REPOSITORY).toBe(IMAGE_REPOSITORY);
      expect(OLD_IMAGE_REPOSITORY).toBe(IMAGE_REPOSITORY);
      expect(GAIA_IMAGE_REPOSITORY).toBe('ghcr.io/mv2sa/gaia-terrarium-tracker');
      expect(IMAGE_REPOSITORIES).toEqual({
        old: IMAGE_REPOSITORY,
        gaia: 'ghcr.io/mv2sa/gaia-terrarium-tracker'
      });
      expect(Object.isFrozen(IMAGE_REPOSITORIES)).toBe(true);
    });

    it('exports the expected multi-arch platform string', () => {
      expect(PLATFORMS).toBe('linux/amd64,linux/arm64');
    });
  });

  describe('resolveImageRepository()', () => {
    it('defaults to old repository when selector is omitted or undefined', () => {
      expect(resolveImageRepository()).toBe(IMAGE_REPOSITORY);
      expect(resolveImageRepository(undefined)).toBe(IMAGE_REPOSITORY);
      expect(policyModule.resolveImageRepository()).toBe(IMAGE_REPOSITORY);
      expect(policyModule.resolveImageRepository(undefined)).toBe(IMAGE_REPOSITORY);
    });

    it('resolves exact selector old to old repository', () => {
      expect(resolveImageRepository('old')).toBe(IMAGE_REPOSITORY);
    });

    it('resolves exact selector gaia to gaia repository', () => {
      expect(resolveImageRepository('gaia')).toBe(GAIA_IMAGE_REPOSITORY);
    });

    it('rejects trimmed or whitespace-padded selectors', () => {
      expect(() => resolveImageRepository(' old')).toThrow(/Invalid image repository selector/);
      expect(() => resolveImageRepository('old ')).toThrow(/Invalid image repository selector/);
      expect(() => resolveImageRepository(' gaia ')).toThrow(/Invalid image repository selector/);
    });

    it('rejects case-folded selectors', () => {
      expect(() => resolveImageRepository('OLD')).toThrow(/Invalid image repository selector/);
      expect(() => resolveImageRepository('Gaia')).toThrow(/Invalid image repository selector/);
      expect(() => resolveImageRepository('GAIA')).toThrow(/Invalid image repository selector/);
    });

    it('rejects arbitrary repository strings passed as selectors', () => {
      expect(() => resolveImageRepository(IMAGE_REPOSITORY)).toThrow(/Invalid image repository selector/);
      expect(() => resolveImageRepository(GAIA_IMAGE_REPOSITORY)).toThrow(/Invalid image repository selector/);
      expect(() => resolveImageRepository('docker.io/mv2sa/custom-repo')).toThrow(/Invalid image repository selector/);
      expect(() => resolveImageRepository(IMAGE_REPOSITORY.replace('ghcr.io', 'docker.io'))).toThrow(/Invalid image repository selector/);
    });

    it('rejects shell injection and control characters', () => {
      expect(() => resolveImageRepository('old; rm -rf /')).toThrow(/Invalid image repository selector/);
      expect(() => resolveImageRepository('old\n')).toThrow(/Invalid image repository selector/);
      expect(() => resolveImageRepository('$(echo old)')).toThrow(/Invalid image repository selector/);
    });

    it('rejects non-string and invalid types', () => {
      expect(() => resolveImageRepository(null)).toThrow(/Invalid image repository selector/);
      expect(() => resolveImageRepository('')).toThrow(/Invalid image repository selector/);
      expect(() => resolveImageRepository(123)).toThrow(/Invalid image repository selector/);
      expect(() => resolveImageRepository({})).toThrow(/Invalid image repository selector/);
      expect(() => resolveImageRepository(['old'])).toThrow(/Invalid image repository selector/);
      expect(() => resolveImageRepository(true)).toThrow(/Invalid image repository selector/);
    });
  });

  describe('resolveImageRepositorySelector()', () => {
    it('defaults to old selector when omitted or undefined', () => {
      expect(resolveImageRepositorySelector()).toBe('old');
      expect(resolveImageRepositorySelector(undefined)).toBe('old');
      expect(policyModule.resolveImageRepositorySelector()).toBe('old');
      expect(policyModule.resolveImageRepositorySelector(undefined)).toBe('old');
    });

    it('returns exact old and gaia selectors unchanged', () => {
      expect(resolveImageRepositorySelector('old')).toBe('old');
      expect(resolveImageRepositorySelector('gaia')).toBe('gaia');
    });

    it('rejects invalid selectors with informative error', () => {
      expect(() => resolveImageRepositorySelector('invalid')).toThrow(/Invalid image repository selector/);
      expect(() => resolveImageRepositorySelector(null)).toThrow(/Invalid image repository selector/);
      expect(() => resolveImageRepositorySelector('')).toThrow(/Invalid image repository selector/);
      expect(() => resolveImageRepositorySelector('OLD')).toThrow(/Invalid image repository selector/);
    });
  });

  describe('workflowTagLine()', () => {
    it('returns old repository tag contract by default or with old selector', () => {
      expect(workflowTagLine()).toBe(`tags: ${IMAGE_REPOSITORY}:\${{ env.RELEASE_VERSION }}`);
      expect(workflowTagLine(undefined)).toBe(`tags: ${IMAGE_REPOSITORY}:\${{ env.RELEASE_VERSION }}`);
      expect(workflowTagLine('old')).toBe(`tags: ${IMAGE_REPOSITORY}:\${{ env.RELEASE_VERSION }}`);
    });

    it('returns gaia repository tag contract with gaia selector', () => {
      expect(workflowTagLine('gaia')).toBe(`tags: ${GAIA_IMAGE_REPOSITORY}:\${{ env.RELEASE_VERSION }}`);
    });

    it('rejects invalid selector in workflowTagLine', () => {
      expect(() => workflowTagLine('invalid')).toThrow(/Invalid image repository selector/);
    });
  });

  describe('BUILD_PARAMETERS', () => {
    it('is a non-empty array of parameter objects', () => {
      expect(Array.isArray(BUILD_PARAMETERS)).toBe(true);
      expect(BUILD_PARAMETERS.length).toBeGreaterThan(0);
    });

    it('every parameter has id, description, workflowLine, and localLine', () => {
      for (const param of BUILD_PARAMETERS) {
        expect(typeof param.id).toBe('string');
        expect(param.id.length).toBeGreaterThan(0);
        expect(typeof param.description).toBe('string');
        expect(typeof param.workflowLine).toBe('string');
        expect(typeof param.localLine).toBe('string');
      }
    });

    it('has no duplicate parameter ids', () => {
      const ids = BUILD_PARAMETERS.map(p => p.id);
      expect(new Set(ids).size).toBe(ids.length);
    });

    it('includes the expected canonical parameter ids', () => {
      const ids = BUILD_PARAMETERS.map(p => p.id);
      expect(ids).toContain('context');
      expect(ids).toContain('target');
      expect(ids).toContain('platforms');
      expect(ids).toContain('push');
      expect(ids).toContain('tag');
      expect(ids).toContain('build-arg-revision');
      expect(ids).toContain('build-arg-version');
      expect(ids).toContain('sbom');
      expect(ids).toContain('provenance');
    });

    it('sbom and provenance descriptions note non-gating evidence policy', () => {
      const sbom = BUILD_PARAMETERS.find(p => p.id === 'sbom');
      const provenance = BUILD_PARAMETERS.find(p => p.id === 'provenance');
      expect(sbom.description).toMatch(/non-gating/i);
      expect(provenance.description).toMatch(/non-gating/i);
    });
  });

  describe('buildParameters()', () => {
    it('returns default BUILD_PARAMETERS when selector is omitted or undefined', () => {
      expect(buildParameters()).toEqual(BUILD_PARAMETERS);
      expect(buildParameters(undefined)).toEqual(BUILD_PARAMETERS);
    });

    it('returns parameters with old tag line for old selector', () => {
      const params = buildParameters('old');
      const tagParam = params.find(p => p.id === 'tag');
      expect(tagParam.workflowLine).toBe(`tags: ${IMAGE_REPOSITORY}:\${{ env.RELEASE_VERSION }}`);
    });

    it('returns parameters with gaia tag line for gaia selector', () => {
      const params = buildParameters('gaia');
      const tagParam = params.find(p => p.id === 'tag');
      expect(tagParam.workflowLine).toBe(`tags: ${GAIA_IMAGE_REPOSITORY}:\${{ env.RELEASE_VERSION }}`);
      // All other parameters must remain unchanged
      expect(params.find(p => p.id === 'context').workflowLine).toBe('context: .');
      expect(params.find(p => p.id === 'target').workflowLine).toBe('target: runtime');
      expect(params.find(p => p.id === 'platforms').workflowLine).toBe(`platforms: ${PLATFORMS}`);
      expect(params.find(p => p.id === 'push').workflowLine).toBe('push: true');
    });

    it('rejects invalid selector in buildParameters', () => {
      expect(() => buildParameters('invalid')).toThrow(/Invalid image repository selector/);
    });
  });

  describe('workflowLines()', () => {
    it('returns one line per BUILD_PARAMETER in order for default/omitted selector', () => {
      const lines = workflowLines();
      expect(lines).toHaveLength(BUILD_PARAMETERS.length);
      lines.forEach((line, i) => {
        expect(line).toBe(BUILD_PARAMETERS[i].workflowLine);
      });
    });

    it('returns one line per BUILD_PARAMETER with gaia tag line for gaia selector', () => {
      const lines = workflowLines('gaia');
      expect(lines).toHaveLength(BUILD_PARAMETERS.length);
      const tagIndex = BUILD_PARAMETERS.findIndex(p => p.id === 'tag');
      expect(lines[tagIndex]).toBe(`tags: ${GAIA_IMAGE_REPOSITORY}:\${{ env.RELEASE_VERSION }}`);
    });

    it('rejects invalid selector in workflowLines', () => {
      expect(() => workflowLines('bad-selector')).toThrow(/Invalid image repository selector/);
    });
  });

  describe('localLines()', () => {
    it('returns one line per BUILD_PARAMETER in order', () => {
      const lines = localLines();
      expect(lines).toHaveLength(BUILD_PARAMETERS.length);
      lines.forEach((line, i) => {
        expect(line).toBe(BUILD_PARAMETERS[i].localLine);
      });
    });
  });

  describe('parameterIds()', () => {
    it('returns one id per BUILD_PARAMETER in order', () => {
      const ids = parameterIds();
      expect(ids).toHaveLength(BUILD_PARAMETERS.length);
      ids.forEach((id, i) => {
        expect(id).toBe(BUILD_PARAMETERS[i].id);
      });
    });
  });
});
