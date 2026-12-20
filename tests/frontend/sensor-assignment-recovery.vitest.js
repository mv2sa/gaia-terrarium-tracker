import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { appState } from '../../public/app/app-state.js';
import { init, loadSensorAssignment, setupSensorAssignment } from '../../public/app/features/settings/sensors.js';
import { init as initSettings, isSettingsFormDirty, confirmDiscardSettingsChanges } from '../../public/app/features/settings/state.js';
import { crossNodeController, sensorsState } from '../../public/app/features/settings/sensors/state.js';

const headers = { 'X-Sensor-Logical-Series': 'available', 'X-Sensor-Assignment-Controls': 'enabled' };
const reply = (data, status = 200) => new Response(JSON.stringify(data), { status, headers });
const action = name => document.querySelector(`[data-assignment-action="${name}"]`);
const field = name => document.querySelector(`[data-assignment-role="${name}"]`);
const retry = () => document.querySelector('[data-canary-action="retry-projection"]');
const dirty = () => isSettingsFormDirty('sensorAssignment');
const first = { channel: 0, terrarium: 'canopy', label: 'A' };
const second = { channel: 2, terrarium: 'floor', label: 'B' };
const heater = { channel: 0, terrarium: 'ambient', label: 'heater' };
const scope = { ...first, seriesId: 'series-A' };
let source, destination, maps, series, api, confirm, toast;

function change(select, value) {
  select.value = String(value);
  select.dispatchEvent(new Event('change', { bubbles: true }));
}

function changeChannel(channel) {
  change(document.querySelector('[data-assignment-field="channel"]'), channel);
}

async function loadFleet() {
  maps.push(destination);
  await loadSensorAssignment();
  const select = document.querySelector('#sensor-canary-node');
  const option = Array.from(select.options).find(item => sensorsState.summary.nodeId(item.value) === source.node_id);
  change(select, option.value);
  return crossNodeController();
}

beforeEach(() => {
  document.body.innerHTML = '<div id="sensor-assignment-section"><div id="sensor-assignment-body"></div><div id="sensor-assignment-actions"></div></div>';
  appState.demoModeActive = false;
  appState.activeTerrarium = 'canopy';
  appState.terrariumsRegistry = [{ id: 'canopy', name: 'Canopy' }, { id: 'floor', name: 'Floor' }];
  source = { node_id: 'north', node_version: 'a'.repeat(64), probes: [first], unresolved_operation: null };
  destination = { node_id: 'south', node_version: 'b'.repeat(64), probes: [heater], unresolved_operation: null };
  maps = [source];
  series = [first, second].map(p => ({ series_id: `series-${p.label}`, recorded_label: p.label, terrarium_id: p.terrarium,
    name: `Probe ${p.label}`, purpose: 'Air', status: 'active', name_version: 1 }));
  api = {
    fetchMap: vi.fn(async () => reply(maps)),
    fetchOperation: vi.fn(async operation_id => reply({ operation_id, node_id: source.node_id, phase: 'committed' })),
    fetchRegistry: vi.fn(async () => reply({ scope: 'real', terrariums: appState.terrariumsRegistry })),
    fetchScan: vi.fn(async () => reply({ channels: [] })),
    fetchLogicalSeries: vi.fn(async () => reply({ contract_version: 'sensor-logical-series-browser-v1', series })),
    saveMap: vi.fn(async () => reply({ result: 'transition' })),
    moveDestination: vi.fn(async () => reply({ result: 'transition' }))
  };
  confirm = vi.fn().mockResolvedValue(true);
  toast = vi.fn();
  const ctx = { deps: { escapeHtml: String, showToast: toast, showConfirmDialog: confirm, sensorAssignmentApi: api }, actions: {} };
  init(ctx); initSettings(ctx); setupSensorAssignment();
});

afterEach(() => { sensorsState.crossNode?.reset(); sessionStorage.clear(); });

