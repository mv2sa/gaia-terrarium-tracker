'use strict';

const { JSDOM } = require('jsdom');
const { createAuthService } = require('../lib/services/auth');
const { createInvitationService } = require('../lib/services/invitations');
const Database = require('better-sqlite3');

const reply = (data, status = 200) => ({ ok: status < 400, status, json: async () => data });
const settle = () => new Promise(resolve => setImmediate(resolve));
let window;
afterEach(() => { window?.close(); window = null; });

async function page(method, { configured = true, activation = false, hash = '', status, fetch = jest.fn() } = {}) {
  const service = createAuthService({
    localAuthRuntime: { service: { configured: () => configured } }, localAuthEnabled: () => true,
    env: { AUTH_V2_ENABLED: '1', AUTH_V2_INVITED_ACTIVATION: activation ? '1' : '0' }
  });
  let html;
  service[method]({}, { setHeader() {}, type() { return this; }, send(body) { html = body; } });
  const statusFetch = jest.fn().mockResolvedValue(status ?? reply({ configured, authenticated: false }));
  const dom = new JSDOM(html, {
    url: `https://fixture.invalid/${hash}`, runScripts: 'dangerously',
    beforeParse(target) {
      target.fetch = (url, opts) => url === '/api/auth/status' ? statusFetch(url, opts) : fetch(url, opts);
    }
  });
  window = dom.window;
  await settle();
  const byId = id => window.document.getElementById(id);
  const form = window.document.querySelector('form');
  const submit = async fields => {
    for (const [key, value] of Object.entries(fields)) byId(key).value = value;
    form.dispatchEvent(new window.Event('submit', { cancelable: true }));
    await settle();
  };
  return { byId, form, fetch, submit, statusFetch, error: byId('auth-error'), success: byId('auth-success') };
}

const pair = { password: 'sample password', confirmPassword: 'sample password' };
const login = { email: 'keeper', password: 'sample password' };

test('an unavailable first render does not claim the installation needs an admin', async () => {
  const configured = () => { throw new Error('fixture storage unavailable'); };
  const service = createAuthService({ localAuthRuntime: { service: { configured } } });
  const send = jest.fn();
  service.renderLocalAuthPage({}, { setHeader() {}, type() { return this; }, send });
  expect(send.mock.calls[0][0]).toContain('id="setup-token-field" hidden');
});

test('a failed recovery status read stays local and a recheck never submits the form', async () => {
  const { submit, statusFetch, byId, fetch } = await page('renderLocalAuthRecoveryPage', { status: reply({}, 503) });
  await submit({ setupToken: 'synthetic', identifier: 'keeper', ...pair });
  expect(byId('submit').hidden).toBe(true);
  statusFetch.mockResolvedValue(reply({ configured: true, authenticated: false }));
  byId('auth-recheck').click();
  await settle();
  expect(byId('submit').disabled).toBe(false);
  expect(byId('identifier').value).toBe('keeper');
  expect(fetch).not.toHaveBeenCalled();
});

test.each([reply({}, 503), reply({ configured: null }), reply({ configured: false }, 503)])('unverified status never switches login to setup; recheck preserves input', async status => {
  const { byId, submit, error, statusFetch, fetch } = await page('renderLocalAuthPage', { status });
  expect(byId('setup-token-field').hidden).toBe(true);
  expect(error.textContent).toMatch(/check/i);
  await submit(login);
  expect(fetch).not.toHaveBeenCalled();
  statusFetch.mockResolvedValue(reply({ configured: true, authenticated: false }));
  byId('auth-recheck').click();
  await settle();
  expect(byId('email').value).toBe('keeper');
  expect(byId('submit').textContent).toBe('Sign in');
  expect(byId('submit').disabled).toBe(false);
  expect(byId('mode-copy').hidden).toBe(true);
  expect(byId('password-rule').hidden).toBe(true);
  expect(fetch).not.toHaveBeenCalled();
});

