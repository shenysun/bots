import { randomBytes } from 'node:crypto';
import type { TicketPurpose } from '@bots/protocol';

export interface WsTicketPayload {
  readonly userId: string;
  readonly sessionId: string;
  readonly purpose: TicketPurpose;
  readonly expiresAt: Date;
}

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
    purpose: TicketPurpose = 'client',
  ): { ticket: string; expiresAt: Date; purpose: TicketPurpose } {
    this.pruneExpired();
    const ticket = randomBytes(32).toString('base64url');
    const expiresAt = new Date(this.now() + this.ttlMs);
    this.tickets.set(ticket, { userId, sessionId, purpose, expiresAt });
    return { ticket, expiresAt, purpose };
  }

  consume(
    ticket: string,
    expectedPurpose: TicketPurpose = 'client',
  ):
    | { ok: true; payload: WsTicketPayload }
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
    return { ok: true, payload: entry };
  }

  revokeBySessionId(sessionId: string): void {
    for (const [key, entry] of this.tickets) {
      if (entry.sessionId === sessionId) {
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