it.each([
  ['assign', 'assignSeries', false], ['rename', 'renameSeries', false], ['reassign', 'reassignSeries', false],
  ['assign', 'assignSeries', true], ['rename', 'renameSeries', true], ['reassign', 'reassignSeries', true]
])('%s retries %s exactly once after 503 (Back and review: %s)', async (kind, method, editAgain) => {
  api[method] = vi.fn().mockResolvedValueOnce(reply({ error: 'Unavailable now' }, 503))
    .mockResolvedValueOnce(reply({ result: 'transition', name: 'New name' }));
  await loadSensorAssignment();
  action(kind === 'assign' ? 'assign-probe' : kind).click();
  field('logical-name').value = 'New name';
  if (kind !== 'rename') {
    field('logical-terrarium').value = 'floor';
    field('logical-purpose').value = 'Floor air';
    field('logical-channel').value = '4';
  }
  action(`${kind}-review`).click();
  action(`${kind}-confirm`).click();
  await vi.waitFor(() => expect(document.body.textContent).toContain('Unavailable now'));
  expect(api[method]).toHaveBeenCalledTimes(1);
  if (editAgain) {
    action('logical-back').click();
    action(`${kind}-review`).click();
  }
  expect(document.body.textContent).toContain('New name');
  const button = action(`${kind}-confirm`);
  button.click(); button.click();
  await vi.waitFor(() => expect(action('manage-toggle')).not.toBeNull());
  expect(api[method]).toHaveBeenCalledTimes(2);
  const [original, retried] = api[method].mock.calls.map(args => args.at(-1));
  expect(retried).toEqual({ ...original, operation_id: expect.any(String) });
  expect(toast).toHaveBeenCalledWith(expect.any(String), 'success');
});

it.each(['source', 'other destination row', 'duplicate destination channel', 'series changed', 'destination replaced'])('does not remove on a failed move preflight: %s', async reason => {
  destination.probes.push(second);
  const controller = await loadFleet();
  expect(action('move-cross-node').disabled).toBe(false);
  if (reason === 'source') appState.terrariumsRegistry = [{ id: 'floor' }];
  if (reason === 'other destination row') destination.probes = [heater, { ...second, terrarium: 'orphan' }];
  if (reason === 'duplicate destination channel') destination.probes = [heater, { ...second, channel: 0 }];
  if (reason === 'series changed') series[0].series_id = 'different-series';
  if (reason === 'destination replaced') destination.node_version = 'e'.repeat(64);
  await controller.startMove(scope, source.node_id);
  expect(api.saveMap).not.toHaveBeenCalled();
  expect(api.moveDestination).not.toHaveBeenCalled();
});

function removeSource() {
  source.probes = [];
  source.node_version = 'c'.repeat(64);
  series[0].status = 'retired';
}

it.each(['removed', 'other row removed', 'failed read', 'wrong workspace'])('does not remove based on a cached registry: %s', async reason => {
  destination.probes.push(second);
  const controller = await loadFleet();
  const terrariums = appState.terrariumsRegistry.filter(t => t.id !== (reason === 'removed' ? 'canopy' : 'floor'));
  api.fetchRegistry.mockResolvedValueOnce(reply({ scope: reason === 'wrong workspace' ? 'demo' : 'real',
    terrariums: reason === 'wrong workspace' ? appState.terrariumsRegistry : terrariums }, reason === 'failed read' ? 503 : 200));
  await controller.startMove(scope, source.node_id);
  expect(api.saveMap).not.toHaveBeenCalled();
  expect(appState.terrariumsRegistry.map(t => t.id)).toEqual(['canopy', 'floor']);
  expect(toast).toHaveBeenCalledWith(expect.stringMatching(/destination|registry/i), 'error');
});

it('checks the live registry again after reviewing a destination without replacing the cached registry', async () => {
  api.saveMap.mockImplementation(async () => { removeSource(); return reply({ result: 'transition' }); });
  const controller = await loadFleet();
  await controller.startMove(scope, source.node_id);
  await controller.openDestinationReview();
  expect(action('crossnode-confirm-destination')).not.toBeNull();
  api.fetchRegistry.mockResolvedValueOnce(reply({ scope: 'real', terrariums: [{ id: 'floor' }] }));
  await controller.confirmDestinationAdd();
  expect(api.moveDestination).not.toHaveBeenCalled();
  expect(api.saveMap).toHaveBeenCalledOnce();
  expect(appState.terrariumsRegistry[0].id).toBe('canopy');
  expect(document.querySelector('[role="alert"]')).not.toBeNull();
});

