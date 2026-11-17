import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { careNode, careButton, careFeedback, renderCareResult } from '../../public/app/features/residents/keeper-care-view.js';
import { validCareResult, validSearchSuggestions } from '../../public/app/features/residents/keeper-care-model.js';

// This suite imports the shipped renderer and guards directly. No presentation mocks,
// providers, browser sessions, generated UI copies or screenshot thresholds are involved.
const nativeMarkdown = '# Résumé 🦎\n\nUncertain evidence — keep both views.\nCombining text: cafe\u0301.\n<script>not executable</script>\n<img src="/private-photo" onerror="bad()">\n';
const sourceUri = 'https://university.example.edu/care?q=native%20species&author=keeper&keywords=care&credit=source&utm_source=google&gclid=native-value';
const googleWidget = '<style>.container{display:flex;gap:8px}.chip{color:#246b3a}</style>\n<div class="container"><svg xmlns="http://www.w3.org/2000/svg" width="18" height="18" viewBox="0 0 48 48"><path fill="#4285F4" d="M0 0"></path></svg><a class="chip" href="https://www.google.com/search?q=native+species&amp;utm_source=google" target="_blank">Search native species</a></div>';

function resultFixture(action = 'draft', profileId = action === 'compare' ? 'saved-profile' : null) {
  return {
    action, disposition: action === 'draft' ? 'draft_ready' : 'review_only', species: 'Example species', profile_id: profileId, content: nativeMarkdown,
    sources: [{ id: 'G1', title: 'University source <img src="/not-an-image">', uri: sourceUri, verified_publisher: false }],
    supports: [{ start_byte: 0, end_byte: new TextEncoder().encode(nativeMarkdown).length, source_ids: ['G1'] }],
    presentation: { provider: 'google', search_suggestions: googleWidget },
    provenance: { provider: 'Google', model: 'care-model', model_version: 'care-model-001', thinking_level: 'HIGH',
      generated_at: '2026-11-07T12:00:00Z', contract_version: 'keeper-ai-care-v2' },
    usage: { prompt_tokens: 10, tool_input_tokens: 2, output_tokens: 20, thinking_tokens: 30, total_tokens: 62 },
    context: { fingerprint: 'synthetic-saved-context' }
  };
}

function captured(result) {
  return { action: result.action, species: result.species, profile_id: result.profile_id,
    targetProfileId: result.action === 'draft' ? result.profile_id : null, model: result.provenance.model };
}

function freezeDeep(value) {
  if (value && typeof value === 'object') {
    Object.values(value).forEach(freezeDeep);
    Object.freeze(value);
  }
  return value;
}

let host;
let fetchSpy;

beforeEach(() => {
  document.body.replaceChildren();
  host = document.createElement('div');
  document.body.append(host);
  fetchSpy = vi.fn(() => { throw new Error('Renderer must not request network or provider work'); });
  vi.stubGlobal('fetch', fetchSpy);
});

afterEach(() => {
  expect(fetchSpy).not.toHaveBeenCalled();
  document.body.replaceChildren();
  vi.unstubAllGlobals();
});

describe('real care view primitives', () => {
  it('creates literal text nodes and optional classes without interpreting HTML', () => {
    const literal = '<script>PRIVATE fixture text</script><img src="/private">';
    const node = careNode(document, 'p', literal, 'keeper-care-notice');
    host.append(node);
    expect(node.tagName).toBe('P');
    expect(node.className).toBe('keeper-care-notice');
    expect(node.textContent).toBe(literal);
    expect(node.childNodes).toHaveLength(1);
    expect(node.firstChild.nodeType).toBe(Node.TEXT_NODE);
    expect(host.querySelector('script, img')).toBeNull();
    const empty = careNode(document, 'div');
    expect(empty.textContent).toBe('');
    expect(empty.className).toBe('');
    expect(empty.childNodes).toHaveLength(0);
  });

  it('creates non-submitting manual action buttons with optional target ids', () => {
    const button = careButton(document, 'Check care sheet against sources', 'compare', 'saved-profile');
    expect(button.type).toBe('button');
    expect(button.classList.contains('secondary')).toBe(true);
    expect(button.dataset.keeperCareAction).toBe('compare');
    expect(button.dataset.keeperCareId).toBe('saved-profile');
    expect(button.textContent).toBe('Check care sheet against sources');
    const use = careButton(document, 'Use Draft', 'use');
    expect(use.type).toBe('button');
    expect(use.dataset.keeperCareAction).toBe('use');
    expect(use.hasAttribute('data-keeper-care-id')).toBe(false);
  });

  it('reuses one action-local polite status and keeps arbitrary text out of HTML', () => {
    const status = careFeedback(document, host);
    expect(status.textContent).toBe('');
    expect(status.getAttribute('role')).toBe('status');
    expect(status.getAttribute('aria-live')).toBe('polite');
    const literal = 'PRIVATE synthetic error <script>not executable</script>';
    expect(careFeedback(document, host, literal)).toBe(status);
    expect(status.textContent).toBe(literal);
    expect(status.firstChild.nodeType).toBe(Node.TEXT_NODE);
    expect(host.querySelector('script')).toBeNull();
    expect(careFeedback(document, host, 'Draft ready for review.')).toBe(status);
    expect(host.querySelectorAll(':scope > [data-keeper-care-status]')).toHaveLength(1);
    expect(status.textContent).not.toContain('PRIVATE');
  });

  it('does not replace a nested result notice when creating host feedback', () => {
    const nested = careNode(document, 'section');
    const resultStatus = careNode(document, 'p', 'Existing result notice');
    resultStatus.dataset.keeperCareStatus = '';
    nested.append(resultStatus);
    host.append(nested);
    const status = careFeedback(document, host, 'Action status');
    expect(status.parentElement).toBe(host);
    expect(status).not.toBe(resultStatus);
    expect(resultStatus.textContent).toBe('Existing result notice');
  });
});

