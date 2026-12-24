import { randomBytes } from 'node:crypto';
import type { BrowserLiveMode, TicketPurpose } from '@bots/protocol';

export interface ClientWsTicketPayload {
  readonly purpose: 'client';
  readonly userId: string;
  readonly sessionId: string;
  readonly expiresAt: Date;
}

export interface MachineWsTicketPayload {
  readonly purpose: 'machine';
  readonly userId: string;
  readonly sessionId: string;
  readonly expiresAt: Date;
}

export interface BrowserLiveWsTicketPayload {
  readonly purpose: 'browser_live';
  readonly userId: string;
  readonly authSessionId: string;
  readonly threadId: string;
  readonly approvalId: string;
  readonly liveSessionId: string;
  readonly mode: BrowserLiveMode;
  readonly expiresAt: Date;
}

export type WsTicketPayload =
  | ClientWsTicketPayload
  | MachineWsTicketPayload
  | BrowserLiveWsTicketPayload;

export type ConsumeTicketFailureReason =
  | 'invalid'
  | 'expired'
  | 'purpose_mismatch';

export class WsTicketStore {
  private readonly tickets = new Map<string, WsTicketPayload>();
  private readonly ttlMs: number;
  private readonly now: () => number;

  constructor(ttlMs = 60_000, now: () => number = Date.now) {
    this.ttlMs = ttlMs;
    this.now = now;
  }

  issue(
    userId: string,
    sessionId: string,
    purpose: 'client' | 'machine' = 'client',
  ): { ticket: string; expiresAt: Date; purpose: 'client' | 'machine' } {
    this.pruneExpired();
    const ticket = randomBytes(32).toString('base64url');
    const expiresAt = new Date(this.now() + this.ttlMs);
    this.tickets.set(ticket, { purpose, userId, sessionId, expiresAt });
    return { ticket, expiresAt, purpose };
  }

  issueBrowserLive(
    params: Omit<BrowserLiveWsTicketPayload, 'purpose' | 'expiresAt'>,
  ): { ticket: string; expiresAt: Date; purpose: 'browser_live' } {
    this.pruneExpired();
    const ticket = randomBytes(32).toString('base64url');
    const expiresAt = new Date(this.now() + this.ttlMs);
    this.tickets.set(ticket, {
      purpose: 'browser_live',
      userId: params.userId,
      authSessionId: params.authSessionId,
      threadId: params.threadId,
      approvalId: params.approvalId,
      liveSessionId: params.liveSessionId,
      mode: params.mode,
      expiresAt,
    });
    return { ticket, expiresAt, purpose: 'browser_live' };
  }

  consume<P extends TicketPurpose = 'client'>(
    ticket: string,
    expectedPurpose: P = 'client' as P,
  ):
    | { ok: true; payload: Extract<WsTicketPayload, { purpose: P }> }
    | { ok: false; reason: ConsumeTicketFailureReason } {
    const entry = this.tickets.get(ticket);
    if (!entry) {
      return { ok: false, reason: 'invalid' };
    }
    // Single-use: burn immediately before checking expiration or purpose
    this.tickets.delete(ticket);

    if (entry.expiresAt.getTime() <= this.now()) {
      return { ok: false, reason: 'expired' };
    }
    if (entry.purpose !== expectedPurpose) {
      return { ok: false, reason: 'purpose_mismatch' };
    }
    return {
      ok: true,
      payload: entry as Extract<WsTicketPayload, { purpose: P }>,
    };
  }

  revokeBySessionId(sessionId: string): void {
    for (const [key, entry] of this.tickets) {
      const matches =
        entry.purpose === 'browser_live'
          ? entry.authSessionId === sessionId
          : entry.sessionId === sessionId;
      if (matches) {
        this.tickets.delete(key);
      }
    }
  }

  private pruneExpired(): void {
    const currentNow = this.now();
    for (const [key, entry] of this.tickets) {
      if (entry.expiresAt.getTime() <= currentNow) {
        this.tickets.delete(key);
      }
    }
  }
}
