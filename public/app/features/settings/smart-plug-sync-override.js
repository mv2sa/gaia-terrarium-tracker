const WATER_PRESETS = Object.freeze([
  { sec: 15, label: '15 sec' },
  { sec: 30, label: '30 sec' },
  { sec: 60, label: '1 min' },
  { sec: 120, label: '2 min' },
  { sec: 300, label: '5 min (max)' }
]);

const PUMP_ON_PRESETS = Object.freeze([
  { sec: 60, label: '1 min' },
  { sec: 300, label: '5 min' },
  { sec: 600, label: '10 min (max)' }
]);

const DEFAULT_PRESETS = Object.freeze([
  { sec: 300, label: '5 min' },
  { sec: 900, label: '15 min' },
  { sec: 1800, label: '30 min' },
  { sec: 3600, label: '60 min (max)' }
]);

export function maxOverrideDurationSec({ target, hardwareType = null, output }) {
  if (output === true) {
    if (hardwareType === 'mister' || hardwareType === 'fogger' || target === 'mist_king' || target === 'fogger') return 300;
    if (hardwareType === 'pump') return 600;
  }
  return 3600;
}

export function presetsForOverride({ target, hardwareType = null, output }) {
  const cap = maxOverrideDurationSec({ target, hardwareType, output });
  if (cap === 300) return WATER_PRESETS;
  if (cap === 600) return PUMP_ON_PRESETS;
  return DEFAULT_PRESETS;
}

export function formatCountdown(remainingMs) {
  if (typeof remainingMs !== 'number' || !Number.isFinite(remainingMs) || remainingMs <= 0) return 'Expiring…';
  const totalSec = Math.ceil(remainingMs / 1000);
  const mins = Math.floor(totalSec / 60);
  const secs = totalSec % 60;
  if (mins >= 60) {
    const hrs = Math.floor(mins / 60);
    const remMin = mins % 60;
    return `${hrs}h ${remMin}m`;
  }
  return mins > 0 ? `${mins}m ${String(secs).padStart(2, '0')}s` : `${secs}s`;
}

function formatExpiryClock(expiresAtMs, timezone) {
  try {
    return new Intl.DateTimeFormat(undefined, {
      ...(timezone ? { timeZone: timezone } : {}),
      hour: '2-digit',
      minute: '2-digit'
    }).format(new Date(expiresAtMs));
  } catch {
    return new Date(expiresAtMs).toISOString().slice(11, 16);
  }
}

export function overrideConfirmCopy({ plugLabel, targetLabel, target, hardwareType, output, durationSec, expiresAtMs, timezone }) {
  const actionWord = output ? 'ON' : 'OFF';
  const untilClock = formatExpiryClock(expiresAtMs, timezone);
  const mins = durationSec >= 60 && durationSec % 60 === 0 ? `${durationSec / 60} min` : `${durationSec} sec`;
  const parts = [
    `Temporarily switch ${plugLabel} (${targetLabel}) ${actionWord} for ${mins} (ends around ${untilClock}).`,
    output
      ? 'Gaia will verify the plug’s auto-off countdown. The countdown can end a few seconds early to allow for device communication.'
      : 'When resuming a steady ON plug or active daytime window, Shelly hardware countdown auto-resumes ON; on triggers or OFF windows, the plug stays safely OFF without auto-energizing.',
    'Dedicated test bulb only (physically separate from any enclosure).'
  ];
  if (hardwareType === 'heat') {
    parts.push('Heat safety: this plug switches mains power only. Verify your independent external thermostat and physical guards remain active.');
  } else if (output && (hardwareType === 'light' || hardwareType === 'uvb' || target === 'main_lights' || target === 'uvb_lights')) {
    parts.push('Photoperiod notice: turning lighting ON outside saved hours interrupts dark periods for residents.');
  }
  return {
    title: `Start temporary override ${actionWord}?`,
    confirmLabel: `Override ${actionWord}`,
    message: parts.join(' ')
  };
}

