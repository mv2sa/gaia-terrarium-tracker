// Dedicated display-only worker. Checks and new alerts originate in an eligible, open Gaia tab.
self.addEventListener('notificationclick', event => {
  event.notification.close();
  const id = event.notification.data?.id;
  if (typeof id !== 'string' || !id || id.length > 256) return;
  event.waitUntil((async () => {
    const windows = await self.clients.matchAll({ type: 'window', includeUncontrolled: true });
    const client = windows.find(item => new URL(item.url).pathname === '/');
    if (client) {
      await client.focus();
      client.postMessage({ type: 'gaia-buzz-open', id });
    } else {
      await self.clients.openWindow('/?tab=tab-reports#buzz=' + encodeURIComponent(id));
    }
  })());
});
