import { afterEach, describe, expect, it, vi } from 'vitest';
import { WsTicketStore } from '../src/auth/ws-ticket-store.js';
import { buildServer, type BotsServerContext } from '../src/app.js';
import { parseServerEnv } from '../src/config/env.js';
import { InMemoryBotsRepository } from '../src/repositories/memory-repository.js';

describe('WsTicketStore discriminated union & scoping', () => {
  it('issues and consumes client/machine tickets with single-use burn and purpose isolation', () => {
    let now = 1_700_000_000_000;
    const store = new WsTicketStore(60_000, () => now);

    const client = store.issue('u-1', 'sess-1', 'client');
    expect(client.purpose).toBe('client');

    // Purpose mismatch still burns the ticket (single-use)
    const wrongPurpose = store.consume(client.ticket, 'machine');
    expect(wrongPurpose).toEqual({ ok: false, reason: 'purpose_mismatch' });
    expect(store.consume(client.ticket, 'client')).toEqual({
      ok: false,
      reason: 'invalid',
    });

    // Expiry check burns the ticket
    const machine = store.issue('u-1', 'sess-1', 'machine');
    now += 60_001;
    expect(store.consume(machine.ticket, 'machine')).toEqual({
      ok: false,
      reason: 'expired',
    });
    expect(store.consume(machine.ticket, 'machine')).toEqual({
      ok: false,
      reason: 'invalid',
    });
  });

  it('strictly scopes browser_live tickets and revokes them on session revocation', () => {
    const store = new WsTicketStore(60_000, () => 1_700_000_000_000);

    const live = store.issueBrowserLive({
      userId: 'u-1',
      authSessionId: 'auth-sess-1',
      threadId: 'thread-1',
      approvalId: 'approval-1',
      liveSessionId: 'live-1',
      mode: 'takeover',
    });
    expect(live.purpose).toBe('browser_live');

    // Cannot be consumed as client ticket (and burns it)
    expect(store.consume(live.ticket, 'client')).toEqual({
      ok: false,
      reason: 'purpose_mismatch',
    });

    const live2 = store.issueBrowserLive({
      userId: 'u-1',
      authSessionId: 'auth-sess-2',
      threadId: 'thread-2',
      approvalId: 'approval-2',
      liveSessionId: 'live-2',
      mode: 'view',
    });
    const consumed = store.consume(live2.ticket, 'browser_live');
    expect(consumed.ok).toBe(true);
    if (!consumed.ok) return;
    expect(consumed.payload).toMatchObject({
      purpose: 'browser_live',
      userId: 'u-1',
      authSessionId: 'auth-sess-2',
      threadId: 'thread-2',
      approvalId: 'approval-2',
      liveSessionId: 'live-2',
      mode: 'view',
    });
    // Single-use burn
    expect(store.consume(live2.ticket, 'browser_live')).toEqual({
      ok: false,
      reason: 'invalid',
    });

    // revokeBySessionId burns browser_live tickets matching authSessionId
    const live3 = store.issueBrowserLive({
      userId: 'u-1',
      authSessionId: 'auth-sess-3',
      threadId: 'thread-3',
      approvalId: 'approval-3',
      liveSessionId: 'live-3',
      mode: 'takeover',
    });
    const liveOther = store.issueBrowserLive({
      userId: 'u-1',
      authSessionId: 'auth-sess-other',
      threadId: 'thread-4',
      approvalId: 'approval-4',
      liveSessionId: 'live-4',
      mode: 'takeover',
    });
    store.revokeBySessionId('auth-sess-3');
    expect(store.consume(live3.ticket, 'browser_live')).toEqual({
      ok: false,
      reason: 'invalid',
    });
    expect(store.consume(liveOther.ticket, 'browser_live').ok).toBe(true);
  });
});

describe('public /api/auth/ws-ticket and logout revocation hook', () => {
  let serverCtx: BotsServerContext | null = null;

  afterEach(async () => {
    if (serverCtx) {
      await serverCtx.app.close();
      serverCtx = null;
    }
  });

  it('rejects purpose: browser_live on POST /api/auth/ws-ticket and invokes onSessionRevoked on logout', async () => {
    const onSessionRevoked = vi.fn();
    const env = parseServerEnv({
      NODE_ENV: 'test',
      HOST: '127.0.0.1',
      PORT: '0',
      SESSION_SECRET: 'test-session-secret-must-be-long-enough',
      ENABLE_DEV_LOGIN: 'true',
    });
    const repository = new InMemoryBotsRepository();
    serverCtx = await buildServer({ env, repository, onSessionRevoked });

    const regRes = await serverCtx.app.inject({
      method: 'POST',
      url: '/api/auth/register',
      payload: {
        email: 'handoff@example.com',
        password: 'password123',
        displayName: 'Handoff User',
      },
    });
    expect(regRes.statusCode).toBe(201);
    const { sessionToken } = regRes.json() as { sessionToken: string };
    const headers = { authorization: `Bearer ${sessionToken}` };

    const rejectRes = await serverCtx.app.inject({
      method: 'POST',
      url: '/api/auth/ws-ticket',
      headers,
      payload: { purpose: 'browser_live' },
    });
    expect(rejectRes.statusCode).toBe(400);
    expect(rejectRes.json()).toMatchObject({
      error: { code: 'VALIDATION_ERROR' },
    });

    const okRes = await serverCtx.app.inject({
      method: 'POST',
      url: '/api/auth/ws-ticket',
      headers,
      payload: { purpose: 'client' },
    });
    expect(okRes.statusCode).toBe(200);
    expect(okRes.json()).toMatchObject({ purpose: 'client' });

    const logoutRes = await serverCtx.app.inject({
      method: 'POST',
      url: '/api/auth/logout',
      headers,
    });
    expect(logoutRes.statusCode).toBe(200);
    expect(onSessionRevoked).toHaveBeenCalledTimes(1);
    expect(typeof onSessionRevoked.mock.calls[0]?.[0]).toBe('string');
  });
});
