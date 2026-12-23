import { installCompatibilityAction } from './events.js';

export const BRIDGED_INLINE_GLOBAL_NAMES = [
  'removeSensorProbe',
  'openImageLightbox',
  'showToast',
  'fetchData',
  'loadTrends',
  'startDemoModeFromOnboarding',
  'exitDemoMode',
  'downloadBackupArchive',
  'dryRunRestoreArchive',
  'applyRestoreArchive',
  // EV-01A2 resident-context error-state retry CTAs (renderErrorState()'s `retry.onClick`).
  'loadBaseline'
];

// Endpoints that describe the INSTALLATION rather than one enclosure. Scoping these to the active
// terrarium is misleading: the server ignores the parameter, so the request would imply a
// per-enclosure answer that does not exist.
const INSTALL_WIDE_API_PATHS = new Set(['/api/version', '/api/sensors/map', '/api/sensors/map/cancel', '/api/overview', '/api/live-monitor-mode',
  '/api/keeper-ai/status', '/api/keeper-ai/settings', '/api/keeper-ai/key', '/api/keeper-ai/models', '/api/keeper-ai/test',
  '/api/keeper-ai/weekly/summary',
  '/api/keeper-ai/fleet-briefing/prepare', '/api/keeper-ai/fleet-briefing/generate',
  '/api/keeper-ai/fleet-briefing/evidence', '/api/keeper-ai/fleet-briefing/close',
  '/api/keeper-ai/troubleshooter/inspect', '/api/keeper-ai/troubleshooter/prepare',
  '/api/keeper-ai/troubleshooter/explain', '/api/keeper-ai/troubleshooter/evidence',
  '/api/keeper-ai/troubleshooter/close',
  '/api/buzz', '/api/buzz/monitoring', '/api/buzz/review', '/api/buzz/mute', '/api/buzz/unmute',
  '/api/buzz/push', '/api/buzz/push/intent', '/api/buzz/push/subscribe', '/api/buzz/push/unsubscribe', '/api/buzz/push/subscriptions',
  '/api/fleet-review', '/api/fleet-review/review',
  '/api/experimental-features', '/api/keeper-ai/care/test', '/api/smart-plug-sync', '/api/smart-plug-sync/plugs',
  '/api/smart-plug-sync/plugs/probe', '/api/smart-plug-sync/audit', '/api/smart-plug-sync/audit/download',
  '/api/diagnostics/client-telemetry', '/api/backup/retention/preview', '/api/backup/retention/apply',
  '/api/backup/retention/reconcile']);

// These requests identify their target in the path. A selection in another tab
// must not add a second enclosure scope to a camera or account operation.
const PATH_SCOPED_API = /^\/api\/(?:auth\/(?:accounts|reauth|owner-operations)|auth-v2\/passkey|cameras\/[^/?#]+\/(?:config|live|test))(?:[/?#]|$)/;

export function installScopedFetch(ctx, windowObj = window) {
  const originalFetch = windowObj.fetch;
  windowObj.fetch = function(input, init) {
    if (typeof input === 'string' && input.startsWith('/api/') && input !== '/api/demo' &&
        !PATH_SCOPED_API.test(input) &&
        !input.startsWith('/api/demo/') && !INSTALL_WIDE_API_PATHS.has(input.split(/[?#]/)[0])) {
      input = ctx.deps.apiPathForTerrarium(input, ctx.state?.activeTerrarium);
    }
    const method = String(init?.method || input?.method || 'GET').toUpperCase();
    if (['GET', 'HEAD', 'OPTIONS'].includes(method)) return originalFetch(input, init);
    // Pin writes to the workspace this page loaded, even after a timeout and
    // reload. A later server-side Provision or Reset must not retarget them.
    if (typeof input === 'string' && input.startsWith('/api/') && /[?&]terrarium=/.test(input)) {
      const headers = new Headers(init?.headers);
      headers.set('X-Gaia-Workspace', ctx.state.demoModeActive ? `demo:${ctx.state.demoWorkspaceGeneration || ''}` : 'real');
      init = { ...init, headers };
    }
    ctx.state.pendingBrowserWrites = (ctx.state.pendingBrowserWrites || 0) + 1;
    try {
      return Promise.resolve(originalFetch(input, init)).then(response => {
        // Saving is not finished at headers: retain protection during canonical response reads.
        for (const name of ['json', 'text', 'blob', 'arrayBuffer', 'formData']) {
          if (typeof response?.[name] !== 'function') continue;
          const read = response[name].bind(response);
          response[name] = (...args) => {
            ctx.state.pendingBrowserWrites++;
            return Promise.resolve().then(() => read(...args)).finally(() => { ctx.state.pendingBrowserWrites--; });
          };
        }
        return response;
      }).finally(() => { ctx.state.pendingBrowserWrites--; });
    } catch (error) {
      ctx.state.pendingBrowserWrites--;
      throw error;
    }
  };
  return windowObj.fetch;
}

function installBrowserCompatibilityGlobals(ctx, windowObj = window) {
  if (typeof windowObj === 'undefined') return [];
  const actions = ctx?.actions || {};
  return BRIDGED_INLINE_GLOBAL_NAMES
    .map(name => [name, actions[name]])
    .filter(([, handler]) => typeof handler === 'function')
    .map(([name, handler]) => installCompatibilityAction(windowObj, name, handler));
}

export function init(ctx, windowObj = window) {
  return installBrowserCompatibilityGlobals(ctx, windowObj);
}
