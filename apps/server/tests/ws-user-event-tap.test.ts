import { describe, expect, it, vi } from 'vitest';
import type { WebSocket } from 'ws';
import { WsConnectionRegistry } from '../src/ws/connection.js';

function createFakeSocket(): WebSocket {
  return {
    readyState: 1,
    OPEN: 1,
    send: vi.fn(),
    close: vi.fn(),
  } as unknown as WebSocket;
}

describe('WsConnectionRegistry.subscribeUserEvents', () => {
  it('delivers frames even when zero WS sockets are connected', () => {
    const registry = new WsConnectionRegistry();
    const received: Array<{ userId: string; event: string; payload: unknown }> = [];
    const unsubscribe = registry.subscribeUserEvents((userId, frame) => {
      received.push({ userId, event: frame.event, payload: frame.payload });
    });

    const sent = registry.broadcastToUser('user-1', 'groups.deleted', {
      groupId: 'group-1',
    });
    expect(sent).toBe(0);
    expect(received).toEqual([
      {
        userId: 'user-1',
        event: 'groups.deleted',
        payload: { groupId: 'group-1' },
      },
    ]);

    unsubscribe();
    registry.broadcastToUser('user-1', 'groups.deleted', { groupId: 'group-2' });
    expect(received).toHaveLength(1);
  });

  it('isolates throwing listeners so other listeners and WS delivery still succeed', () => {
    const registry = new WsConnectionRegistry();
    const socket = createFakeSocket();
    registry.register({
      connectionId: 'conn-1',
      userId: 'user-1',
      sessionId: 'sess-1',
      socket,
    });

    registry.subscribeUserEvents(() => {
      throw new Error('channel listener boom');
    });
    const healthy = vi.fn();
    registry.subscribeUserEvents(healthy);

    const sent = registry.broadcastToUser('user-1', 'bots.deleted', {
      botId: 'bot-1',
    });
    expect(sent).toBe(1);
    expect(healthy).toHaveBeenCalledTimes(1);
    expect(socket.send).toHaveBeenCalledTimes(1);
  });
});