function buildActiveOverrideView(doc, binding, targetLabel, timezone, nowMs, stale) {
  const ov = binding.override;
  const wrap = Object.assign(doc.createElement('div'), { className: 'smart-plug-override-active' });
  wrap.dataset.state = ov.state === 'active' && binding.status === 'synced' && !ov.overdue && !stale ? 'active' : 'pending';

  const head = Object.assign(doc.createElement('div'), { className: 'smart-plug-override-head' });
  const badge = Object.assign(doc.createElement('strong'), {
    className: 'smart-plug-override-badge',
    textContent: `Manual override · ${ov.output ? 'On' : 'Off'}`
  });
  const countdown = Object.assign(doc.createElement('span'), {
    className: 'smart-plug-override-countdown',
    textContent: ov.overdue ? 'Deadline passed' : `${formatCountdown(ov.expiresAtMs - nowMs)} left (ends ${formatExpiryClock(ov.expiresAtMs, timezone)})`
  });
  if (!ov.overdue) countdown.dataset.plugOverrideCountdown = String(ov.expiresAtMs);
  head.append(badge, countdown);

  const meta = Object.assign(doc.createElement('p'), {
    className: 'smart-plug-override-meta',
    textContent: stale ? 'Override state unverified. Refresh plug status before relying on the countdown.'
      : ov.state === 'cancelling' ? 'Cancellation requested. Checking the plug before resuming the saved settings.'
        : ov.state === 'resuming' ? 'Saved settings are not yet verified. Gaia is checking the plug before clearing the override.'
        : ov.overdue ? 'Waiting for the plug to verify that saved settings have resumed.'
          : ov.state === 'active' && binding.status !== 'synced' ? 'Override state unverified. Check plug status.' : ov.state === 'pending'
      ? 'Applying temporary override on the plug…'
      : ov.hardwareTimerExpected
        ? ov.output
          ? 'Plug auto-off verified. Gaia checks when to resume the saved settings.'
          : 'Plug auto-resume verified. The relay is scheduled to switch On when the countdown ends.'
        : 'Software OFF hold active (no auto-turn-ON hardware timer); normal triggers resume at expiry.'
  });

  const cancelBtn = Object.assign(doc.createElement('button'), {
    type: 'button',
    className: 'btn secondary small',
    textContent: 'Cancel override & resume'
  });
  cancelBtn.dataset.plugOverrideCancel = '';
  cancelBtn.dataset.plugTarget = binding.target;
  cancelBtn.dataset.plugBindingId = binding.id;
  cancelBtn.dataset.plugOverrideId = ov.id;
  cancelBtn.setAttribute('aria-label', `Cancel temporary override for ${targetLabel}`);

  wrap.append(head, meta, cancelBtn);
  return wrap;
}

function syncDurationSelect(select, presets) {
  const key = presets.map(p => p.sec).join(',');
  if (select.dataset.presetKey === key) return;
  const doc = select.ownerDocument;
  const prev = select.value;
  select.replaceChildren(
    ...presets.map(p => Object.assign(doc.createElement('option'), { value: String(p.sec), textContent: p.label })),
    Object.assign(doc.createElement('option'), { value: 'custom', textContent: 'Custom seconds…' })
  );
  select.value = presets.some(p => String(p.sec) === prev) ? prev : String(presets[Math.min(1, presets.length - 1)].sec);
  select.dataset.presetKey = key;
}