test('setup marks all local errors, focuses the first and accepts corrected input without consuming attempts', async () => {
  const { byId, submit, fetch } = await page('renderLocalAuthPage', { configured: false });
  await submit({});
  expect(window.document.activeElement).toBe(byId('setupToken'));
  expect(window.document.querySelectorAll('[aria-invalid=true]')).toHaveLength(5);
  expect(byId('password-rule').hidden).toBe(false);
  for (const username of ['a', 'ab', 'bad name', '_name', 'x'.repeat(121), 'user!']) {
    await submit({ setupToken: 'synthetic', username, email: 'a@b', password: 'short', confirmPassword: 'x' });
    expect(window.document.activeElement).toBe(byId('username'));
    expect(window.document.querySelectorAll('[aria-invalid=true]')).toHaveLength(4);
  }
  expect(fetch).not.toHaveBeenCalled();
  fetch.mockResolvedValue(reply({ error: 'Invalid setup token.' }, 401));
  await submit({ username: ' Keeper_1 ', email: 'keeper@example.test', ...pair });
  expect(fetch).toHaveBeenCalledTimes(1);
  expect(fetch.mock.calls[0][0]).toBe('/api/auth/setup');
  expect(JSON.parse(fetch.mock.calls[0][1].body)).toMatchObject({ username: 'Keeper_1', ...pair });
  expect(window.document.querySelectorAll('[aria-invalid=true]')).toHaveLength(0);
});

test('a stalled sign-in blocks duplicate requests, times out and restores a usable generic retry', async () => {
  const { byId, submit, error, fetch } = await page('renderLocalAuthPage');
  const clock = jest.spyOn(window, 'setTimeout');
  fetch.mockImplementationOnce((_url, { signal }) => new Promise((_resolve, reject) => {
    signal.addEventListener('abort', () => reject(new Error('private transport error')));
  }));
  await submit(login);
  expect(byId('submit').getAttribute('aria-busy')).toBe('true');
  await submit(login);
  expect(fetch).toHaveBeenCalledTimes(1);
  const timer = clock.mock.calls.find(([, delay]) => delay > 0 && delay <= 30000);
  timer[0]();
  await settle();
  expect(error.textContent).toMatch(/try again/i);
  expect(error.textContent).not.toContain('private');
  expect(byId('submit').disabled).toBe(false);
  fetch.mockResolvedValue(reply({}));
  await submit(login);
  expect(fetch).toHaveBeenCalledTimes(2);
  expect(error.textContent).toMatch(/try again/i);
});

test('an offline, unavailable or malformed reset response never claims delivery', async () => {
  const { submit, form, fetch, error, success, byId } = await page('renderPasswordResetRequestPage');
  fetch.mockRejectedValueOnce(new Error('offline')).mockResolvedValueOnce(reply({}, 503))
    .mockResolvedValueOnce(reply({})).mockResolvedValueOnce(reply({ requested: true }));
  for (let i = 0; i < 3; i++) {
    await submit({ identifier: 'keeper' });
    expect(form.hidden).toBe(false);
    expect(success.textContent).toBe('');
    expect(error.textContent).toMatch(/try again/i);
    expect(byId('submit').disabled).toBe(false);
  }
  await submit({ identifier: 'keeper' });
  expect(form.hidden).toBe(true);
  expect(success.textContent).toMatch(/if .*email/i);
  expect(success.textContent).not.toMatch(/has been sent/i);
});

test('reset links are stripped, expired links offer a new request, and invalid receipts are not success', async () => {
  const { submit, form, fetch, success } = await page('renderPasswordResetPage', { hash: '#token=synthetic' });
  expect(window.location.hash).toBe('');
  fetch.mockResolvedValueOnce(reply({})).mockResolvedValueOnce(reply({ code: 'INVALID_RESET' }, 400));
  await submit(pair);
  expect(success.textContent).toBe('');
  await submit(pair);
  expect(form.hidden).toBe(true);
  expect(window.document.querySelector('a[href="/reset-request"]').closest('[hidden]')).toBeNull();
});

test.each(['request', 'complete'])('a reset %s storage error leaves the real form available without a definitive receipt', async action => {
  const express = require('express');
  const request = require('supertest');
  const app = express();
  const fail = jest.fn(() => { throw new Error('synthetic storage failure'); });
  app.use(express.json());
  app.use(require('../routes/auth').createAuthRouter({ localAuthEnabled: () => true, logger: { error: jest.fn() },
    renderLocalAuthPage: jest.fn(), renderLocalAuthRecoveryPage: jest.fn(),
    renderPasswordResetPage: jest.fn(), renderPasswordResetRequestPage: jest.fn(),
    getLocalAuthService: () => ({ requestPasswordReset: fail, completePasswordReset: fail }) }));
  const delivered = Promise.withResolvers();
  const fetch = async (url, opts) => {
    const result = await request(app).post(url).send(JSON.parse(opts.body));
    delivered.resolve();
    return reply(result.body, result.status);
  };
  const complete = action === 'complete';
  const f = await page(complete ? 'renderPasswordResetPage' : 'renderPasswordResetRequestPage', { fetch, hash: '#token=synthetic' });
  await f.submit(complete ? pair : { identifier: 'sample' });
  await delivered.promise;
  await settle();
  expect(fail).toHaveBeenCalledTimes(1);
  expect(f.form.hidden).toBe(false);
  expect(f.byId('submit').disabled).toBe(false);
  expect(f.success.textContent).toBe('');
  expect(f.error.textContent).toMatch(complete ? /signing in with the new password/i : /confirm the request/i);
  expect(f.error.textContent).not.toMatch(/expired|synthetic storage/i);
});

