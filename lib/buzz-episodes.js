'use strict';

const { randomUUID } = require('node:crypto');

// Every open episode and every unreviewed, unsuppressed recovery survives this rolling limit.
const HISTORY_LIMIT = 200;
const RULE_ACTION_LIMIT = 8;

const failures = {
  BUZZ_INVALID: [400, 'The incident action is invalid.'],
  BUZZ_NOT_FOUND: [404, 'This incident is unavailable.'],
  BUZZ_CONFLICT: [409, 'The incident evidence changed. Refresh it before reviewing.'],
  BUZZ_UNAVAILABLE: [503, 'Monitoring incident state is unavailable.']
};

function buzzError(code) {
  const [status, message] = failures[code];
  return Object.assign(new Error(message), { code, status });
}

function timestamp(value) {
  return Number.isSafeInteger(value) && value >= 0 && value <= 8.64e15;
}

function identifier(value) {
  return typeof value === 'string' && value.length <= 256 && value.trim().length > 0;
}

function affectedSource({ terrarium, label }) {
  return { terrarium, label };
}

function cameraWaitingScope({ terrarium, prefix }) {
  return { terrarium, label: typeof prefix === 'string' && prefix.trim() ? `Camera (${prefix.trim()})` : 'Camera' };
}

function active(episode) {
  return episode.recoveredAt === null && episode.retiredAt === null;
}

function openEpisode(state, source, at, evidence) {
  const muted = state.mutes.some(mute => mute.rule === source.rule);
  state.episodes.push({
    id: randomUUID(), ...source, openedAt: at, reviewedAt: null, reviewedBy: null,
    recoveredAt: null, retiredAt: null, revision: 1, historyOnly: false,
    alertEligible: !muted, events: evidence, ruleActions: []
  });
}

function activeFor(state, rule) {
  return state.episodes.find(episode => episode.rule === rule && active(episode));
}

function finishEpisode(state, rule, at, recovered, text) {
  const episode = activeFor(state, rule);
  if (!episode) return;
  if (recovered) episode.recoveredAt = at;
  else episode.retiredAt = at;
  episode.historyOnly = !recovered || state.mutes.some(mute => mute.rule === rule);
  episode.alertEligible = false;
  episode.revision += 1;
  episode.events.push({ at, text });
}

function trimHistory(state) {
  const settled = state.episodes.filter(episode =>
    !active(episode) && (episode.reviewedAt !== null || episode.historyOnly));
  if (settled.length <= HISTORY_LIMIT) return;
  const settledAt = episode => Math.max(episode.reviewedAt, episode.recoveredAt, episode.retiredAt);
  settled.sort((a, b) => settledAt(b) - settledAt(a));
  const expired = new Set(settled.slice(HISTORY_LIMIT).map(episode => episode.id));
  state.episodes = state.episodes.filter(episode => !expired.has(episode.id));
}

function findEpisode(state, id) {
  if (!identifier(id)) throw buzzError('BUZZ_INVALID');
  const episode = state.episodes.find(item => item.id === id);
  if (!episode) throw buzzError('BUZZ_NOT_FOUND');
  return episode;
}

function review(state, input, actor, at) {
  const episode = findEpisode(state, input?.id);
  if (!Number.isSafeInteger(input.revision) || input.revision < 1) throw buzzError('BUZZ_INVALID');
  if (episode.revision !== input.revision) throw buzzError('BUZZ_CONFLICT');
  if (episode.reviewedAt !== null) return;
  episode.reviewedAt = at;
  episode.reviewedBy = actor;
  episode.alertEligible = false;
  episode.events.push({ at, text: `Reviewed by ${actor}.` });
}

function recordRuleAction(episode, at, text) {
  episode.ruleActions.push({ at, text });
  episode.ruleActions = episode.ruleActions.slice(-RULE_ACTION_LIMIT);
}

function mute(state, input, actor, at) {
  const selected = findEpisode(state, input?.id);
  if (state.mutes.some(item => item.rule === selected.rule)) return;
  state.mutes.push({ rule: selected.rule, source: selected.source, at, actor });
  for (const episode of state.episodes.filter(item => item.rule === selected.rule)) {
    episode.alertEligible = false;
    if (!active(episode)) episode.historyOnly = true;
  }
  recordRuleAction(selected, at, `Repeats muted for everyone by ${actor}.`);
}

function unmute(state, input, actor, at) {
  const rule = input?.rule;
  if (!identifier(rule)) throw buzzError('BUZZ_INVALID');
  if (!state.mutes.some(item => item.rule === rule)) return;
  state.mutes = state.mutes.filter(item => item.rule !== rule);
  const latest = state.episodes.findLast(episode => episode.rule === rule);
  if (latest) recordRuleAction(latest, at, `Repeats unmuted by ${actor}.`);
}

function snapshot(state) {
  const { monitoring, everStarted, epoch, coverage, checkedAt, mutes } = state;
  const domains = state.domains
    ? { ...state.domains }
    : { sensors: coverage, historyDelivery: 'unknown', cameras: 'unknown' };
  const hubOut = state.episodes.some(episode => episode.kind === 'hub' && active(episode));
  const episodes = state.episodes.map(({ ruleActions, ...episode }) => {
    const grouped = hubOut && (episode.kind === 'probe' || episode.kind === 'history_delivery') && active(episode);
    const visible = monitoring && coverage !== 'unknown' && coverage !== 'unconfigured';
    return { ...episode, grouped, alertEligible: episode.alertEligible && !grouped && visible,
      events: [...episode.events, ...ruleActions].sort((a, b) => a.at - b.at) };
  }).reverse();
  const waiting = state.probes.filter(probe => probe.observedSince === null).map(affectedSource);
  const cameras = Array.isArray(state.cameras) ? state.cameras : [];
  const waitingCameras = cameras.filter(camera => camera.observedSince === null).map(cameraWaitingScope);
  const assessedCameras = cameras.filter(camera => camera.observedSince !== null).map(camera => camera.terrarium);
  return { monitoring, everStarted, epoch, coverage, domains, checkedAt, episodes, mutes, waiting, waitingCameras, assessedCameras };
}

module.exports = {
  buzzError, timestamp, identifier, affectedSource, activeFor, openEpisode, finishEpisode,
  trimHistory, review, mute, unmute, snapshot
};