describe('real grounded care result publication', () => {
  it('uses the real guards and preserves literal native Markdown in an accessible read-only region', () => {
    const result = freezeDeep(resultFixture());
    const original = JSON.stringify(result);
    expect(validCareResult(result, captured(result))).toBe(true);
    expect(validSearchSuggestions(result.presentation.search_suggestions, window.DOMParser)).toBe(true);
    expect(renderCareResult(document, host, result)).toBe(true);
    const region = host.querySelector('[data-keeper-care-result]');
    expect(region.tagName).toBe('SECTION');
    expect(region.getAttribute('aria-label')).toBe('Care profile research draft');
    expect(region.querySelector('h4').textContent).toBe('Draft for Example species');
    const markdown = region.querySelector('.keeper-care-markdown');
    expect(markdown.tagName).toBe('DIV');
    expect(markdown.textContent).toBe(nativeMarkdown + ' [G1]');
    expect(markdown.getAttribute('role')).toBe('region');
    expect(markdown.getAttribute('aria-label')).toBe('Google grounded text with inline citations, read only');
    expect(markdown.tabIndex).toBe(0);
    expect(markdown.isContentEditable).not.toBe(true);
    expect(markdown.querySelectorAll('a')).toHaveLength(1);
    expect(markdown.firstChild.nodeType).toBe(Node.TEXT_NODE);
    expect(host.querySelector('script, img, style, svg')).toBeNull();
    expect(JSON.stringify(result)).toBe(original);
    markdown.focus();
    expect(document.activeElement).toBe(markdown);
  });

  it('keeps actual attribution links separate from native Markdown and preserves safe provider query strings', () => {
    const result = resultFixture();
    expect(renderCareResult(document, host, result)).toBe(true);
    const sources = host.querySelector('.keeper-care-sources');
    expect(sources.tagName).toBe('DETAILS');
    expect(sources.open).toBe(false);
    expect(sources.querySelector('summary').textContent).toBe('Source attribution · 1 cited link');
    const link = sources.querySelector('a');
    expect(link.textContent).toBe(`G1 · ${result.sources[0].title}`);
    expect(link.getAttribute('href')).toBe(sourceUri);
    expect(link.target).toBe('_blank');
    expect(link.rel).toBe('noopener noreferrer');
    expect(link.referrerPolicy).toBe('no-referrer');
    expect(link.querySelector('img')).toBeNull();
    expect(host.querySelector('.keeper-care-markdown a').getAttribute('href')).toBe(sourceUri);
    expect(sources.textContent).not.toContain('Original UTF-8');
    expect(sources.textContent).not.toContain('verified publisher');
  });

  it('isolates the unchanged required Google widget with popup escape only and the existing restrictive CSP', () => {
    const result = resultFixture();
    expect(renderCareResult(document, host, result)).toBe(true);
    const iframe = host.querySelector('iframe');
    expect(iframe.title).toBe('Google Search Suggestions');
    expect(iframe.getAttribute('sandbox').split(' ')).toEqual(['allow-popups', 'allow-popups-to-escape-sandbox']);
    expect(iframe.getAttribute('sandbox')).not.toMatch(/allow-scripts|allow-same-origin|allow-top-navigation/);
    expect(iframe.referrerPolicy).toBe('no-referrer');
    const srcdoc = iframe.srcdoc;
    const bodyStart = srcdoc.indexOf('<body>') + '<body>'.length;
    const bodyEnd = srcdoc.lastIndexOf('</body>');
    expect(srcdoc.slice(bodyStart, bodyEnd)).toBe(googleWidget);
    const isolated = new DOMParser().parseFromString(srcdoc, 'text/html');
    expect(isolated.querySelector('meta[name="referrer"]').content).toBe('no-referrer');
    expect(isolated.querySelector('meta[http-equiv="Content-Security-Policy"]').content)
      .toBe("default-src 'none'; style-src 'unsafe-inline'; base-uri 'none'; form-action 'none'");
    expect(isolated.querySelector('script, img, iframe, form, link, object, embed')).toBeNull();
    expect(isolated.querySelector('a').getAttribute('href')).toBe('https://www.google.com/search?q=native+species&utm_source=google');
    expect(host.querySelector('.container, .chip, style, svg, script')).toBeNull();
  });

  it.each(['draft', 'compare'])('shows provenance, HIGH thinking and returned usage for %s without implying certification', action => {
    const result = resultFixture(action);
    expect(renderCareResult(document, host, result)).toBe(true);
    expect(host.textContent).toContain('Google · care-model · care-model-001 · HIGH thinking · 2026-11-07T12:00:00Z');
    expect(host.textContent).toContain('10 prompt · 2 tool input · 20 output · 30 thinking · 62 total tokens');
    expect(host.textContent).toContain('Native search charges may also apply');
    expect(host.textContent).toContain('Review first · not veterinary advice');
    expect(host.textContent).toContain('Check source quality yourself');
    expect(host.textContent).toContain('veterinarians, universities, zoos and vetted specialists');
    expect(host.textContent).toContain('Keep uncertain or conflicting evidence visible');
    expect(host.textContent).toContain('the app does not certify publishers or care guidance');
    expect(host.querySelector('[data-verified-publisher], [data-care-validation], [data-certified], .validation-badge')).toBeNull();
  });

  it('shows Not supplied for null native model version without rewriting the DTO', () => {
    const result = resultFixture();
    result.provenance.model_version = null;
    freezeDeep(result);
    expect(validCareResult(result, captured(result))).toBe(true);
    expect(renderCareResult(document, host, result)).toBe(true);
    expect(host.textContent).toContain('Google · care-model · Not supplied · HIGH thinking');
    expect(result.provenance.model_version).toBeNull();
  });

  it('publishes only an explicit Use Draft control for draft review, never a Save or automatic adoption', () => {
    const result = resultFixture('draft', 'empty-profile');
    expect(validCareResult(result, captured(result))).toBe(true);
    expect(renderCareResult(document, host, result)).toBe(true);
    expect(host.textContent).toContain('Use Draft stages only the selected empty profile');
    expect(host.textContent).toContain('edit and use the existing Save action');
    expect(host.textContent).toContain('No assignment, target or schedule changes');
    const actions = host.querySelectorAll('button');
    expect(actions).toHaveLength(1);
    expect(actions[0].type).toBe('button');
    expect(actions[0].textContent).toBe('Use Draft');
    expect(actions[0].dataset.keeperCareAction).toBe('use');
    expect(host.querySelector('form, input, textarea, [data-keeper-care-action="save"], [data-keeper-care-action="apply"]')).toBeNull();
  });

  it('keeps comparison findings read only with manual edit and Save instructions', () => {
    const result = resultFixture('compare');
    expect(renderCareResult(document, host, result)).toBe(true);
    const region = host.querySelector('[data-keeper-care-result]');
    expect(region.getAttribute('aria-label')).toBe('Saved care sheet findings');
    expect(region.querySelector('h4').textContent).toBe('Findings for Example species');
    expect(region.textContent).toContain('Read-only findings against the saved sheet');
    expect(region.textContent).toContain('Unsaved edits are not sent or changed');
    expect(region.textContent).toContain('Make any care changes manually, then Save');
    expect(region.querySelector('button, input, textarea, [contenteditable="true"]')).toBeNull();
  });

  it('replaces only the previous result while preserving existing host controls, focus and feedback', () => {
    const manual = careNode(document, 'textarea');
    manual.value = 'Unrelated manual care draft';
    host.append(manual);
    const feedback = careFeedback(document, host, 'Existing action status');
    expect(renderCareResult(document, host, resultFixture())).toBe(true);
    const old = host.querySelector('[data-keeper-care-result]');
    manual.focus();
    expect(renderCareResult(document, host, resultFixture('compare'))).toBe(true);
    expect(old.isConnected).toBe(false);
    expect(host.querySelectorAll('[data-keeper-care-result]')).toHaveLength(1);
    expect(host.querySelector('textarea')).toBe(manual);
    expect(manual.value).toBe('Unrelated manual care draft');
    expect(document.activeElement).toBe(manual);
    expect(host.querySelector(':scope > [data-keeper-care-status]')).toBe(feedback);
    expect(feedback.textContent).toBe('Existing action status');
  });
});

