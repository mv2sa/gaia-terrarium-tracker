import { describe, expect, it, vi } from 'vitest';
import { initBrowserSentry, scrubBrowserString, buildBrowserSentryOptions, scrubBrowserEvent, scrubBrowserSpan, scrubBrowserBreadcrumb } from '../../public/app/core/sentry-browser.js';

describe('browser telemetry', () => {
  it('does not load the SDK when disabled or response fails', async () => {
    const loadSdk = vi.fn();
    const json = vi.fn();
    expect(await initBrowserSentry({ fetchImpl: async () => ({ ok: false, json }), loadSdk })).toEqual({ enabled: false });
    expect(json).not.toHaveBeenCalled();
    await initBrowserSentry({ fetchImpl: async () => ({ ok: true, json: async () => ({ enabled: false }) }), loadSdk });
    expect(loadSdk).not.toHaveBeenCalled();
  });

  it('loads lazily with locked-down tracing options', async () => {
    const init = vi.fn();
    const tracing = vi.fn(() => 'tracing');
    const fetchImpl = vi.fn(async () => ({ ok: true, json: async () => ({ enabled: true, dsn: 'dsn', tracesSampleRate: 2 }) }));
    expect(await initBrowserSentry({ fetchImpl, loadSdk: async () => ({ init, browserTracingIntegration: tracing }), locationObj: { origin: 'https://example.com' } })).toEqual({ enabled: true });
    expect(fetchImpl).toHaveBeenCalledWith('/api/diagnostics/client-telemetry', { credentials: 'same-origin', cache: 'no-store' });
    const options = init.mock.calls[0][0];
    expect(options.integrations).toEqual(['tracing']);
    expect(options.tracePropagationTargets).toEqual(['https://example.com', /^\//]);
    expect(options.tracesSampleRate).toBe(1);
    expect(options.dataCollection).toEqual({ userInfo: false, cookies: false, httpHeaders: false, httpBodies: [], urlQueryParams: false, graphQL: { document: false, variables: false }, genAI: { inputs: false, outputs: false }, mcp: { inputs: false, outputs: false }, databaseQueryData: false, queues: false, stackFrameVariables: false, frameContextLines: 5 });
  });

  it('scrubs events, spans and breadcrumbs', () => {
    expect(scrubBrowserString('token=abc')).toBe('token=[Filtered]');
    expect(scrubBrowserString('Did something fail? https://key@o1.ingest.us.sentry.io/1')).toBe('Did something fail? [Filtered]');
    expect(scrubBrowserString('Sentry-Bearer opaque-token')).toBe('Bearer [Filtered]');
    expect(buildBrowserSentryOptions({ dsn: 'dsn' }, { sentry: { browserTracingIntegration: () => ({}) } }).tracesSampleRate).toBe(0.2);
    const input = { user: { id: 'private' }, request: { data: 'private', cookies: 'private', query_string: 'secret', url: 'http://box.local/a?token=abc', headers: { Authorization: 'Bearer abc', host: 'box.local', safe: '10.0.0.1' } } };
    expect(scrubBrowserEvent(input)).toEqual({ request: { url: '/a', headers: { safe: '[Filtered]' } } });
    expect(scrubBrowserEvent({ message: 'ipv6 fd7a:115c:a1e0::1', request: { url: 'http://[fd7a:115c:a1e0::1]:3003/api/version?q=1' } }))
      .toEqual({ message: 'ipv6 [Filtered]', request: { url: '/api/version' } });
    expect(scrubBrowserSpan({ description: 'Bearer abc 100.64.1.2' }).description).toBe('Bearer [Filtered] [Filtered]');
    expect(scrubBrowserBreadcrumb({ message: 'sntryu_abc password=abc' }).message).toBe('[Filtered] password=[Filtered]');
  });

  it('scrubs streamed and legacy span attributes without leaking URL origins', () => {
    expect(scrubBrowserString('box.example.ts.net and foo.local')).toBe('[Filtered] and [Filtered]');
    const attributes = {
      'server.address': 'public.example', 'network.local.address': '10.1.2.3',
      'user_agent.original': 'private', 'http.request.header.accept': 'private',
      'http.response.header.set-cookie': 'private', 'url.query': 'private',
      'db.statement': 'private', 'custom.query_parameters': 'private',
      'url.full': 'https://public.example/box.example.ts.net?token=abc',
      safe: 'at box.example.ts.net'
    };
    expect(scrubBrowserSpan({ name: 'visit box.example.ts.net', attributes })).toEqual({
      name: 'visit [Filtered]', attributes: { 'url.full': '/[Filtered]', safe: 'at [Filtered]' }
    });
    expect(scrubBrowserSpan({ description: 'box.example.ts.net', data: {
      'client.address': 'public.example', 'url.full': 'https://public.example/path?q=private',
      safe: 'token=secret'
    } })).toEqual({ description: '[Filtered]', data: { 'url.full': '/path', safe: 'token=[Filtered]' } });
    expect(scrubBrowserSpan({ attributes: { 'url.full': 'bad box.example.ts.net' } }).attributes['url.full'])
      .toBe('bad [Filtered]');
  });

  it('fails silently for fetch, JSON, loading and init errors', async () => {
    const fail = () => { throw new Error('failure'); };
    expect(await initBrowserSentry({ fetchImpl: fail })).toEqual({ enabled: false });
    expect(await initBrowserSentry({ fetchImpl: async () => ({ ok: true, json: fail }) })).toEqual({ enabled: false });
    const fetchImpl = async () => ({ ok: true, json: async () => ({ enabled: true, dsn: 'dsn' }) });
    expect(await initBrowserSentry({ fetchImpl, loadSdk: fail })).toEqual({ enabled: false });
    expect(await initBrowserSentry({ fetchImpl, loadSdk: async () => ({ browserTracingIntegration: () => ({}), init: fail }) })).toEqual({ enabled: false });
  });
});