test('a missing reset fragment offers another link and no password form', async () => {
  const { form } = await page('renderPasswordResetPage');
  expect(form.hidden).toBe(true);
  expect(window.document.activeElement.getAttribute('href')).toBe('/reset-request');
});

test('a declined invitation never suggests that activation succeeded', async () => {
  const { submit, fetch, error, success } = await page('renderInvitationAcceptPage', { hash: '#token=synthetic', activation: true });
  fetch.mockResolvedValueOnce(reply({}, 400));
  await submit(pair);
  expect(error.textContent).toMatch(/latest invitation/);
  expect(success.textContent).toBe('');
});

test('recovery explains retained passkeys and requires confirmation of the password change', async () => {
  const { submit, form, fetch, success } = await page('renderLocalAuthRecoveryPage');
  expect(window.document.querySelector('main').textContent).toMatch(/passkeys.*remain/i);
  fetch.mockResolvedValueOnce(reply({})).mockResolvedValueOnce(reply({ success: true, cleanupPending: true }));
  await submit({ setupToken: 'synthetic', identifier: 'keeper', ...pair });
  expect(form.hidden).toBe(false);
  expect(success.textContent).toBe('');
  await submit({});
  expect(success.textContent).toMatch(/cleanup/i);
});

test.each([false, true])('invitation activation follows the installed capability (%s) and strips the fragment', async activation => {
  const { form, submit, fetch, success } = await page('renderInvitationAcceptPage', { activation, hash: '#token=synthetic' });
  expect(window.location.hash).toBe('');
  expect(form.hidden).toBe(!activation);
  fetch.mockResolvedValueOnce(reply({ activated: true }, 201));
  await submit(pair);
  expect(fetch).toHaveBeenCalledTimes(activation ? 1 : 0);
  if (activation) expect(success.textContent).toMatch(/activated/i);
  else expect(window.document.getElementById('auth-explanation').textContent).toMatch(/owner/i);
});

test.each([false, true])('invitation receipt and delivery distinguish activation availability (%s) from queued delivery', activationAvailable => {
  const db = new Database(':memory:');
  const deliveryHook = jest.fn(() => 'queued');
  const invitations = createInvitationService({
    db, authV2Enabled: true, localAuthEnabled: () => true, deliveryHook,
    ...(activationAvailable ? { activateLocalInvitedAccount: jest.fn(), findLocalInvitedAccountBinding: jest.fn() } : {})
  });
  try {
    const result = invitations.issue({ actorId: 'owner-a', actorRole: 'owner', role: 'keeper', email: 'invited@example.test' });
    expect(result.body).toMatchObject({ status: 'queued', activationAvailable });
    expect(result.body).not.toHaveProperty('token');
    expect(deliveryHook).toHaveBeenCalledWith(expect.objectContaining({ activationAvailable }));
    expect(invitations.activate({}).body.code).toBe(activationAvailable
      ? 'PASSWORD_CONFIRMATION_MISMATCH' : 'INVITATION_ACTIVATION_UNAVAILABLE');
  } finally { db.close(); }
});

test('an activation-only mail hook never queues an unusable invitation', () => {
  const db = new Database(':memory:');
  const deliveryHook = { requiresActivation: true, request: jest.fn(() => 'queued') };
  const invitations = createInvitationService({ db, authV2Enabled: true, deliveryHook });
  try {
    const input = { actorId: 'owner-a', actorRole: 'owner', role: 'keeper', email: 'invited@example.test' };
    expect(invitations.issue(input)).toMatchObject({ status: 503, body: { code: 'INVITATION_ACTIVATION_UNAVAILABLE',
      error: expect.stringContaining('Issue a new invitation') } });
    expect(deliveryHook.request).not.toHaveBeenCalled();
    expect(invitations.list()).toEqual([]);
    const enabled = createInvitationService({ db, authV2Enabled: true, deliveryHook,
      activateLocalInvitedAccount: jest.fn(), findLocalInvitedAccountBinding: jest.fn() });
    expect(enabled.issue(input)).toMatchObject({ status: 201, body: { status: 'queued', activationAvailable: true } });
    expect(deliveryHook.request).toHaveBeenCalledTimes(1);
  } finally { db.close(); }
});
