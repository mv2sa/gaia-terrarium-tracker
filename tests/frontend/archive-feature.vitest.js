import { beforeEach, describe, expect, it, vi } from 'vitest';
import { init, setupArchiveControls, loadArchivePage, resetArchive } from '../../public/app/features/settings/archive.js';
import { renderEmptyState, renderErrorState } from '../../public/components.js';

let ctx;
const item = { id: 'opaque/one', kind: 'observations', filename: 'history.jsonl', size_bytes: 123 };
const response = (items = [item], next_cursor = null) => ({ ok: true, json: async () => ({ items, next_cursor }) });
beforeEach(() => {
  document.body.innerHTML = `<section id="historical-archive-section"><p id="historical-archive-status" role="status" tabindex="-1"></p><div id="historical-archive-content"></div><button id="archive-previous">Previous</button><button id="archive-next">Next</button><button id="archive-retry">Retry</button></section>`;
  ctx = { state: { activeTerrarium: 'custom-enclosure' }, deps: { document, currentRole: vi.fn(() => 'owner'), fetch: vi.fn(async () => response()), renderEmptyState, renderErrorState } };
  init(ctx);
  resetArchive();
  setupArchiveControls();
});

describe('historical analysis archive', () => {
  it('uses a bounded explicitly scoped catalogue and original-file attachment links', async () => {
    await loadArchivePage();
    expect(ctx.deps.fetch).toHaveBeenCalledWith('/api/archive?terrarium=custom-enclosure&limit=25');
    const link = document.querySelector('a');
    expect(new URL(link.href).searchParams.get('terrarium')).toBe('custom-enclosure');
    expect(new URL(link.href).searchParams.get('id')).toBe('opaque/one');
    expect(link.hasAttribute('download')).toBe(true);
    expect(link.getAttribute('aria-label')).toBe('Download history.jsonl');
    expect(document.body.textContent).toContain('123 bytes');
  });
  it('paginates opaque cursors with previous and next states', async () => {
    ctx.deps.fetch.mockResolvedValueOnce(response([item], 'opaque+/=&')).mockResolvedValueOnce(response());
    await loadArchivePage();
    expect(document.getElementById('archive-previous').disabled).toBe(true);
    expect(document.getElementById('archive-next').disabled).toBe(false);
    await loadArchivePage(1);
    expect(new URL(ctx.deps.fetch.mock.calls[1][0], 'http://localhost').searchParams.get('cursor')).toBe('opaque+/=&');
    expect(document.getElementById('archive-next').disabled).toBe(true);
    expect(document.getElementById('archive-previous').disabled).toBe(false);
    expect(document.activeElement.id).toBe('historical-archive-status');
    await loadArchivePage(0);
    expect(ctx.deps.fetch.mock.calls[2][0]).not.toContain('cursor');
  });
  it.each(['keeper', 'demo', null])('never requests files for role %s', async role => {
    ctx.deps.currentRole.mockReturnValue(role);
    await loadArchivePage();
    expect(ctx.deps.fetch).not.toHaveBeenCalled();
    expect(document.getElementById('historical-archive-section').hidden).toBe(true);
  });
  it('never makes an unscoped request', async () => {
    ctx.state.activeTerrarium = null;
    await loadArchivePage();
    expect(ctx.deps.fetch).not.toHaveBeenCalled();
  });
  it('does not request historical files from an Owner’s demo sandbox', async () => {
    ctx.state.demoModeActive = true;
    await loadArchivePage();
    expect(ctx.deps.fetch).not.toHaveBeenCalled();
    expect(document.getElementById('historical-archive-section').hidden).toBe(true);
  });
  it('shows loading then empty state', async () => {
    let resolve;
    ctx.deps.fetch.mockReturnValue(new Promise(done => { resolve = done; }));
    const pending = loadArchivePage();
    expect(document.body.textContent).toContain('Loading historical files');
    expect(document.getElementById('historical-archive-content').getAttribute('aria-busy')).toBe('true');
    resolve(response([]));
    await pending;
    expect(document.body.textContent).toContain('No historical files');
    expect(document.getElementById('historical-archive-content').getAttribute('aria-busy')).toBe('false');
  });
  it.each([403, 500])('shows a retryable error for HTTP %s', async status => {
    ctx.deps.fetch.mockResolvedValue({ ok: false, status });
    await loadArchivePage();
    expect(document.body.textContent).toContain('Archive unavailable');
    expect(document.getElementById('archive-retry').hidden).toBe(false);
    expect(document.querySelector('a')).toBeNull();
  });
  it('rejects malformed or oversized catalogues', async () => {
    ctx.deps.fetch.mockResolvedValue(response(Array(26).fill(item)));
    await loadArchivePage();
    expect(document.body.textContent).toContain('incomplete');
  });
  it('escapes filenames and never renders original content', async () => {
    ctx.deps.fetch.mockResolvedValue(response([{ ...item, filename: '<img onerror="bad()">', kind: '<script>bad()</script>', content: 'PRIVATE ORIGINAL', size_bytes: null }]));
    await loadArchivePage();
    expect(document.querySelector('img, script')).toBeNull();
    expect(document.body.textContent).not.toContain('PRIVATE ORIGINAL');
    expect(document.body.textContent).toContain('Size unavailable');
  });
  it('ignores late responses after switching enclosure and resets the cursor', async () => {
    let resolve;
    ctx.deps.fetch.mockReturnValueOnce(new Promise(done => { resolve = done; }));
    const pending = loadArchivePage();
    ctx.state.activeTerrarium = 'another-enclosure';
    await loadArchivePage();
    resolve(response([{ ...item, filename: 'stale-file' }], 'stale'));
    await pending;
    expect(document.body.textContent).not.toContain('stale-file');
    expect(document.querySelector('a').href).toContain('terrarium=another-enclosure');
  });
  it('cancels a stale download link after a scope change', async () => {
    await loadArchivePage();
    ctx.state.activeTerrarium = 'another-enclosure';
    const event = new MouseEvent('click', { bubbles: true, cancelable: true });
    document.querySelector('a').dispatchEvent(event);
    expect(event.defaultPrevented).toBe(true);
    const auxiliary = new MouseEvent('auxclick', { bubbles: true, cancelable: true });
    document.querySelector('a').dispatchEvent(auxiliary);
    expect(auxiliary.defaultPrevented).toBe(true);
  });
  it('ignores invalid pages and tolerates absent markup', async () => {
    await loadArchivePage(-1);
    await loadArchivePage(100);
    expect(ctx.deps.fetch).not.toHaveBeenCalled();
    document.body.replaceChildren();
    setupArchiveControls();
    resetArchive();
    await loadArchivePage();
  });
  it('binds paging and retry buttons only once', async () => {
    setupArchiveControls();
    ctx.deps.fetch.mockResolvedValueOnce(response([item], 'next')).mockResolvedValueOnce(response());
    await loadArchivePage();
    document.getElementById('archive-next').click();
    await vi.waitFor(() => expect(document.body.textContent).toContain('Page 2'));
    document.getElementById('archive-previous').click();
    await vi.waitFor(() => expect(document.body.textContent).toContain('Page 1'));
    ctx.deps.fetch.mockResolvedValueOnce({ ok: false, status: 500 });
    await loadArchivePage();
    document.getElementById('archive-retry').click();
    await vi.waitFor(() => expect(document.getElementById('archive-retry').hidden).toBe(true));
    expect(ctx.deps.fetch).toHaveBeenCalledTimes(5);
  });
});