it('reconnects a non-default reference zone to its original series after removal', async () => {
  const terrarium = 'room-east';
  appState.terrariumsRegistry.push({ id: terrarium, role: 'reference', name: 'East room' });
  source.probes = [{ ...first, terrarium }];
  series[0].terrarium_id = terrarium;
  api.saveMap.mockImplementation(async () => { removeSource(); return reply({ result: 'transition' }); });
  const controller = await loadFleet();
  await controller.startMove({ ...scope, terrarium }, source.node_id);
  expect(api.saveMap).toHaveBeenCalledOnce();
  const selector = field('crossnode-dest-terrarium');
  expect(selector.disabled).toBe(true);
  expect(selector.value).toBe(terrarium);
  expect(selector.selectedOptions[0].textContent).toContain('East room');
  await controller.openDestinationReview();
  expect(action('crossnode-confirm-destination')).not.toBeNull();
  expect(api.moveDestination).not.toHaveBeenCalled();
  await controller.confirmDestinationAdd();
  expect(api.moveDestination).toHaveBeenCalledWith(expect.objectContaining({
    node_id: 'south', channel: 1, terrarium, series_id: 'series-A', base_version: destination.node_version
  }));
  expect(api.saveMap).toHaveBeenCalledOnce();
});

it.each(['unknown', 'wrong node', 'wrong id', 'offline'])('requires proof of our own lost removal after Close and reload: %s', async reason => {
  api.saveMap.mockRejectedValueOnce(new Error('Lost'));
  api.fetchOperation.mockImplementation(async id => reply({ operation_id: reason === 'wrong id' ? 'another' : id,
    node_id: reason === 'wrong node' ? 'south' : 'north', phase: reason === 'unknown' ? 'unknown' : 'committed' }, reason === 'offline' ? 503 : 200));
  const controller = await loadFleet(); await controller.startMove(scope, source.node_id);
  const original = api.saveMap.mock.calls[0][0];
  await controller.close();
  expect(action('manage-toggle')).toBeNull();
  removeSource(); // a different keeper could have removed it
  await loadSensorAssignment({ admit: true }); await controller.checkNow();
  expect(api.fetchOperation).toHaveBeenCalledWith(original.operation_id);
  expect(field('crossnode-dest-node')).toBeNull(); expect(action('manage-toggle')).toBeNull();
  expect(document.body.textContent).toContain('Could not confirm source removal');
  api.fetchOperation.mockResolvedValueOnce(reply({ operation_id: original.operation_id, node_id: 'north', phase: 'committed' }));
  await controller.checkNow();
  expect(field('crossnode-dest-node').value).toBe('south'); expect(api.saveMap).toHaveBeenCalledOnce();
});

async function requestedMove(step) {
  const controller = await loadFleet();
  const connecting = step === 'connection';
  const node = connecting ? destination : source;
  if (connecting) api.saveMap.mockImplementation(async () => { removeSource(); return reply({ result: 'transition' }); });
  const send = connecting ? api.moveDestination : api.saveMap;
  send.mockImplementationOnce(async ({ operation_id }) => {
    node.unresolved_operation = { operation_id, phase: 'requested', blocked_code: null };
    api.fetchOperation.mockImplementation(async () => reply({ ...node.unresolved_operation, node_id: node.node_id }));
    if (connecting) throw new Error('Destination acknowledgement lost');
    return reply({ operation_id, result: 'transition' });
  });
  api.cancelOperation = vi.fn(async operation_id => {
    node.unresolved_operation = null;
    return reply({ operation_id, phase: 'cancelled' });
  });
  await controller.startMove(scope, source.node_id);
  if (connecting) { await controller.openDestinationReview(); await controller.confirmDestinationAdd(); }
  return { controller, connecting, node, id: send.mock.calls[0][0].operation_id };
}

