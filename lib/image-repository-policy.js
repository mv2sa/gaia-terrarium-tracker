'use strict';

const DEFAULT_IMAGE_REPOSITORY_SELECTOR = 'old';
const OLD_IMAGE_REPOSITORY_SELECTOR = 'old';
const GAIA_IMAGE_REPOSITORY_SELECTOR = 'gaia';

const OLD_IMAGE_REPOSITORY = 'ghcr.io/mv2sa/terrarium-tracker';
const GAIA_IMAGE_REPOSITORY = 'ghcr.io/mv2sa/gaia-terrarium-tracker';
const DEFAULT_IMAGE_REPOSITORY = OLD_IMAGE_REPOSITORY;

const IMAGE_REPOSITORIES = Object.freeze({
  [OLD_IMAGE_REPOSITORY_SELECTOR]: OLD_IMAGE_REPOSITORY,
  [GAIA_IMAGE_REPOSITORY_SELECTOR]: GAIA_IMAGE_REPOSITORY
});

const IMAGE_REPOSITORY_SELECTORS = Object.freeze([
  OLD_IMAGE_REPOSITORY_SELECTOR,
  GAIA_IMAGE_REPOSITORY_SELECTOR
]);

function resolveImageRepository(selector) {
  if (selector === undefined) return DEFAULT_IMAGE_REPOSITORY;
  if (typeof selector !== 'string' || !Object.prototype.hasOwnProperty.call(IMAGE_REPOSITORIES, selector)) {
    throw new Error(
      `Invalid image repository selector: ${JSON.stringify(selector)}. Expected omitted/undefined or one of: ${IMAGE_REPOSITORY_SELECTORS.join(', ')}.`
    );
  }
  return IMAGE_REPOSITORIES[selector];
}

function resolveImageRepositorySelector(selector) {
  if (selector === undefined) return DEFAULT_IMAGE_REPOSITORY_SELECTOR;
  if (typeof selector !== 'string' || !Object.prototype.hasOwnProperty.call(IMAGE_REPOSITORIES, selector)) {
    throw new Error(
      `Invalid image repository selector: ${JSON.stringify(selector)}. Expected omitted/undefined or one of: ${IMAGE_REPOSITORY_SELECTORS.join(', ')}.`
    );
  }
  return selector;
}

module.exports = {
  DEFAULT_IMAGE_REPOSITORY_SELECTOR,
  OLD_IMAGE_REPOSITORY_SELECTOR,
  GAIA_IMAGE_REPOSITORY_SELECTOR,
  IMAGE_REPOSITORY_SELECTORS,
  DEFAULT_IMAGE_REPOSITORY,
  OLD_IMAGE_REPOSITORY,
  GAIA_IMAGE_REPOSITORY,
  IMAGE_REPOSITORIES,
  resolveImageRepository,
  resolveImageRepositorySelector
};
