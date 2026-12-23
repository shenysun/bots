import { describe, expect, it, vi } from 'vitest';
import {
  createSessionDeepLinkBuffer,
  readSessionIdFromSearch,
  registerServiceWorker,
  sanitizeSessionId,
} from '../src/pwa.js';

describe('registerServiceWorker', () => {
  it('returns null when serviceWorker API is unavailable', async () => {
    expect(await registerServiceWorker(undefined)).toBeNull();
    expect(await registerServiceWorker({})).toBeNull();
  });

  it('registers /sw.js and wires updatefound handling when supported', async () => {
    const addEventListener = vi.fn();
    const registration = {
      installing: null,
      addEventListener,
    } as unknown as ServiceWorkerRegistration;
    const register = vi.fn(async () => registration);

    const result = await registerServiceWorker({
      serviceWorker: { register, controller: null },
    });

    expect(register).toHaveBeenCalledWith('/sw.js');
    expect(addEventListener).toHaveBeenCalledWith(
      'updatefound',
      expect.any(Function),
    );
    expect(result).toBe(registration);
  });

  it('returns null instead of throwing when registration fails', async () => {
    const register = vi.fn(async () => {
      throw new Error('Service worker blocked');
    });

    const result = await registerServiceWorker({
      serviceWorker: { register, controller: null },
    });

    expect(result).toBeNull();
  });
});

describe('session deep-link parsing', () => {
  it('accepts valid session IDs and rejects empty, oversized, or unsafe values', () => {
    expect(sanitizeSessionId('bot:abc-123_45.6')).toBe('bot:abc-123_45.6');
    expect(sanitizeSessionId('  group:team-1  ')).toBe('group:team-1');
    expect(sanitizeSessionId('')).toBeNull();
    expect(sanitizeSessionId('   ')).toBeNull();
    expect(sanitizeSessionId('a'.repeat(129))).toBeNull();
    expect(sanitizeSessionId('../admin')).toBeNull();
    expect(sanitizeSessionId('sess?evil=1')).toBeNull();
    expect(sanitizeSessionId('sess\nnewline')).toBeNull();
    expect(sanitizeSessionId(null)).toBeNull();
  });

  it('reads and sanitizes ?session= from a query string', () => {
    expect(readSessionIdFromSearch('?session=bot:alpha&foo=bar')).toBe(
      'bot:alpha',
    );
    expect(readSessionIdFromSearch('?session=../../escape')).toBeNull();
    expect(readSessionIdFromSearch('?other=1')).toBeNull();
    expect(readSessionIdFromSearch('')).toBeNull();
  });
});

describe('createSessionDeepLinkBuffer', () => {
  it('buffers across unauthenticated boot and loading states, then navigates once ready', () => {
    const buffer = createSessionDeepLinkBuffer('bot:target-1');
    const navigate = vi.fn();

    expect(
      buffer.flushIfReady(
        {
          authStatus: 'unauthenticated',
          wsStatus: 'disconnected',
          isLoadingWorkspace: false,
        },
        navigate,
      ),
    ).toBe(false);
    expect(buffer.getPending()).toBe('bot:target-1');

    expect(
      buffer.flushIfReady(
        {
          authStatus: 'authenticated',
          wsStatus: 'connecting',
          isLoadingWorkspace: true,
        },
        navigate,
      ),
    ).toBe(false);

    expect(
      buffer.flushIfReady(
        {
          authStatus: 'authenticated',
          wsStatus: 'connected',
          isLoadingWorkspace: true,
        },
        navigate,
      ),
    ).toBe(false);

    expect(navigate).not.toHaveBeenCalled();

    expect(
      buffer.flushIfReady(
        {
          authStatus: 'authenticated',
          wsStatus: 'connected',
          isLoadingWorkspace: false,
        },
        navigate,
      ),
    ).toBe(true);
    expect(navigate).toHaveBeenCalledTimes(1);
    expect(navigate).toHaveBeenCalledWith('bot:target-1');
    expect(buffer.getPending()).toBeNull();

    expect(
      buffer.flushIfReady(
        {
          authStatus: 'authenticated',
          wsStatus: 'connected',
          isLoadingWorkspace: false,
        },
        navigate,
      ),
    ).toBe(false);
    expect(navigate).toHaveBeenCalledTimes(1);
  });
});