it.each(['removal', 'connection'])('keeps only the requested %s cancellable through Close, reload, blocking and cancellation', async step => {
  const { controller, connecting, node, id } = await requestedMove(step);
  const check = () => {
    expect(document.body.textContent).toContain('requested');
    expect(action('crossnode-cancel').getAttribute('aria-label')).toContain(node.node_id);
    expect(action('crossnode-retry')).toBeNull();
  };
  check(); await controller.close(); check();
  await loadSensorAssignment({ admit: true }); check();
  node.unresolved_operation.blocked_code = 'NEEDS_RECOVERY';
  await controller.checkNow(); expect(action('crossnode-cancel')).toBeNull();
  expect(document.body.textContent).toContain('NEEDS_RECOVERY');
  Object.assign(node.unresolved_operation, { phase: 'published', blocked_code: null });
  await controller.checkNow(); expect(action('crossnode-cancel')).toBeNull();
  expect(document.body.textContent).toContain('published');
  node.unresolved_operation.phase = 'requested';
  await controller.checkNow(); check();
  const cancel = action('crossnode-cancel'); cancel.click(); cancel.click();
  await vi.waitFor(() => expect(document.getElementById('sensor-canary-node')).not.toBeNull());
  expect(api.cancelOperation).toHaveBeenCalledExactlyOnceWith(id);
  await loadSensorAssignment({ admit: true });
  expect(action('crossnode-check-now')).toBeNull();
  expect(api.saveMap).toHaveBeenCalledOnce(); expect(api.moveDestination).toHaveBeenCalledTimes(connecting ? 1 : 0);
  expect(toast).toHaveBeenCalledWith(expect.stringMatching(connecting ? /monitoring.*interrupted/i : /source assignment is unchanged/i),
    connecting ? 'warning' : 'success');
});

const failedChecks = ['503', 'redirect', 'network', 'malformed', 'status redirect', 'status 503', 'wrong node'];
it.each(['removal', 'connection'].flatMap(step => failedChecks.map(reason => [step, reason])))(
  'withdraws %s cancellation after %s until fresh confirmation, including Close', async (step, reason) => {
    const { controller, node, id } = await requestedMove(step);
    expect(action('crossnode-cancel')).not.toBeNull();
    const requested = node.unresolved_operation;
    const redirect = body => ({ ok: true, redirected: true, json: async () => body });
    if (reason === '503') api.fetchMap.mockResolvedValueOnce(reply({}, 503));
    else if (reason === 'redirect') api.fetchMap.mockResolvedValueOnce(redirect(maps));
    else if (reason === 'network') api.fetchMap.mockRejectedValueOnce(new Error('Interrupted'));
    else if (reason === 'malformed') api.fetchMap.mockResolvedValueOnce(reply({}));
    else {
      node.unresolved_operation = null;
      const status = { ...requested, node_id: node.node_id };
      if (reason === 'status redirect') api.fetchOperation.mockResolvedValueOnce(redirect(status));
      else if (reason === 'status 503') api.fetchOperation.mockResolvedValueOnce(reply({}, 503));
      else api.fetchOperation.mockResolvedValueOnce(reply({ ...status, node_id: 'other' }));
    }
    await controller.checkNow();
    expect(action('crossnode-cancel')).toBeNull();
    expect(document.body.textContent).not.toMatch(/requested|you can cancel/i);
    expect(document.body.textContent).toMatch(/could not check/i);
    action('crossnode-check-now').focus(); action('crossnode-close').focus();
    expect(document.querySelector('button[aria-invalid="true"]')).toBeNull();
    await controller.close();
    expect(action('crossnode-cancel')).toBeNull(); expect(action('crossnode-retry')).toBeNull();
    await controller.cancel(id); expect(api.cancelOperation).not.toHaveBeenCalled();
    node.unresolved_operation = { ...requested, phase: 'published' };
    await controller.checkNow();
    expect(document.body.textContent).toContain('published'); expect(action('crossnode-cancel')).toBeNull();
    expect(api.saveMap).toHaveBeenCalledOnce(); expect(api.moveDestination).toHaveBeenCalledTimes(step === 'connection' ? 1 : 0);
  });

