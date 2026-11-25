import { describe, expect, it } from 'vitest';
import {
  AuthSessionResponseSchema,
  DesktopHostDtoSchema,
  MachineToServerFrameSchema,
  MachinesRemoveParamsSchema,
  MachinesToggleRemoteUseParamsSchema,
  RegisterRequestSchema,
  ServerToMachineFrameSchema,
  TicketPurposeSchema,
  WsFrameSchema,
  WsTicketResponseSchema,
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

  it('validates AuthSessionResponse with optional sessionToken and TicketPurpose', () => {
    const user = {
      id: 'u-1',
      email: 'alice@example.com',
      displayName: 'Alice',
      createdAt: '2026-01-01T00:00:00.000Z',
    };

    expect(AuthSessionResponseSchema.parse({ user }).sessionToken).toBeUndefined();
    expect(
      AuthSessionResponseSchema.parse({ user, sessionToken: 'tok_123' })
        .sessionToken,
    ).toBe('tok_123');
    expect(
      AuthSessionResponseSchema.safeParse({ user, sessionToken: '' }).success,
    ).toBe(false);

    expect(TicketPurposeSchema.parse('client')).toBe('client');
    expect(TicketPurposeSchema.parse('machine')).toBe('machine');
    expect(TicketPurposeSchema.safeParse('other').success).toBe(false);

    expect(
      WsTicketResponseSchema.parse({
        ticket: 't-1',
        expiresAt: '2026-01-01T00:01:00.000Z',
        purpose: 'machine',
      }).purpose,
    ).toBe('machine');
  });

  it('validates DesktopHostDto, machine bridge frames, and machine RPC params', () => {
    const host = DesktopHostDtoSchema.parse({
      id: 'host-1',
      machineId: 'machine-1',
      label: 'MacBook Pro',
      platform: 'darwin',
      arch: 'arm64',
      appVersion: '0.1.0',
      online: true,
      remoteUseEnabled: true,
      lastSeenAt: '2026-01-01T00:00:00.000Z',
      createdAt: '2026-01-01T00:00:00.000Z',
      updatedAt: '2026-01-01T00:00:00.000Z',
    });
    expect(host.platform).toBe('darwin');

    const hello = MachineToServerFrameSchema.parse({
      type: 'machine.hello',
      machineId: 'machine-1',
      label: 'MacBook Pro',
      platform: 'darwin',
      arch: 'arm64',
      appVersion: '0.1.0',
    });
    expect(hello.type).toBe('machine.hello');

    const ack = ServerToMachineFrameSchema.parse({
      type: 'machine.hello.ack',
      machine: host,
      generation: 1,
    });
    expect(ack.type).toBe('machine.hello.ack');

    expect(
      MachinesToggleRemoteUseParamsSchema.safeParse({
        machineId: 'machine-1',
        enabled: false,
      }).success,
    ).toBe(true);
    expect(
      MachinesRemoveParamsSchema.safeParse({ machineId: '' }).success,
    ).toBe(false);
  });
});
