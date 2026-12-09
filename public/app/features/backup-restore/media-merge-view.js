import { requirePorts } from '../../core/ports.js';
import { formatBytes } from '../data-protection.js';
import { MAX_C14_PREVIEW_BYTES, parseC14MergePreview } from './media-merge-contract.js';

const bindings = new WeakMap();

const STATE_BANNERS = Object.freeze({
  ready: Object.freeze({
    badge: 'Ready to apply',
    tone: 'ok',
    copy: 'All staged camera frames passed verification with zero conflicts. Run the plan-bound offline CLI command below only after separate authorization.'
  }),
  resume: Object.freeze({
    badge: 'Resume in progress',
    tone: 'warning',
    copy: 'An interrupted merge journal matches this exact plan digest. Re-running the same plan-bound command resumes safely from the recorded journal.'
  }),
  conflicts: Object.freeze({
    badge: 'Blocked by conflicts',
    tone: 'error',
    copy: 'Merge cannot apply while target conflicts remain. Resolve conflicting entries without overwriting files, then generate a fresh preview.'
  }),
  completed: Object.freeze({
    badge: 'Already completed',
    tone: 'ok',
    copy: 'The merge journal records this exact plan as already completed. No further apply is needed.'
  }),
  'journal-mismatch': Object.freeze({
    badge: 'Journal mismatch',
    tone: 'error',
    copy: 'An existing merge journal is bound to a different plan digest. Inspect the interrupted merge before generating or running a new plan.'
  })
});

function node(d, tag, className, text) {
  const el = d.createElement(tag);
  if (className) el.className = className;
  if (text !== undefined) el.textContent = text;
  return el;
}

function buildInputControls(d) {
  const controls = node(d, 'div', 'c14-merge-controls');
  const fileGroup = node(d, 'div', 'form-group');
  const fileLabel = node(d, 'label', 'form-label', 'Merge preview JSON · maximum 2 MiB');
  fileLabel.htmlFor = 'c14-merge-file';
  const fileInput = node(d, 'input', 'custom-file-input');
  fileInput.type = 'file';
  fileInput.id = 'c14-merge-file';
  fileInput.accept = '.json,application/json';
  fileInput.dataset.dirtyIgnore = 'true';
  fileGroup.append(fileLabel, fileInput);

  const pasteDetails = node(d, 'details', 'backup-coverage-details c14-paste-disclosure');
  pasteDetails.appendChild(node(d, 'summary', '', 'Or paste merge-preview JSON directly'));
  const textGroup = node(d, 'div', 'form-group');
  const textLabel = node(d, 'label', 'form-label', 'Preview JSON output');
  textLabel.htmlFor = 'c14-merge-json';
  const textarea = node(d, 'textarea', 'form-control c14-merge-textarea');
  textarea.id = 'c14-merge-json';
  textarea.rows = 5;
  textarea.placeholder = 'Paste stdout from raw_camera_backup merge-preview --summary-only …';
  textarea.dataset.dirtyIgnore = 'true';
  textarea.dataset.preserveWhitespace = 'true';
  textGroup.append(textLabel, textarea);
  pasteDetails.appendChild(textGroup);

  const actions = node(d, 'div', 'c14-merge-actions');
  const reviewBtn = node(d, 'button', 'btn secondary', 'Review merge preview');
  reviewBtn.type = 'button';
  reviewBtn.id = 'btn-c14-merge-review';
  const clearBtn = node(d, 'button', 'btn tertiary', 'Clear');
  clearBtn.type = 'button';
  clearBtn.id = 'btn-c14-merge-clear';
  actions.append(reviewBtn, clearBtn);

  const error = node(d, 'p', 'restore-error-banner c14-merge-error');
  error.id = 'c14-merge-error';
  error.setAttribute('role', 'alert');
  error.setAttribute('aria-live', 'assertive');
  error.hidden = true;

  const status = node(d, 'p', 'section-desc c14-merge-status');
  status.id = 'c14-merge-status';
  status.setAttribute('role', 'status');
  status.setAttribute('aria-live', 'polite');
  status.hidden = true;

  const result = node(d, 'div', 'c14-merge-result');
  result.id = 'c14-merge-result';
  result.hidden = true;

  controls.append(fileGroup, pasteDetails, actions, error, status, result);
  return { controls, fileInput, pasteDetails, textarea, reviewBtn, clearBtn, error, status, result };
}

