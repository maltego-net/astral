// Service worker: только Web Push и клик по уведомлению. Офлайн-кэша нет — приложение без сервера бесполезно.
self.addEventListener('install', () => self.skipWaiting());
self.addEventListener('activate', (e) => e.waitUntil(self.clients.claim()));

self.addEventListener('push', (e) => {
  let m = {};
  try {
    m = e.data ? e.data.json() : {};
  } catch {
    m = { body: e.data ? e.data.text() : '' };
  }
  // iOS требует показать уведомление на каждый пуш (userVisibleOnly)
  e.waitUntil(
    self.registration.showNotification(m.title || 'Astral', {
      body: m.body || '',
      tag: m.tag,
      data: { url: m.url || '/' },
      icon: '/icon-192.png',
      badge: '/badge-96.png', // монохромный силуэт (Android; iOS игнорирует)
    }),
  );
});

self.addEventListener('notificationclick', (e) => {
  e.notification.close();
  const url = new URL((e.notification.data && e.notification.data.url) || '/', self.location.origin).href;
  e.waitUntil(
    (async () => {
      const windows = await self.clients.matchAll({ type: 'window', includeUncontrolled: true });
      const open = windows[0];
      if (open) {
        await open.navigate(url).catch(() => {});
        return open.focus();
      }
      return self.clients.openWindow(url);
    })(),
  );
});
