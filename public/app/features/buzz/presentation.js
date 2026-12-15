import { formatDisplayDateTime } from '../../core/clock-preference.js';
import { escapeHtml as e, escapeAttr as attr } from '../../domain/html-escape.js';

const COVERAGE_REASON_COPY = {
  pi_upgrade_required: 'Sensor hub answered without Buzz verification — update the Pi sensor services or check the connection',
  pi_cached_response: 'Sensor hub returned a stale status response',
  pi_node_id_missing: 'Sensor hub did not report a valid node identity',
  pi_invalid_response: 'Sensor hub returned an unusable status response',
  pi_http_error: 'Sensor hub returned an operational-status error',
  pi_redirect_rejected: 'Configured sensor hub URL redirected and was rejected',
  pi_unreachable: 'Sensor hub could not be reached for verification',
  pi_url_invalid: 'Configured Pi sensor URL is invalid for monitoring',
  pi_transition_pending: 'Waiting for a sensor configuration change on the hub to finish',
  pi_inventory_invalid: 'Sensor hub reported an incomplete or conflicting probe inventory',
  server_delivery_maintenance: 'Server sensor-history authority is paused for maintenance',
  server_delivery_unavailable: 'Server sensor-history authority could not be checked',
  delivery_lineage_unverified: 'Active probe lineage could not be matched to server history authority',
  camera_registry_invalid: 'Enclosure registry could not be verified for camera monitoring',
  camera_archive_unavailable: 'Camera frame storage could not be read',
  camera_prefix_ambiguous: 'Multiple camera enclosures need unique camera prefixes before monitoring can verify frames',
  camera_timestamp_future: 'Latest camera frame carries a future filename or storage timestamp',
  camera_timestamp_skew: 'Camera filename timestamp disagrees with storage time; check the camera clock or timezone',
  camera_timestamp_unverified: 'Camera frame timestamp could not be verified',
  camera_schedule_unavailable: 'Enclosure lighting schedule could not be read for camera monitoring',
  restore_in_progress: 'Backup restore is in progress; monitoring checks are paused'
};

export function coverageReasonText(snapshot) {
  return snapshot.monitoring === true && (snapshot.coverage === 'unknown' || snapshot.coverage === 'partial')
    && typeof snapshot.coverageReason === 'string' && Object.hasOwn(COVERAGE_REASON_COPY, snapshot.coverageReason)
    ? COVERAGE_REASON_COPY[snapshot.coverageReason] : '';
}

export function condition(kind) {
  if (kind === 'hub') return 'Sensor hub unreachable';
  if (kind === 'history_delivery') return 'Server sensor-history delivery stalled';
  if (kind === 'camera') return 'Expected camera frames missing';
  return 'Probe readings overdue';
}

function title(episode) {
  if (!episode.recoveredAt) return condition(episode.kind);
  if (episode.kind === 'hub') return 'Sensor hub responded';
  if (episode.kind === 'history_delivery') return 'Server sensor-history delivery resumed';
  if (episode.kind === 'camera') return 'Camera frames resumed';
  return 'Probe readings resumed';
}

function stamp(at, snapshot) {
  if (!Number.isFinite(at)) return 'Time unavailable';
  try { return formatDisplayDateTime(at, snapshot.timezone); }
  catch { return 'Time unavailable'; }
}

function time(at, snapshot) {
  return `<time datetime="${attr(new Date(at).toISOString())}">${e(stamp(at, snapshot))}</time>`;
}

function stateLabel(episode) {
  if (episode.retiredAt) return 'Source retired';
  return episode.recoveredAt ? 'Recovered' : 'Active';
}

function relevantTime(episode) {
  return episode.retiredAt || episode.recoveredAt || episode.openedAt;
}

export function groupEpisodes(snapshot) {
  const groups = { needs: [], recovered: [], reviewed: [], history: [] };
  const muted = new Set(snapshot.mutes.map(mute => mute.rule));
  for (const episode of snapshot.episodes) {
    if (episode.historyOnly || episode.grouped || episode.retiredAt || muted.has(episode.rule)
      || (episode.recoveredAt && episode.reviewedAt)) groups.history.push(episode);
    else if (episode.recoveredAt) groups.recovered.push(episode);
    else if (episode.reviewedAt) groups.reviewed.push(episode);
    else groups.needs.push(episode);
  }
  Object.values(groups).forEach(group => group.sort((a, b) => relevantTime(b) - relevantTime(a)));
  return groups;
}