function ensureOverrideControls(container, binding, targetLabel, hardwareType) {
  const doc = container.ownerDocument;
  let details = container.querySelector('[data-plug-override-disclosure]');
  if (!details) {
    details = Object.assign(doc.createElement('details'), { className: 'smart-plug-override-disclosure' });
    details.dataset.plugOverrideDisclosure = '';
    const summary = Object.assign(doc.createElement('summary'), { textContent: 'Temporary manual override' });
    const body = Object.assign(doc.createElement('div'), { className: 'smart-plug-override-form' });
    const actionWrap = Object.assign(doc.createElement('div'), { className: 'form-field-sm' });
    const actionId = `plug-ov-action-${binding.id}`;
    actionWrap.append(
      Object.assign(doc.createElement('label'), { htmlFor: actionId, className: 'form-label-sm', textContent: 'Action' }),
      Object.assign(doc.createElement('select'), { id: actionId, className: 'custom-select form-control-sm' })
    );
    actionWrap.querySelector('select').dataset.plugOverrideAction = '';
    actionWrap.querySelector('select').dataset.dirtyIgnore = 'true';
    actionWrap.querySelector('select').dataset.draftPolicy = 'ignore';

    const durWrap = Object.assign(doc.createElement('div'), { className: 'form-field-sm' });
    const durId = `plug-ov-dur-${binding.id}`;
    durWrap.append(
      Object.assign(doc.createElement('label'), { htmlFor: durId, className: 'form-label-sm', textContent: 'Duration' }),
      Object.assign(doc.createElement('select'), { id: durId, className: 'custom-select form-control-sm' })
    );
    durWrap.querySelector('select').dataset.plugOverrideDuration = '';
    durWrap.querySelector('select').dataset.dirtyIgnore = 'true';
    durWrap.querySelector('select').dataset.draftPolicy = 'ignore';

    const customWrap = Object.assign(doc.createElement('div'), { className: 'form-field-sm', hidden: true });
    customWrap.dataset.plugOverrideCustomWrap = '';
    const customId = `plug-ov-custom-${binding.id}`;
    const customInput = Object.assign(doc.createElement('input'), {
      id: customId, type: 'number', min: '10', max: '3600', step: '1', value: '300',
      className: 'form-control form-control-sm', inputMode: 'numeric'
    });
    customInput.dataset.plugOverrideCustom = '';
    customInput.dataset.dirtyIgnore = 'true';
    customInput.dataset.draftPolicy = 'ignore';
    customWrap.append(
      Object.assign(doc.createElement('label'), { htmlFor: customId, className: 'form-label-sm', textContent: 'Seconds (10–3600)' }),
      customInput
    );

    const startBtn = Object.assign(doc.createElement('button'), {
      type: 'button', className: 'btn secondary small', textContent: 'Start override'
    });
    startBtn.dataset.plugOverrideStart = '';

    const note = Object.assign(doc.createElement('p'), { className: 'smart-plug-override-error', hidden: true });
    note.dataset.plugOverrideError = '';
    note.setAttribute('role', 'alert');

    body.append(actionWrap, durWrap, customWrap, startBtn, note);
    details.append(summary, body);
    container.replaceChildren(details);
  }

  const actionSelect = details.querySelector('[data-plug-override-action]');
  const durSelect = details.querySelector('[data-plug-override-duration]');
  const customWrap = details.querySelector('[data-plug-override-custom-wrap]');
  const customInput = details.querySelector('[data-plug-override-custom]');
  const startBtn = details.querySelector('[data-plug-override-start]');

  const options = binding.kind === 'steady'
    ? [binding.desiredOutput ? { value: 'false', label: 'Pause Off (auto-resume On)' } : { value: 'true', label: 'Pulse On (auto-off)' }]
    : [{ value: 'true', label: 'Override On (auto-off)' }, { value: 'false', label: 'Override Off (temporary)' }];
  const actionKey = options.map(o => o.value).join(',');
  if (actionSelect.dataset.actionKey !== actionKey) {
    const prev = actionSelect.value;
    actionSelect.replaceChildren(...options.map(o => Object.assign(doc.createElement('option'), { value: o.value, textContent: o.label })));
    actionSelect.value = options.some(o => o.value === prev) ? prev : options[0].value;
    actionSelect.dataset.actionKey = actionKey;
  }

  const selectedOutput = actionSelect.value === 'true';
  const presets = presetsForOverride({ target: binding.target, hardwareType, output: selectedOutput });
  const maxSec = maxOverrideDurationSec({ target: binding.target, hardwareType, output: selectedOutput });
  syncDurationSelect(durSelect, presets);
  customWrap.hidden = durSelect.value !== 'custom';
  customInput.max = String(maxSec);
  const customLabel = customWrap.querySelector('label');
  if (customLabel) customLabel.textContent = `Seconds (10 to ${maxSec})`;

  startBtn.dataset.plugTarget = binding.target;
  startBtn.dataset.plugBindingId = binding.id;
  startBtn.dataset.plugHardwareType = hardwareType || '';
  startBtn.setAttribute('aria-label', `Start temporary override for ${targetLabel}`);
  return details;
}

