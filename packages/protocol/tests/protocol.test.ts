import { describe, expect, it } from 'vitest';
import {
  RegisterRequestSchema,
  WsFrameSchema,
  ThreadsListParamsSchema,
} from '../src/index.js';

describe('@bots/protocol', () => {
  it('parses valid req, res, and event frames', () => {
    const req = WsFrameSchema.parse({
      type: 'req',
      id: 'req-1',
      method: 'bots.list',
      params: {},
    });
    expect(req.type).toBe('req');

    const res = WsFrameSchema.parse({
      type: 'res',
      id: 'req-1',
      ok: true,
      data: { bots: [] },
    });
    expect(res.type).toBe('res');

    const event = WsFrameSchema.parse({
      type: 'event',
      event: 'connection.ready',
      seq: 1,
      payload: { connectionId: 'c1' },
    });
    expect(event.type).toBe('event');
  });

  it('rejects invalid frame types', () => {
    const result = WsFrameSchema.safeParse({
      type: 'unknown',
      id: '1',
    });
    expect(result.success).toBe(false);
  });

  it('validates registration email and password constraints', () => {
    expect(
      RegisterRequestSchema.safeParse({
        email: 'bad-email',
        password: 'short',
      }).success,
    ).toBe(false);

    const ok = RegisterRequestSchema.parse({
      email: 'alice@example.com',
      password: 'password123',
    });
    expect(ok.email).toBe('alice@example.com');
  });

  it('requires botId for threads.list', () => {
    expect(ThreadsListParamsSchema.safeParse({}).success).toBe(false);
    expect(
      ThreadsListParamsSchema.safeParse({ botId: 'bot-1' }).success,
    ).toBe(true);
  });
});