it.each(['removal', 'connection'])('rejects a redirected %s reload and ignores a late requested response after Close', async step => {
  const { controller, id } = await requestedMove(step);
  api.fetchMap.mockResolvedValueOnce({ ok: true, redirected: true, json: async () => maps });
  await loadSensorAssignment({ admit: true });
  expect(action('crossnode-cancel')).toBeNull(); expect(action('crossnode-check-now')).not.toBeNull();
  await controller.checkNow(); expect(action('crossnode-cancel')).not.toBeNull();
  let release;
  api.fetchMap.mockReturnValueOnce(new Promise(resolve => { release = resolve; }));
  const checking = controller.checkNow();
  await controller.close(); release(reply(maps)); await checking;
  expect(action('crossnode-cancel')).toBeNull();
  await controller.cancel(id); expect(api.cancelOperation).not.toHaveBeenCalled();
  await controller.checkNow(); expect(action('crossnode-cancel')).not.toBeNull();
});

it.each(['lost reply', 'published', 'wrong receipt'])('checks the original operation after an uncertain cancellation: %s', async outcome => {
  const controller = await loadFleet();
  api.saveMap.mockImplementationOnce(async ({ operation_id }) => {
    source.unresolved_operation = { operation_id, phase: 'requested' };
    return reply({ operation_id, result: 'transition' });
  });
  api.cancelOperation = vi.fn(async operation_id => {
    if (outcome === 'published') {
      source.unresolved_operation.phase = 'published';
      return reply({ code: 'SENSOR_ASSIGNMENT_OPERATION_UNAVAILABLE' }, 409);
    }
    if (outcome === 'wrong receipt') return reply({ operation_id: 'elsewhere', phase: 'cancelled' });
    source.unresolved_operation = null;
    api.fetchOperation.mockResolvedValueOnce(reply({ operation_id, node_id: source.node_id, phase: 'cancelled' }));
    throw new Error('Lost');
  });
  await controller.startMove(scope, source.node_id);
  await controller.cancel('another-request'); expect(api.cancelOperation).not.toHaveBeenCalled();
  await controller.cancel(source.unresolved_operation.operation_id);
  expect(api.cancelOperation).toHaveBeenCalledOnce(); expect(api.saveMap).toHaveBeenCalledOnce();
  if (outcome === 'lost reply') expect(action('crossnode-check-now')).toBeNull();
  else expect(document.body.textContent).toContain(source.unresolved_operation.phase);
  expect(Boolean(action('crossnode-cancel'))).toBe(outcome === 'wrong receipt');
  expect(api.moveDestination).not.toHaveBeenCalled();
});

it.each(['removal', 'connection'])('explicit retry preserves the entire unknown %s request across reload', async step => {
  const controller = await loadFleet();
  const connecting = step === 'connection';
  const send = connecting ? api.moveDestination : api.saveMap;
  if (connecting) api.saveMap.mockImplementation(async () => { removeSource(); return reply({ result: 'transition' }); });
  send.mockImplementationOnce(async () => {
    api.fetchOperation.mockImplementation(async operation_id => reply({ operation_id, phase: 'unknown' }));
    throw new Error('Lost');
  });
  await controller.startMove(scope, 'north');
  if (connecting) { await controller.openDestinationReview(); await controller.confirmDestinationAdd(); }
  await loadSensorAssignment({ admit: true }); await controller.checkNow();
  expect(action('crossnode-retry')).not.toBeNull(); expect(send).toHaveBeenCalledOnce();
  send.mockImplementationOnce(async body => {
    if (!connecting) removeSource();
    api.fetchOperation.mockResolvedValueOnce(reply({ operation_id: body.operation_id, node_id: body.node_id, phase: 'committed' }));
    return reply({ result: 'transition', operation_id: body.operation_id });
  });
  await Promise.all([controller.retry(), controller.retry()]);
  expect(send).toHaveBeenCalledTimes(2); expect(send.mock.calls[1]).toEqual(send.mock.calls[0]);
  expect(action('crossnode-retry')).toBeNull();
});