describe('real refusal paths with no partial publication', () => {
  it.each([
    ['missing', undefined], ['empty', ''], ['whitespace', '   '], ['wrong type', {}],
    ['no links', '<div>No source navigation</div>'],
    ['script', '<script>PRIVATE payload</script>'],
    ['event handler', '<div onclick="bad()">Bad widget</div>'],
    ['remote resource', '<img src="https://example.edu/tracking">'],
    ['CSS resource', '<style>.chip{background:url(https://example.edu/tracking)}</style>'],
    ['unsafe href', '<a href="javascript:bad()" target="_blank">Unsafe</a>'],
    ['private href', '<a href="https://127.0.0.1/private" target="_blank">Unsafe</a>'],
    ['credential href', '<a href="https://example.edu/?apiKey=PRIVATE" target="_blank">Unsafe</a>']
  ])('withholds the entire result and Use Draft for a %s required widget', (_name, widget) => {
    const result = resultFixture();
    result.presentation.search_suggestions = widget;
    expect(validSearchSuggestions(widget, window.DOMParser)).toBe(false);
    expect(renderCareResult(document, host, result)).toBe(false);
    expect(host.querySelector('[data-keeper-care-result], .keeper-care-markdown, .keeper-care-sources, iframe, button, script, img')).toBeNull();
    expect(host.textContent).toContain('Nothing was published or staged');
    expect(host.textContent).toContain('saved sheet and manual edits are unchanged');
    expect(host.textContent).not.toContain('PRIVATE');
    expect(host.textContent).not.toContain(nativeMarkdown);
    expect(host.querySelector('[data-keeper-care-status]').getAttribute('aria-live')).toBe('polite');
  });

  it.each([
    ['empty sources', result => { result.sources = []; }],
    ['empty supports', result => { result.supports = []; }],
    ['unsafe source', result => { result.sources[0].uri = 'http://example.edu/care'; }],
    ['certification field', result => { result.sources[0].verified_publisher = true; }],
    ['out-of-bounds support', result => { result.supports[0].end_byte = new TextEncoder().encode(result.content).length + 1; }],
    ['split Unicode support', result => { result.supports[0].end_byte = 4; }],
    ['unknown support id', result => { result.supports[0].source_ids = ['G2']; }],
    ['wrong token arithmetic', result => { result.usage.total_tokens = 63; }],
    ['wrong token type', result => { result.usage.prompt_tokens = '10'; }],
    ['nonfinite tokens', result => { result.usage.thinking_tokens = Infinity; }],
    ['wrong thinking level', result => { result.provenance.thinking_level = 'LOW'; }],
    ['wrong provider', result => { result.provenance.provider = 'Other'; }],
    ['missing model', result => { delete result.provenance.model; }],
    ['missing context', result => { result.context = null; }],
    ['unexpected raw payload', result => { result.raw_response = 'PRIVATE raw response'; }]
  ])('runs the real typed DTO guard and refuses %s before rendering', (_name, mutate) => {
    const result = resultFixture();
    mutate(result);
    expect(validCareResult(result, captured(result))).toBe(false);
    expect(renderCareResult(document, host, result)).toBe(false);
    expect(host.querySelector('[data-keeper-care-result], .keeper-care-markdown, iframe, button')).toBeNull();
    expect(host.textContent).not.toContain('PRIVATE');
    expect(host.textContent).toContain('Nothing was published or staged');
  });

  it.each([null, undefined, {}, []])('refuses a malformed response %j without throwing or exposing partial content', result => {
    expect(renderCareResult(document, host, result)).toBe(false);
    expect(host.querySelector('[data-keeper-care-result], .keeper-care-markdown, iframe, button')).toBeNull();
    expect(host.querySelector('[data-keeper-care-status]')).not.toBeNull();
  });

  it('removes a previously published draft before refusal and reuses only its host-level feedback', () => {
    const feedback = careFeedback(document, host, 'Earlier request status');
    expect(renderCareResult(document, host, resultFixture())).toBe(true);
    const oldResult = host.querySelector('[data-keeper-care-result]');
    const refused = resultFixture();
    refused.presentation.search_suggestions = '<script>PRIVATE widget</script>';
    expect(renderCareResult(document, host, refused)).toBe(false);
    expect(oldResult.isConnected).toBe(false);
    expect(host.querySelector('[data-keeper-care-result], .keeper-care-markdown, iframe, button')).toBeNull();
    expect(host.querySelector(':scope > [data-keeper-care-status]')).toBe(feedback);
    expect(host.querySelectorAll(':scope > [data-keeper-care-status]')).toHaveLength(1);
    expect(feedback.textContent).toContain('Nothing was published or staged');
    expect(feedback.textContent).not.toContain('PRIVATE');
  });
});
