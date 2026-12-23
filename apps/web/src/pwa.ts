export interface ServiceWorkerContainerLike {
  register(scriptURL: string): Promise<ServiceWorkerRegistration>;
  readonly controller: ServiceWorker | null;
}

export interface ServiceWorkerNavigatorLike {
  readonly serviceWorker?: ServiceWorkerContainerLike;
}

export async function registerServiceWorker(
  nav: ServiceWorkerNavigatorLike | undefined =
    typeof navigator === 'undefined' ? undefined : navigator,
  onUpdateReady?: () => void,
): Promise<ServiceWorkerRegistration | null> {
  const container = nav?.serviceWorker;
  if (!container || typeof container.register !== 'function') {
    return null;
  }

  try {
    const registration = await container.register('/sw.js');
    registration.addEventListener('updatefound', () => {
      const installing = registration.installing;
      if (!installing) {
        return;
      }
      installing.addEventListener('statechange', () => {
        if (installing.state === 'installed' && container.controller) {
          onUpdateReady?.();
        }
      });
    });
    return registration;
  } catch {
    return null;
  }
}

const SAFE_SESSION_ID_RE = /^[A-Za-z0-9._:-]{1,128}$/;

export function sanitizeSessionId(
  raw: string | null | undefined,
): string | null {
  if (typeof raw !== 'string') {
    return null;
  }
  const trimmed = raw.trim();
  return SAFE_SESSION_ID_RE.test(trimmed) ? trimmed : null;
}

export function readSessionIdFromSearch(search: string): string | null {
  if (!search) {
    return null;
  }
  return sanitizeSessionId(new URLSearchParams(search).get('session'));
}

export interface SessionDeepLinkReadinessState {
  readonly authStatus: string;
  readonly wsStatus: string;
  readonly isLoadingWorkspace: boolean;
}

export function createSessionDeepLinkBuffer(initialSessionId: string | null) {
  let pendingSessionId = sanitizeSessionId(initialSessionId);

  return {
    getPending(): string | null {
      return pendingSessionId;
    },
    flushIfReady(
      state: SessionDeepLinkReadinessState,
      navigate: (sessionId: string) => void | Promise<void>,
    ): boolean {
      if (
        !pendingSessionId ||
        state.authStatus !== 'authenticated' ||
        state.wsStatus !== 'connected' ||
        state.isLoadingWorkspace
      ) {
        return false;
      }
      const target = pendingSessionId;
      pendingSessionId = null;
      void navigate(target);
      return true;
    },
  };
}
