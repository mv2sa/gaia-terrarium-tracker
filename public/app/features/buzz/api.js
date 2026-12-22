import { pushAccessDenied } from './push-status.js';

const date = value => Number.isFinite(value) && Number.isFinite(new Date(value).getTime());
const string = value => typeof value === 'string' && value.length > 0;
const source = item => item && string(item.terrarium) && string(item.label);
const REQUEST_TIMEOUT_MS = 10000;

const COVERAGE_STATES = ['available', 'partial', 'unknown', 'unconfigured'];

function validEpisode(ep) {
  return ep && [ep.id, ep.rule, ep.source].every(string)
    && ['hub', 'probe', 'history_delivery', 'camera'].includes(ep.kind)
    && Number.isSafeInteger(ep.revision) && date(ep.openedAt)
    && [ep.retiredAt, ep.reviewedAt, ep.recoveredAt].every(at => at == null || date(at))
    && Array.isArray(ep.affected) && ep.affected.every(source)
    && Array.isArray(ep.events) && ep.events.every(event => event && date(event.at) && string(event.text));
}

function validDomains(domains) {
  return !domains || (typeof domains === 'object' && !Array.isArray(domains)
    && ['sensors', 'historyDelivery', 'cameras'].every(key => COVERAGE_STATES.includes(domains[key])));
}

function validDomainReasons(reasons) {
  return reasons == null || (typeof reasons === 'object' && !Array.isArray(reasons)
    && Object.values(reasons).every(value => typeof value === 'string'));
}

function validSnapshot(snapshot) {
  return snapshot && typeof snapshot.monitoring === 'boolean' && string(snapshot.timezone)
    && COVERAGE_STATES.includes(snapshot.coverage)
    && (snapshot.coverageReason == null || typeof snapshot.coverageReason === 'string')
    && validDomains(snapshot.domains)
    && validDomainReasons(snapshot.domainReasons)
    && (snapshot.checkedAt === null || date(snapshot.checkedAt))
    && Array.isArray(snapshot.episodes) && snapshot.episodes.every(validEpisode)
    && Array.isArray(snapshot.mutes) && snapshot.mutes.every(mute => mute && string(mute.rule) && string(mute.source) && date(mute.at))
    && (!snapshot.waiting || (Array.isArray(snapshot.waiting) && snapshot.waiting.every(source)))
    && (!snapshot.waitingCameras || (Array.isArray(snapshot.waitingCameras) && snapshot.waitingCameras.every(source)))
    && (!snapshot.assessedCameras || (Array.isArray(snapshot.assessedCameras) && snapshot.assessedCameras.every(string)));
}

export async function requestBuzz(model, path = '', body) {
  const lifetime = model.lifetime.signal;
  const controller = new AbortController();
  const abort = () => controller.abort();
  lifetime.addEventListener('abort', abort, { once: true });
  const started = Date.now();
  const timer = model.win.setTimeout(abort, REQUEST_TIMEOUT_MS);
  try {
    const options = { cache: 'no-store', signal: controller.signal, headers: { 'X-Gaia-Buzz-Account': encodeURIComponent(model.account) } };
    if (body) {
      options.method = 'POST';
      options.headers['Content-Type'] = 'application/json';
      options.body = JSON.stringify(body);
    }
    const response = await model.ctx.deps.fetch('/api/buzz' + path, options);
    if (!response.ok) {
      const detail = await response.json().catch(() => null);
      throw Object.assign(new Error('Monitoring request failed'), { status: response.status, code: detail?.code });
    }
    const snapshot = await response.json();
    if (snapshot?.accountId !== model.account) throw Object.assign(new Error('Account changed'), { status: 403 });
    // A sleeping browser can resolve the old fetch before it gets to run its timeout.
    const elapsed = Date.now() - started;
    const savedPause = path === '/monitoring' && body?.enabled === false && snapshot.monitoring === false && snapshot.historyUnavailable === true;
    if ((!savedPause && !validSnapshot(snapshot)) || (path === '/monitoring' && snapshot.monitoring !== body?.enabled) ||
        controller.signal.aborted || elapsed < 0 || elapsed > REQUEST_TIMEOUT_MS)
      throw new Error('Monitoring status unavailable');
    return snapshot;
  } finally {
    lifetime.removeEventListener('abort', abort);
    model.win.clearTimeout(timer);
  }
}

function validHashes(values) {
  return Array.isArray(values) && values.every(item => typeof item === 'string' && /^[a-f0-9]{64}$/.test(item));
}

function validPushStatus(payload) {
  return Boolean(
    payload &&
    (payload.publicKey === null || string(payload.publicKey)) &&
    Number.isSafeInteger(payload.subscriptionCount) && payload.subscriptionCount >= 0 &&
    Number.isSafeInteger(payload.maxPerUser) && payload.maxPerUser > 0 &&
    validHashes(payload.endpointHashes) && payload.endpointHashes.length === payload.subscriptionCount &&
    new Set(payload.endpointHashes).size === payload.subscriptionCount &&
    (payload.expiredEndpointHashes === undefined || validHashes(payload.expiredEndpointHashes))
  );
}