export function renderOverridePanel(container, {
  binding, targetLabel, hardwareType = null, timezone = null,
  busy = false, stale = false, hasElectricalFault = false, errorText = '', nowMs = Date.now()
}) {
  if (!container) return;
  const doc = container.ownerDocument;
  const hadFocus = container.contains(doc.activeElement);
  if (!binding || binding.status === 'stop_pending') {
    container.hidden = true;
    container.replaceChildren();
    return;
  }
  container.hidden = false;

  if (binding.status === 'attention') {
    const notice = Object.assign(doc.createElement('div'), { className: 'smart-plug-override-blocked' });
    notice.append(
      Object.assign(doc.createElement('span'), { textContent: 'Manual override is blocked while this link needs attention.' })
    );
    const btn = Object.assign(doc.createElement('button'), {
      type: 'button', className: 'btn tertiary small', textContent: 'View recent faults'
    });
    btn.dataset.plugOpenAudit = binding.plugId;
    btn.setAttribute('aria-disabled', String(Boolean(busy)));
    notice.append(btn);
    container.replaceChildren(notice);
    if (hadFocus) btn.focus({ preventScroll: true });
    return;
  }

  if (binding.override) {
    const { id, output, state, expiresAtMs, hardwareTimerExpected, overdue } = binding.override;
    const key = JSON.stringify([binding.id, binding.status, id, output, state, expiresAtMs, hardwareTimerExpected, overdue, targetLabel, timezone, stale]);
    let active = container.firstElementChild;
    if (active?.dataset.overrideKey !== key) {
      active = buildActiveOverrideView(doc, binding, targetLabel, timezone, nowMs, stale);
      active.dataset.overrideKey = key;
      container.replaceChildren(active);
      if (hadFocus) active.querySelector('[data-plug-override-cancel]').focus({ preventScroll: true });
    }
    active.querySelector('[data-plug-override-cancel]').setAttribute('aria-disabled', String(Boolean(busy || stale || ['cancelling', 'resuming'].includes(state))));
    return;
  }

  const details = ensureOverrideControls(container, binding, targetLabel, hardwareType);
  if (hadFocus && !container.contains(doc.activeElement)) details.querySelector('summary').focus({ preventScroll: true });
  const actionSelect = details.querySelector('[data-plug-override-action]');
  const startBtn = details.querySelector('[data-plug-override-start]');
  const errEl = details.querySelector('[data-plug-override-error]');
  const faultBlocksOn = hasElectricalFault && actionSelect.value === 'true';
  startBtn.setAttribute('aria-disabled', String(Boolean(busy || stale || faultBlocksOn || binding.status !== 'synced')));
  const msg = faultBlocksOn
    ? 'Override ON is blocked while the plug reports an active electrical fault. Switch to Override Off or inspect the plug.'
    : errorText;
  errEl.textContent = msg || '';
  errEl.hidden = !msg;

  let auditJump = container.querySelector('[data-plug-open-audit]');
  if (hasElectricalFault && !auditJump) {
    auditJump = Object.assign(doc.createElement('button'), {
      type: 'button', className: 'btn tertiary small smart-plug-fault-link', textContent: 'View recent faults'
    });
    auditJump.dataset.plugOpenAudit = binding.plugId;
    container.append(auditJump);
  } else if (!hasElectricalFault && auditJump) {
    auditJump.remove();
  }
}

export function updateVisibleOverrideCountdowns(root, nowMs = Date.now()) {
  if (!root) return false;
  let active = false;
  for (const el of root.querySelectorAll('[data-plug-override-countdown]')) {
    const expiresAtMs = Number(el.dataset.plugOverrideCountdown);
    if (!Number.isFinite(expiresAtMs)) continue;
    active = true;
    const suffix = el.textContent.includes('(') ? el.textContent.slice(el.textContent.indexOf('(')) : '';
    const nextText = expiresAtMs <= nowMs ? 'Deadline passed; waiting for verification'
      : `${formatCountdown(expiresAtMs - nowMs)} left${suffix ? ` ${suffix}` : ''}`;
    if (el.textContent !== nextText) el.textContent = nextText;
  }
  return active;
}
