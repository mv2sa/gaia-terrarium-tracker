// Dedicated notification and closed-tab Web Push worker.
// Push deliveries are strictly payloadless and display only generic copy.
const TITLE = 'Gaia · Monitoring incident';
const BODY = 'A monitoring source needs review. Open Gaia for details.';
const PUSH_TAG = 'gaia-buzz-incident';

function isAppWindow(client) {
  try {
    return new URL(client.url).pathname === '/';
  } catch {
    return false;
  }
}

self.addEventListener('push', event => {
  event.waitUntil((async () => {
    const windows = await self.clients.matchAll({ type: 'window', includeUncontrolled: true });
    const appWindows = windows.filter(isAppWindow);
    if (appWindows.some(client => client.visibilityState === 'visible')) {
      for (const client of appWindows) client.postMessage({ type: 'gaia-buzz-push' });
      return;
    }
    const displayedAt = Date.now();
    await self.registration.showNotification(TITLE, {
      body: BODY,
      tag: PUSH_TAG,
      renotify: false,
      data: { source: 'push', displayedAt }
    });
    for (const client of appWindows) {
      client.postMessage({ type: 'gaia-buzz-push-displayed', at: displayedAt });
    }
  })());
});

self.addEventListener('notificationclick', event => {
  event.notification.close();
  const data = event.notification.data;
  const id = data?.id;
  const isPush = data?.source === 'push';
  const hasEpisode = typeof id === 'string' && id.length > 0 && id.length <= 256;
  if (!hasEpisode && !isPush) return;
  event.waitUntil((async () => {
    const windows = await self.clients.matchAll({ type: 'window', includeUncontrolled: true });
    const client = windows.find(isAppWindow);
    if (client) {
      await client.focus();
      client.postMessage(hasEpisode ? { type: 'gaia-buzz-open', id } : { type: 'gaia-buzz-open', source: 'push' });
    } else {
      const target = hasEpisode
        ? '/?tab=tab-reports#buzz=' + encodeURIComponent(id)
        : '/?tab=tab-reports#buzz-inbox=1';
      await self.clients.openWindow(target);
    }
  })());
});