function coverageLabel(snapshot) {
  if (!snapshot.monitoring) return snapshot.everStarted ? 'Monitoring paused' : 'Monitoring has not started';
  return { available: 'Monitoring available', partial: 'Monitoring coverage is partial',
    unknown: 'Monitoring status unavailable', unconfigured: 'Not measured · no configured sources' }[snapshot.coverage];
}

function countText(count, singular, plural) {
  return `${count} ${count === 1 ? singular : plural}`;
}

export function overviewTitle(snapshot, groups) {
  if (groups.needs.length) return countText(groups.needs.length, 'active incident needs review', 'active incidents need review');
  if (groups.recovered.length) return countText(groups.recovered.length, 'recovered incident needs review', 'recovered incidents need review');
  if (groups.reviewed.length) return countText(groups.reviewed.length, 'reviewed incident still active', 'reviewed incidents still active');
  if (!snapshot.monitoring) return coverageLabel(snapshot);
  if (snapshot.coverage !== 'available') return coverageLabel(snapshot);
  return groups.history.some(ep => !ep.recoveredAt && !ep.retiredAt) ? 'No incidents need attention' : 'No active monitoring incidents';
}

function scopes(affected, names) {
  const pairs = new Map();
  for (const { terrarium, label } of affected) {
    if (!pairs.has(terrarium)) pairs.set(terrarium, []);
    pairs.get(terrarium).push(label);
  }
  return [...pairs].map(([id, labels]) => [names.get(id) || id, labels.join(', ')]);
}

export function queueContext(episode, names) {
  if (!episode) return '';
  const assignments = scopes(episode.affected, names);
  if (episode.kind === 'probe' || episode.kind === 'camera') return assignments[0]?.join(' · ') || episode.source;
  if (!assignments.length) return episode.source;
  return `${assignments.map(([name]) => name).join(', ')} · ${countText(episode.affected.length, 'probe', 'probes')}`;
}

function actionButton(name, label, value, classes, extra = '') {
  return `<button type="button" class="${classes}" data-buzz-action="${name}" data-buzz-value="${attr(value)}"${extra}>${label}</button>`;
}

function row(episode, view) {
  const { snapshot, names, selected } = view;
  const tone = episode.recoveredAt ? 'buzz-recovered' : 'buzz-active';
  const text = `<span class="buzz-item-copy"><strong>${e(title(episode))}</strong><span class="evidence-meta">${e(queueContext(episode, names))}</span>
    <span class="${tone}">${e(stateLabel(episode))} · ${e(stamp(relevantTime(episode), snapshot))}</span></span><span aria-hidden="true">→</span>`;
  return `<li>${actionButton('episode', text, episode.id, 'buzz-item', selected === episode.id ? ' aria-current="true"' : '')}</li>`;
}

function rows(episodes, view) {
  return `<ul>${episodes.map(ep => row(ep, view)).join('')}</ul>`;
}

export function queueMarkup(view) {
  const groups = [['Needs review', view.groups.needs], ['Recovered before review', view.groups.recovered],
    ['Reviewed · still active', view.groups.reviewed]];
  return groups.filter(([, list]) => list.length).map(([label, list]) =>
    `<section><h3>${label} · ${list.length}</h3>${rows(list, view)}</section>`).join('')
    || `<p>${e(overviewTitle(view.snapshot, view.groups))}</p>`;
}

export function settledMarkup(view) {
  return view.groups.history.length ? rows(view.groups.history, view) : '<p>No other recorded incidents.</p>';
}

export function rulesMarkup(view) {
  if (!view.snapshot.mutes.length) return '<p>No conditions are muted on this installation.</p>';
  return `<ul>${view.snapshot.mutes.map(mute => {
    const label = `<span class="buzz-item-copy"><strong>${e(mute.source)}</strong><span>View history</span></span><span aria-hidden="true">→</span>`;
    return `<li>${actionButton('rule', label, mute.rule, 'buzz-item')}</li>`;
  }).join('')}</ul>`;
}

const back = actionButton('list', '← All incidents', '', 'btn tertiary buzz-mobile-back');
const emptyDetail = '<h3 id="buzz-detail-heading" tabindex="-1">Incident evidence</h3><p>Select an incident or a muted condition to view its history.</p>';