it('reconciles a lost destination receipt after Close and reload, even if the map now contains the probe', async () => {
  api.saveMap.mockImplementation(async () => { removeSource(); return reply({ result: 'transition' }); });
  api.moveDestination.mockImplementation(async body => {
    destination.probes.push({ ...first, channel: body.channel });
    api.fetchOperation.mockImplementation(async operation_id => reply({ node_id: 'south', operation_id, phase: 'requested' }));
    throw new Error('Dropped');
  });
  const controller = await loadFleet(); await controller.startMove(scope, 'north');
  await controller.openDestinationReview(); await controller.confirmDestinationAdd();
  const original = api.moveDestination.mock.calls[0][0];
  expect(field('crossnode-dest-channel')).toBeNull(); await controller.close();
  await loadSensorAssignment({ admit: true }); await controller.checkNow();
  expect(api.fetchOperation).toHaveBeenCalledWith(original.operation_id);
  expect(document.body.textContent).toMatch(/destination.*confirmation/i);
  expect(document.body.textContent).not.toMatch(/already assigned/i);
  api.fetchOperation.mockResolvedValueOnce(reply({ node_id: 'south', operation_id: original.operation_id, phase: 'committed' }));
  await controller.checkNow();
  expect(api.saveMap).toHaveBeenCalledOnce(); expect(api.moveDestination).toHaveBeenCalledOnce();
  expect(toast).toHaveBeenCalledWith(expect.stringMatching(/new readings/), 'success');
});

it('recovers immediately from a committed removal whose acknowledgement was lost', async () => {
  api.saveMap.mockImplementation(async () => { removeSource(); throw new Error('Lost reply'); });
  const controller = await loadFleet();
  await controller.startMove(scope, source.node_id);
  expect(api.saveMap).toHaveBeenCalledTimes(1);
  expect(action('manage-toggle')).toBeNull();
  expect(field('crossnode-dest-node').value).toBe(destination.node_id);
  expect(field('crossnode-dest-label').value).toBe('Probe A');
  expect(document.body.textContent).toMatch(/monitoring may be interrupted/i);
  expect(api.moveDestination).not.toHaveBeenCalled();
});

it('keeps the uncertain operation separate from another pending request on the same source', async () => {
  api.saveMap.mockImplementation(async () => {
    source.unresolved_operation = { operation_id: 'unrelated', phase: 'requested' };
    throw new Error('Lost reply');
  });
  const controller = await loadFleet();
  await controller.startMove(scope, source.node_id);
  expect(document.body.textContent).toContain('Could not confirm source removal');
  expect(action('crossnode-cancel')).toBeNull();
  source.unresolved_operation.operation_id = api.saveMap.mock.calls[0][0].operation_id;
  await controller.checkNow();
  expect(document.body.textContent).toContain('Source removal saved');
  expect(field('crossnode-dest-node')).toBeNull();
  source.unresolved_operation = null;
  removeSource();
  await controller.checkNow();
  expect(field('crossnode-dest-node').value).toBe('south');
  expect(api.saveMap).toHaveBeenCalledTimes(1);
});

it.each(['orphan', 'reserved', 'stale', 'series changed'])('revalidates the complete destination on confirm: %s', async reason => {
  destination.probes.push(second);
  api.saveMap.mockImplementation(async () => { removeSource(); return reply({ result: 'transition' }); });
  const controller = await loadFleet();
  await controller.startMove(scope, source.node_id);
  expect(field('crossnode-dest-channel').value).toBe('1');
  await controller.openDestinationReview();
  expect(action('crossnode-confirm-destination')).not.toBeNull();
  if (reason === 'orphan') appState.terrariumsRegistry = [{ id: 'canopy' }];
  if (reason === 'reserved') destination.probes = [{ ...heater, channel: 1 }, second];
  if (reason === 'stale') destination.node_version = 'd'.repeat(64);
  if (reason === 'series changed') series[0].series_id = 'different-series';
  await controller.confirmDestinationAdd();
  expect(api.saveMap).toHaveBeenCalledTimes(1);
  expect(api.moveDestination).not.toHaveBeenCalled();
  expect(field('crossnode-dest-channel').value).toBe('1');
  expect(document.querySelector('[role="alert"]')).not.toBeNull();
});