function buildSummaryCard(d, title, count, bytes, subnote) {
  const card = node(d, 'div', 'c14-summary-card');
  card.append(
    node(d, 'span', 'c14-summary-label', title),
    node(d, 'strong', 'c14-summary-count', count.toLocaleString()),
    node(d, 'span', 'c14-summary-bytes', formatBytes(bytes))
  );
  if (subnote) card.appendChild(node(d, 'small', 'c14-summary-note', subnote));
  return card;
}

function renderConflictsBlock(d, parsed) {
  const section = node(d, 'section', 'c14-conflicts-section');
  section.setAttribute('aria-label', 'Raw camera merge conflicts');
  section.appendChild(node(d, 'h5', '', `Conflicts (${parsed.summary.conflict_count.toLocaleString()})`));

  const reasonsGrid = node(d, 'div', 'c14-reason-grid');
  for (const [key, info] of Object.entries(parsed.conflictsByReason)) {
    if (info.count <= 0) continue;
    const card = node(d, 'div', 'c14-reason-card');
    card.dataset.reason = key;
    const head = node(d, 'div', 'c14-reason-head');
    head.append(
      node(d, 'strong', '', info.label),
      node(d, 'span', 'setup-check-badge error', info.count.toLocaleString())
    );
    card.append(head, node(d, 'p', 'section-desc', info.explanation));
    reasonsGrid.appendChild(card);
  }
  section.appendChild(reasonsGrid);

  if (parsed.conflicts.length) {
    if (parsed.summary.conflict_count > parsed.conflicts.length) {
      section.appendChild(node(d, 'p', 'section-desc',
        `Showing first ${parsed.conflicts.length} of ${parsed.summary.conflict_count.toLocaleString()} conflicting paths.`));
    }
    const list = node(d, 'ul', 'c14-conflict-list');
    for (const item of parsed.conflicts) {
      const li = node(d, 'li', 'c14-conflict-item');
      const head = node(d, 'div', 'c14-conflict-item-head');
      head.append(
        node(d, 'code', '', item.path),
        node(d, 'span', 'setup-check-badge warning', parsed.conflictsByReason[item.reason]?.label || item.reason)
      );
      const parts = [`Staged: ${formatBytes(item.staged_size)}`];
      if (item.target_size !== null) parts.push(`Target: ${formatBytes(item.target_size)}`);
      if (item.target_type) parts.push(`Target type: ${item.target_type}`);
      if (item.blocked_ancestor) parts.push(`Blocked ancestor: ${item.blocked_ancestor}`);
      li.append(head, node(d, 'span', 'section-desc', parts.join(' · ')));
      list.appendChild(li);
    }
    section.appendChild(list);
  }
  return section;
}

function renderPlanBindings(d, parsed) {
  const details = node(d, 'details', 'backup-coverage-details c14-plan-details');
  details.open = true;
  details.appendChild(node(d, 'summary', '', 'Verified plan binding & receipts'));
  const dl = node(d, 'dl', 'backup-destination-source-facts');
  const addFact = (term, val, isCode = true) => {
    const row = node(d, 'div');
    row.appendChild(node(d, 'dt', '', term));
    const dd = node(d, 'dd');
    if (isCode) dd.appendChild(node(d, 'code', '', val));
    else dd.textContent = val;
    row.appendChild(dd);
    dl.appendChild(row);
  };
  addFact('Plan SHA-256', parsed.planSha256);
  addFact('Manifest SHA-256', parsed.manifestSha256);
  addFact('Run ID', parsed.runId);
  addFact('Restore ID', parsed.restoreId);
  if (parsed.journalStatus !== null) {
    addFact('Journal status', parsed.journalStatus, false);
    addFact('Journal plan SHA-256', parsed.journalPlanSha256);
  }
  details.appendChild(dl);
  return details;
}

