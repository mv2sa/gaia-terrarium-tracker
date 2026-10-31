'use strict';

const { fail } = require('./source-errors');
const oid = value => typeof value === 'string' && /^(?:[a-f0-9]{40}|[a-f0-9]{64})$/.test(value);
const slug = value => typeof value === 'string' && /^[A-Za-z0-9][A-Za-z0-9_.-]*\/[A-Za-z0-9][A-Za-z0-9_.-]*$/.test(value);
function repository(url) {
  const match = /^(?:https:\/\/github\.com\/|git@github\.com:)([^/]+\/[^/]+?)(?:\.git)?$/.exec(url);
  if (!match || !slug(match[1])) fail('argument');
  return match[1];
}
function ref(value) {
  if (typeof value !== 'string' || !value || value.startsWith('-') || /[\s~^:?*\\[\x00-\x1f]/.test(value)
    || value.includes('..') || value.includes('@{') || value.endsWith('/') || value.endsWith('.lock')) fail('argument');
  return value;
}
function same(a, b) {
  for (const key of ['repo', 'head', 'tree', 'branch', 'base', 'baseOid']) {
    if (a[key] !== b[key]) fail(key === 'head' ? 'head' : key === 'tree' ? 'tree' : 'base');
  }
}
function reviewSatisfied(reviews, pin, author, required = 1) {
  if (!Array.isArray(reviews) || !author) return false;
  const latest = new Map();
  for (const review of reviews) {
    const login = review.user?.login?.toLowerCase();
    if (!login || review.state === 'COMMENTED' || review.state === 'PENDING') continue;
    const previous = latest.get(login);
    if (!previous || review.id > previous.id) latest.set(login, review);
  }
  const independent = [...latest.entries()].filter(([login, review]) => login !== author.toLowerCase()
    && review.user?.type === 'User');
  if (independent.some(([, review]) => review.state === 'CHANGES_REQUESTED')) return false;
  return independent.filter(([, review]) => review.state === 'APPROVED' && review.commit_id === pin.head).length >= required;
}
function changesRequested(reviews) {
  if (!Array.isArray(reviews)) fail('review');
  const latest = new Map();
  for (const review of reviews) {
    const login = review.user?.login?.toLowerCase();
    if (!login || ['COMMENTED', 'PENDING'].includes(review.state)) continue;
    if (!latest.has(login) || review.id > latest.get(login).id) latest.set(login, review);
  }
  return [...latest.values()].some(review => review.state === 'CHANGES_REQUESTED');
}
function checksSatisfied(runs, statuses, required) {
  if (!Array.isArray(runs) || !Array.isArray(statuses) || !Array.isArray(required)) fail('checks-unknown');
  const found = new Map();
  for (const run of runs) {
    const previous = found.get(run.name);
    if (!previous || run.id > previous.id) found.set(run.name, { ...run, appId: run.app?.id });
  }
  const latestStatuses = new Map();
  for (const status of statuses) {
    const previous = latestStatuses.get(status.context);
    if (!previous || status.id > previous.id) latestStatuses.set(status.context, status);
  }
  for (const requirement of required) {
    const name = typeof requirement === 'string' ? requirement : requirement?.context;
    const check = found.get(name) || latestStatuses.get(name);
    if (!check || (requirement?.app_id > 0 && requirement.app_id !== check.appId)) fail('checks-unknown');
  }
  for (const check of [...found.values(), ...latestStatuses.values()]) {
    if (check.status && check.status !== 'completed' || check.state === 'pending') fail('checks-pending');
    if (check.state ? check.state !== 'success' : check.conclusion !== 'success') fail('checks-failed');
  }
}
module.exports = { oid, slug, repository, ref, same, reviewSatisfied, changesRequested, checksSatisfied };
