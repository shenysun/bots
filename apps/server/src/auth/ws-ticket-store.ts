import { randomBytes } from 'node:crypto';

export interface WsTicketPayload {
  userId: string;
  sessionId: string;
  expiresAt: Date;
}

export class WsTicketStore {
  private readonly tickets = new Map<string, WsTicketPayload>();
  private readonly ttlMs: number;

  constructor(ttlMs = 30_000) {
    this.ttlMs = ttlMs;
  }

  issue(userId: string, sessionId: string): { ticket: string; expiresAt: Date } {
    this.pruneExpired();
    const ticket = randomBytes(32).toString('base64url');
    const expiresAt = new Date(Date.now() + this.ttlMs);
    this.tickets.set(ticket, { userId, sessionId, expiresAt });
    return { ticket, expiresAt };
  }

  consume(
    ticket: string,
  ):
    | { ok: true; payload: WsTicketPayload }
    | { ok: false; reason: 'invalid' | 'expired' } {
    const entry = this.tickets.get(ticket);
    if (!entry) {
      return { ok: false, reason: 'invalid' };
    }
    // Single-use: delete immediately before checking expiration
    this.tickets.delete(ticket);

    if (entry.expiresAt.getTime() <= Date.now()) {
      return { ok: false, reason: 'expired' };
    }
    return { ok: true, payload: entry };
  }

  private pruneExpired(): void {
    const now = Date.now();
    for (const [key, entry] of this.tickets) {
      if (entry.expiresAt.getTime() <= now) {
        this.tickets.delete(key);
      }
    }
  }
}
