const SAFE_SESSION_ID_RE = /^[A-Za-z0-9._:-]{1,128}$/;

function sanitizeSessionId(raw) {
  if (typeof raw !== 'string') {
    return null;
  }
  const trimmed = raw.trim();
  return SAFE_SESSION_ID_RE.test(trimmed) ? trimmed : null;
}

self.addEventListener('install', () => {
  self.skipWaiting();
});

self.addEventListener('activate', (event) => {
  event.waitUntil(self.clients.claim());
});

self.addEventListener('push', (event) => {
  let payload = {};
  if (event.data) {
    try {
      const parsed = event.data.json();
      if (parsed && typeof parsed === 'object') {
        payload = parsed;
      }
    } catch {
      payload = { body: event.data.text() };
    }
  }

  const title =
    typeof payload.title === 'string' && payload.title.trim()
      ? payload.title.trim()
      : 'Bots';
  const body = typeof payload.body === 'string' ? payload.body : '';
  const tag =
    typeof payload.tag === 'string' && payload.tag.trim()
      ? payload.tag.trim()
      : undefined;
  const sessionId = sanitizeSessionId(
    payload.sessionId ?? (payload.data && payload.data.sessionId),
  );

  event.waitUntil(
    self.registration.showNotification(title, {
      body,
      tag,
      data: sessionId ? { sessionId } : {},
    }),
  );
});

self.addEventListener('notificationclick', (event) => {
  event.notification.close();

  const data = event.notification && event.notification.data;
  const sessionId = sanitizeSessionId(data && data.sessionId);
  const path = sessionId ? `/?session=${encodeURIComponent(sessionId)}` : '/';
  const targetUrl = new URL(path, self.location.origin).href;

  event.waitUntil(
    self.clients
      .matchAll({ type: 'window', includeUncontrolled: true })
      .then((windowClients) => {
        for (const client of windowClients) {
          let isSameOrigin = false;
          try {
            isSameOrigin = new URL(client.url).origin === self.location.origin;
          } catch {
            continue;
          }
          if (!isSameOrigin) {
            continue;
          }
          if (typeof client.navigate === 'function') {
            return client
              .navigate(targetUrl)
              .then((navigated) => (navigated || client).focus())
              .catch(() => client.focus());
          }
          return client.focus();
        }
        return self.clients.openWindow(targetUrl);
      }),
  );
});