it('reconciles lost removal acknowledgement and a failed read without reinstating the source or repeating removal', async () => {
  api.saveMap.mockImplementation(async () => {
    removeSource();
    api.fetchMap.mockResolvedValueOnce(reply({}, 503));
    throw new Error('Connection dropped');
  });
  const controller = await loadFleet();
  await controller.startMove(scope, source.node_id);
  expect(action('manage-toggle')).toBeNull();
  expect(document.body.textContent).toMatch(/could not confirm|not confirmed/i);
  expect(document.body.textContent).not.toContain('Source removal saved');
  expect(dirty()).toBe(true);
  await controller.checkNow();
  expect(field('crossnode-dest-node').value).toBe('south');
  expect(field('crossnode-dest-channel').value).toBe('1');
  await controller.openDestinationReview();
  await controller.confirmDestinationAdd();
  expect(api.saveMap).toHaveBeenCalledTimes(1);
  expect(api.moveDestination).toHaveBeenCalledTimes(1);
  expect(api.moveDestination).toHaveBeenCalledWith(expect.objectContaining({
    node_id: 'south', channel: 1, terrarium: 'canopy', series_id: 'series-A', base_version: destination.node_version
  }));
});

it.each(['disabled', 'bad'])('withdraws the source and destination actions on %s preflight capabilities', async controls => {
  const controller = await loadFleet();
  const changed = () => new Response(JSON.stringify(maps), { headers: { ...headers, 'X-Sensor-Assignment-Controls': controls } });
  api.fetchMap.mockResolvedValueOnce(changed());
  await controller.startMove(scope, 'north');
  expect(api.saveMap).not.toHaveBeenCalled(); expect(action('move-cross-node')).toBeNull();
  expect(action('reload-stale-map')).not.toBeNull();
  action('reload-stale-map').click(); await vi.waitFor(() => expect(action('move-cross-node')).not.toBeNull());
  api.saveMap.mockImplementation(async () => { removeSource(); return reply({ result: 'transition' }); });
  await controller.startMove(scope, 'north'); await controller.openDestinationReview();
  expect(action('crossnode-confirm-destination')).not.toBeNull();
  api.fetchMap.mockResolvedValueOnce(changed()); await controller.confirmDestinationAdd();
  expect(action('crossnode-confirm-destination')).toBeNull(); expect(action('crossnode-add-destination')).toBeNull();
  expect(api.moveDestination).not.toHaveBeenCalled();
  await controller.checkNow(); expect(field('crossnode-dest-node').value).toBe('south');
});

it.each(['disabled', 'bad'])('keeps stale edits behind a retry when fresh controls are %s', async controls => {
  await loadSensorAssignment(); action('change-connection').click(); changeChannel(4);
  api.saveMap.mockResolvedValueOnce(reply({ code: 'SENSOR_ASSIGNMENT_STALE_VERSION' }, 409));
  action('review-save').click(); await vi.waitFor(() => expect(action('confirm-save')).not.toBeNull());
  action('confirm-save').click(); await vi.waitFor(() => expect(action('reload-stale-map')).not.toBeNull());
  api.fetchMap.mockResolvedValueOnce(new Response(JSON.stringify(maps), { headers: { ...headers, 'X-Sensor-Assignment-Controls': controls } }));
  action('reload-stale-map').click(); await vi.waitFor(() => expect(document.body.textContent).toMatch(/controls|reload itself failed/i));
  expect(action('review-save')).toBeNull(); expect(action('manage-toggle')).toBeNull(); expect(dirty()).toBe(true);
  action('reload-stale-map').click(); await vi.waitFor(() => expect(action('review-save')).not.toBeNull());
  expect(document.querySelector('[data-assignment-field="channel"]').value).toBe('4');
});