function episodeDetail(episode, view) {
  const { snapshot, names, owner } = view;
  const muted = snapshot.mutes.some(m => m.rule === episode.rule);
  const status = episode.recoveredAt ? 'buzz-recovered' : 'buzz-active';
  const review = episode.reviewedAt ? `Reviewed by ${e(episode.reviewedBy)} · ${time(episode.reviewedAt, snapshot)}` : 'Needs review';
  const scopeRows = scopes(episode.affected, names).map(([name, labels]) => `<li><strong>${e(name)}</strong><span>${e(labels)}</span></li>`).join('');
  const evidence = episode.events.map(event => `<li>${time(event.at, snapshot)}<span>${e(event.text)}</span></li>`).join('');
  const reviewButton = episode.reviewedAt ? '' : actionButton('review', 'Mark reviewed', episode.id, 'btn primary', ` data-revision="${attr(episode.revision)}"`);
  let muteButton = '';
  if (muted) muteButton = actionButton('rule', 'View muted condition', episode.rule, 'btn secondary');
  else if (owner && !episode.retiredAt) muteButton = actionButton('mute', 'Mute repeats…', episode.id, 'btn secondary');
  const groupedCopy = episode.kind === 'history_delivery'
    ? 'The hub is unreachable. This server history delivery incident remains in its history.'
    : 'The hub is unreachable. This probe’s last confirmed gap remains in its history.';
  const affectedHeading = episode.kind === 'camera' ? 'Affected camera' : 'Affected probes';
  const affectedEmpty = episode.kind === 'camera' ? 'No verified camera source.' : 'No verified probe assignments.';
  return `${back}<p class="${status}">${e(stateLabel(episode))} · ${review}</p><h3 id="buzz-detail-heading" tabindex="-1">${e(title(episode))}</h3>
    <p>${e(episode.source)} · Opened ${time(episode.openedAt, snapshot)}</p>
    ${muted ? '<p>Muted for everyone on this installation.</p>' : ''}
    ${episode.grouped ? `<p>${groupedCopy}</p>` : ''}
    <h4>${affectedHeading}</h4>${scopeRows ? `<ul class="buzz-affected">${scopeRows}</ul>` : `<p>${affectedEmpty}</p>`}
    <h4>Evidence · ${e(snapshot.timezone)}</h4><ol class="buzz-evidence">${evidence}</ol>
    <div class="buzz-detail-actions">${reviewButton}${muteButton}</div>`;
}

export function detailMarkup(view) {
  const rule = view.snapshot.mutes.find(item => item.rule === view.rule);
  if (rule) {
    const episodes = view.snapshot.episodes.filter(ep => ep.rule === rule.rule).sort((a, b) => b.openedAt - a.openedAt);
    const label = episodes.length ? condition(episodes[0].kind) : 'Muted condition';
    const unmute = view.owner ? actionButton('unmute', 'Unmute for everyone', rule.rule, 'btn secondary') : '';
    return `${back}<p>Muted repeats</p><h3 id="buzz-detail-heading" tabindex="-1">${e(label)}</h3><p>${e(rule.source)}</p>
      <p>Muted for everyone by ${e(rule.actor)} · ${time(rule.at, view.snapshot)} (${e(view.snapshot.timezone)}). Applies until an Owner unmutes this condition.</p>
      ${unmute}<h4>Incident history</h4>${episodes.length ? rows(episodes, view) : '<p>No retained episodes for this condition.</p>'}`;
  }
  const episode = view.snapshot.episodes.find(ep => ep.id === view.selected);
  return episode ? episodeDetail(episode, view) : emptyDetail;
}

export function coverageText(snapshot, names) {
  const waiting = snapshot.waiting?.map(probe => [names.get(probe.terrarium) || probe.terrarium, probe.label].join(' / ')) || [];
  const waitingCameras = snapshot.waitingCameras?.map(cam => [names.get(cam.terrarium) || cam.terrarium, cam.label].join(' / ')) || [];
  const primaryReason = coverageReasonText(snapshot);
  const extraReasons = snapshot.monitoring === true && (snapshot.coverage === 'unknown' || snapshot.coverage === 'partial')
    && snapshot.domainReasons && typeof snapshot.domainReasons === 'object'
    ? [...new Set(Object.values(snapshot.domainReasons))]
      .filter(code => code !== snapshot.coverageReason && Object.hasOwn(COVERAGE_REASON_COPY, code))
      .map(code => COVERAGE_REASON_COPY[code])
    : [];
  const checked = snapshot.checkedAt ? `Last check · ${stamp(snapshot.checkedAt, snapshot)} (${snapshot.timezone})` : 'No completed check recorded';
  return [
    coverageLabel(snapshot),
    primaryReason,
    ...extraReasons,
    checked,
    waiting.length && `Waiting for a verified reading from ${waiting.join(', ')}`,
    waitingCameras.length && `Waiting for a verified camera frame from ${waitingCameras.join(', ')}`
  ].filter(Boolean).join('. ');
}