async function copyTextWithFallback(doc, win, text) {
  if (win.navigator?.clipboard?.writeText) {
    try {
      await win.navigator.clipboard.writeText(text);
      return true;
    } catch { /* Fall through to selection fallback. */ }
  }
  const helper = doc.createElement('textarea');
  helper.value = text;
  helper.setAttribute('readonly', '');
  helper.className = 'visually-hidden';
  doc.body.appendChild(helper);
  try {
    helper.select();
    return typeof doc.execCommand === 'function' ? doc.execCommand('copy') : false;
  } catch {
    return false;
  } finally {
    helper.remove();
  }
}

export function createMediaMergeViewController(_ctx, capabilities) {
  if (!capabilities?.root || !capabilities?.document || !capabilities?.window) {
    throw new TypeError('backup-media-merge-view requires root, document, and window.');
  }
  const ports = Object.freeze({
    ...requirePorts('backup-media-merge-view', capabilities, ['showToast']),
    root: capabilities.root,
    document: capabilities.document,
    window: capabilities.window
  });
  const d = ports.document;
  const host = ports.root.querySelector('[data-media-merge-mount]') || ports.root;
  let ui = null;
  let disposed = false;
  let readGeneration = 0;

  function ensureMounted() {
    if (ui) return ui;
    host.replaceChildren();
    if (host === ports.root) {
      host.append(
        node(d, 'h4', '', 'Raw camera media merge review'),
        node(d, 'p', 'section-desc', 'Inspect a verified raw_camera_backup merge-preview JSON report before running any separately authorized offline merge.')
      );
    }
    ui = buildInputControls(d);
    host.appendChild(ui.controls);
    return ui;
  }

  function showError(message) {
    ui.error.textContent = message;
    ui.error.hidden = false;
    ui.status.hidden = true;
    ui.result.replaceChildren();
    ui.result.hidden = true;
  }

  function renderParsed(parsed) {
    ui.error.hidden = true;
    ui.error.textContent = '';
    ui.result.replaceChildren();

    const bannerInfo = STATE_BANNERS[parsed.state] || STATE_BANNERS.conflicts;
    const banner = node(d, 'div', 'c14-merge-banner');
    banner.dataset.state = parsed.state;
    const bannerHead = node(d, 'div', 'c14-merge-banner-head');
    bannerHead.append(
      node(d, 'span', `setup-check-badge ${bannerInfo.tone}`, bannerInfo.badge),
      parsed.summaryOnly ? node(d, 'span', 'backup-choice-tag', 'Summary only') : node(d, 'span', 'backup-choice-tag', 'Full file list')
    );
    banner.append(bannerHead, node(d, 'p', '', bannerInfo.copy));
    ui.result.appendChild(banner);

    const s = parsed.summary;
    const grid = node(d, 'div', 'c14-summary-grid');
    const mtimeNote = s.identical_mtime_differs_count > 0
      ? `${s.identical_mtime_differs_count.toLocaleString()} with differing mtime (kept untouched)`
      : 'Skipped · already present';
    grid.append(
      buildSummaryCard(d, 'Exact matches', s.exact_match_count, s.exact_match_bytes, mtimeNote),
      buildSummaryCard(d, 'To add', s.to_add_count, s.to_add_bytes, 'Missing frames to copy'),
      buildSummaryCard(d, 'Conflicts', s.conflict_count, s.conflict_bytes, s.conflict_count ? 'Blocks apply' : 'Zero conflicts'),
      buildSummaryCard(d, 'Total staged', s.total_staged_files, s.total_staged_bytes, 'Verified SHA-256')
    );
    ui.result.appendChild(grid);

    if (s.conflict_count > 0) {
      ui.result.appendChild(renderConflictsBlock(d, parsed));
    }

    ui.result.appendChild(renderPlanBindings(d, parsed));

    if (parsed.cliCommand) {
      const cliBox = node(d, 'div', 'c14-cli-box');
      const cliHead = node(d, 'div', 'c14-cli-head');
      cliHead.appendChild(node(d, 'strong', '', 'Confirmation-bound offline CLI command'));
      const copyBtn = node(d, 'button', 'btn secondary small', 'Copy command');
      copyBtn.type = 'button';
      copyBtn.addEventListener('click', async () => {
        const ok = await copyTextWithFallback(d, ports.window, parsed.cliCommand);
        ports.showToast(ok ? 'Offline merge command copied.' : 'Select and copy the command manually.', ok ? 'success' : 'info');
      });
      cliHead.appendChild(copyBtn);
      const pre = node(d, 'pre', 'c14-cli-command');
      pre.tabIndex = 0;
      pre.appendChild(node(d, 'code', '', parsed.cliCommand));
      cliBox.append(cliHead, pre);
      ui.result.appendChild(cliBox);
    }

    const handoff = node(d, 'p', 'c14-handoff-notice', parsed.handoffNotice);
    ui.result.appendChild(handoff);
    ui.result.hidden = false;

    ui.status.textContent = `Merge preview reviewed: ${s.to_add_count.toLocaleString()} to add, ${s.exact_match_count.toLocaleString()} exact matches, ${s.conflict_count.toLocaleString()} conflicts.`;
    ui.status.hidden = false;
  }

  function reviewText(rawText) {
    readGeneration++;
    if (disposed) return;
    if (!rawText || !rawText.trim()) {
      showError('Choose a merge-preview JSON file or paste its JSON output before reviewing.');
      return;
    }
    try {
      const parsed = parseC14MergePreview(rawText);
      renderParsed(parsed);
    } catch (error) {
      showError(error?.safeCopy ? error.message : 'Invalid merge preview. Generate a fresh verified preview and try again.');
    }
  }

  async function handleFileChange() {
    const gen = ++readGeneration;
    const file = ui.fileInput.files?.[0];
    if (!file) return;
    if (!Number.isSafeInteger(file.size) || file.size > MAX_C14_PREVIEW_BYTES) {
      ui.fileInput.value = '';
      showError('Preview exceeds 2 MiB. Generate a smaller preview using --summary-only.');
      return;
    }
    try {
      const text = typeof file.text === 'function'
        ? await file.text()
        : new TextDecoder('utf-8', { fatal: true }).decode(await file.arrayBuffer());
      if (disposed || gen !== readGeneration) return;
      reviewText(text);
    } catch {
      if (disposed || gen !== readGeneration) return;
      showError('Could not read the selected preview file. Ensure it is valid UTF-8 JSON.');
    }
  }

  function reset() {
    readGeneration++;
    if (!ui) return;
    ui.fileInput.value = '';
    ui.textarea.value = '';
    ui.error.textContent = '';
    ui.error.hidden = true;
    ui.status.textContent = '';
    ui.status.hidden = true;
    ui.result.replaceChildren();
    ui.result.hidden = true;
  }

  function dispose() {
    readGeneration++;
    disposed = true;
    bindings.get(ports.root)?.();
  }

  function bind({ signal } = {}) {
    bindings.get(ports.root)?.();
    disposed = false;
    ensureMounted();
    const local = new AbortController();
    const opts = { signal: local.signal };
    ui.fileInput.addEventListener('change', () => void handleFileChange(), opts);
    ui.reviewBtn.addEventListener('click', () => {
      if (ui.textarea.value.trim()) reviewText(ui.textarea.value);
      else if (ui.fileInput.files?.[0]) void handleFileChange();
      else showError('Choose a merge-preview JSON file or paste its JSON output before reviewing.');
    }, opts);
    ui.clearBtn.addEventListener('click', reset, opts);
    const cleanup = () => {
      reset();
      local.abort();
      bindings.delete(ports.root);
    };
    bindings.set(ports.root, cleanup);
    signal?.addEventListener('abort', cleanup, { once: true });
    if (signal?.aborted) cleanup();
    return cleanup;
  }

  return Object.freeze({ bind, reset, dispose });
}