it.each(['disabled', 'bad'])('a post-save reload respects %s controls', async controls => {
  await loadSensorAssignment(); action('change-connection').click(); changeChannel(4);
  action('review-save').click(); await vi.waitFor(() => expect(action('confirm-save')).not.toBeNull());
  api.fetchMap.mockResolvedValueOnce(new Response(JSON.stringify(maps), { headers: { ...headers, 'X-Sensor-Assignment-Controls': controls } }));
  action('confirm-save').click(); await vi.waitFor(() => expect(action('confirm-save')).toBeNull());
  expect(action('assign-probe')).toBeNull(); expect(action('change-connection')).toBeNull();
  if (controls === 'disabled') expect(sensorsState.assignmentCapabilities.assignmentControlsEnabled).toBe(false);
  else expect(retry()).not.toBeNull();
});

async function staleReload(next) {
  api.saveMap.mockResolvedValueOnce(reply({ code: 'SENSOR_ASSIGNMENT_STALE_VERSION' }, 409));
  action('review-save').click();
  await vi.waitFor(() => expect(action('confirm-save')).not.toBeNull());
  action('confirm-save').click();
  await vi.waitFor(() => expect(action('reload-stale-map')).not.toBeNull());
  source.probes = next;
  source.node_version = 'd'.repeat(64);
  action('reload-stale-map').click();
  await vi.waitFor(() => expect(action('review-save')).not.toBeNull());
}

it('rebases local removal of A and remote removal of B to an explicitly empty draft requiring remove-all confirmation', async () => {
  source.probes.push(second);
  await loadSensorAssignment();
  action('remove-row').click();
  await staleReload([first]);
  expect(document.querySelectorAll('.sensor-series-row')).toHaveLength(0);
  expect(sensorsState.summary.keyForSeries('series-B')).toBeNull();
  expect(dirty()).toBe(true);
  action('review-save').click();
  await vi.waitFor(() => expect(field('remove-all-confirm')).not.toBeNull());
  expect(action('confirm-save').disabled).toBe(true);
  field('remove-all-confirm').click();
  action('confirm-save').click();
  await vi.waitFor(() => expect(api.saveMap).toHaveBeenCalledTimes(2));
  expect(api.saveMap.mock.calls[1][0]).toMatchObject({ base_version: source.node_version, probes: [], confirm_remove_all: true });
});

it('uses the reloaded channel as the clean baseline before overlaying the draft', async () => {
  await loadSensorAssignment();
  action('change-connection').click();
  changeChannel(4);
  await staleReload([{ ...first, channel: 1 }]);
  expect(document.querySelector('[data-assignment-field="channel"]').value).toBe('4');
  expect(dirty()).toBe(true);
  changeChannel(0);
  expect(dirty()).toBe(true);
  confirm.mockResolvedValueOnce(false);
  expect(await confirmDiscardSettingsChanges({ dirtyKeys: ['sensorAssignment'] })).toBe(false);
  changeChannel(1);
  expect(dirty()).toBe(false);
});

it.each([200, 503])('a delayed detection response (%s) cannot unlock a failed post-save projection', async status => {
  let finish;
  api.fetchScan.mockReturnValueOnce(new Promise(resolve => { finish = resolve; }));
  await loadSensorAssignment();
  action('change-connection').click();
  changeChannel(4);
  action('review-save').click();
  await vi.waitFor(() => expect(action('confirm-save')).not.toBeNull());
  api.fetchMap.mockResolvedValueOnce(reply({}, 503));
  action('confirm-save').click();
  await vi.waitFor(() => expect(retry()).not.toBeNull());
  const original = retry();
  finish(reply({ channels: [{ channel: 0, detected: true }] }, status));
  await new Promise(resolve => queueMicrotask(resolve));
  await new Promise(resolve => queueMicrotask(resolve));
  expect(retry()).toBe(original);
  expect(document.querySelector('[data-assignment-action]')).toBeNull();
  source.probes = [{ ...first, channel: 4 }];
  retry().click();
  await vi.waitFor(() => expect(document.querySelector('.sensor-series-connection')?.textContent).toContain('channel 4'));
  expect(api.saveMap).toHaveBeenCalledTimes(1);
});