export async function requestBuzzPush(model, path = '', { method = 'GET', body, settle, endpointHash, publicKey } = {}) {
  const lifetime = model.lifetime.signal;
  const account = model.account;
  const controller = new AbortController();
  const abort = () => controller.abort();
  lifetime.addEventListener('abort', abort, { once: true });
  const started = Date.now();
  const timer = model.win.setTimeout(abort, REQUEST_TIMEOUT_MS);
  const headers = { 'X-Gaia-Buzz-Account': encodeURIComponent(account) };
  const current = () => !controller.signal.aborted && !lifetime.aborted && account === model.account &&
    Date.now() >= started && Date.now() - started < REQUEST_TIMEOUT_MS;
  let preparedFrom;
  async function send(suffix, verb, payload, ticket) {
    const options = { method: verb, cache: 'no-store', signal: controller.signal, headers: { ...headers } };
    if (verb === 'GET') options.headers['X-Gaia-Buzz-Delivery'] = settle ? '0' : '1';
    if (suffix === '/intent' && !settle) {
      // The enrollment preflight may itself be delayed. Do not silently move
      // the keeper's original choice to the state seen by a later read.
      const scope = path === '/subscriptions' ? 'all' : 'browser';
      const choice = model.choices?.[scope];
      const revision = choice ? choice.revision : model.revision;
      preparedFrom = revision;
      if (choice) delete model.choices[scope];
      if (choice && !revision) throw new Error('Refresh before changing Web Push');
      if (revision) options.headers['X-Gaia-Buzz-Revision'] = revision;
    }
    if (ticket) options.headers['X-Gaia-Buzz-Ticket'] = ticket;
    if (payload !== undefined) {
      options.headers['Content-Type'] = 'application/json';
      options.body = JSON.stringify(payload);
    }
    const response = await model.ctx.deps.fetch('/api/buzz/push' + suffix, options);
    const revision = response.headers?.get('X-Gaia-Buzz-Revision');
    if (!response.ok) {
      const detail = await response.json().catch(() => null);
      if (!current()) throw new Error('Push status unavailable');
      const failure = { status: response.status, code: detail?.code };
      if (revision && !pushAccessDenied(failure)) {
        model.revision = revision;
        failure.writeRevision = revision;
      }
      throw Object.assign(new Error('Push request failed'), failure);
    }
    const data = await response.json();
    if (data?.accountId !== account) throw Object.assign(new Error('Account changed'), { status: 403 });
    if (!current()) throw new Error('Push status unavailable');
    if (revision) model.revision = revision;
    return revision ? { ...data, writeRevision: revision } : data;
  }
  let ticket;
  try {
    if (!current()) throw new Error('Push status unavailable');
    if ((settle || method !== 'GET') && !model.canWrite(account, path)) throw new Error('Push change unavailable');
    if (settle) {
      if (method !== 'GET' || path) throw new Error('Settlement requires a status read');
      const result = await send('/intent', 'POST', { operation: 'settle' }, settle);
      if (!current() || result.settled !== true) throw new Error('Push status unavailable');
    }
    if (method !== 'GET') {
      // A lost preparation reply cannot result in a binding change. Only the
      // verified account may use the returned ticket, exactly once.
      const endpoint = path === '/subscribe' ? body?.endpoint : undefined;
      const intent = await send('/intent', 'POST', { operation: path.slice(1), endpointHash, publicKey, endpoint,
        keys: path === '/subscribe' ? body?.keys : undefined,
        ...(body?.reuse === true ? { reuse: true } : {}) });
      if (!current() || !string(intent.ticket) || !model.canWrite(account, path)) throw new Error('Push status unavailable');
      ticket = intent.ticket;
    }
    // Legacy writers reject query fields. They must not apply a delayed change
    // after rollback merely because they do not understand the ticket header.
    const data = await send(ticket ? `${path}?writeProtocol=1` : path, method, body, ticket);
    if (!validPushStatus(data)) throw new Error('Push status unavailable');
    if (method === 'GET' && (data.writePending || data.writeProtocol !== 1)) {
      // Only the display path may use this evidence. Never accept it as a
      // settled receipt, admission for another write, or proof of removal.
      const code = data.writePending ? 'BUZZ_PUSH_PENDING' : 'BUZZ_PUSH_READ_ONLY';
      throw Object.assign(new Error('Push status unavailable'), { code, delivery: settle ? undefined : data });
    }
    return data;
  } catch (error) {
    const accessDenied = pushAccessDenied(error);
    if (accessDenied && current()) {
      model.revision = undefined;
      // An open confirmation cannot borrow a later re-enable observation.
      if (model.choices) model.choices = { browser: {}, all: {} };
    }
    if (path === '/subscribe' && body?.reuse && error?.status === 409 && error.code === 'BUZZ_PUSH_EXPIRED' && current()) {
      // Reuse is checked before admission. Its one replacement is part of the
      // original gesture, never a later status poll during browser cleanup.
      model.choices ??= {};
      model.choices.browser = { revision: preparedFrom };
      if (!ticket && preparedFrom) throw error;
    }
    if (!ticket && path === '/subscribe' && error?.status === 409 && error.code === 'BUZZ_PUSH_LIMIT' && current()) throw error;
    if (method !== 'GET' && !ticket) throw Object.assign(new Error('No push change sent'), { code: 'BUZZ_PUSH_NOT_SENT', accessDenied });
    if (ticket) throw Object.assign(new Error('Push change interrupted'), { status: error?.status, code: error?.code, ticket });
    throw error;
  } finally {
    lifetime.removeEventListener('abort', abort);
    model.win.clearTimeout(timer);
  }
}
