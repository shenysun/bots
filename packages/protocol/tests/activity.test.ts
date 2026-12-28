import { describe, expect, it } from 'vitest';
import {
  ActivityItemSchema,
  ActivityItemStatusSchema,
  ActivityListParamsSchema,
  ActivityListResultSchema,
  ActivityUpdatedPayloadSchema,
  AttentionItemSchema,
  AttentionListResultSchema,
  AttentionUpdatedPayloadSchema,
  MachineActivityNotifiedFrameSchema,
  PushCapabilitySchema,
  PushSubscriptionInputSchema,
  PushSubscribeResultSchema,
  PushUnsubscribeParamsSchema,
  PushUnsubscribeResultSchema,
  ServerToMachineFrameSchema,
  type WsEventMap,
  type WsMethodMap,
} from '../src/index.js';

const NOW = '2026-12-23T15:30:00.000Z';

describe('Attention Inbox, Activity Feed, and Push protocol schemas', () => {
  it('round-trips AttentionItemSchema and rejects malformed payloads', () => {
    const valid = {
      kind: 'execution_approval' as const,
      approvalId: 'appr-1',
      sessionId: 'sess-1',
      runId: 'run-1',
      machineId: 'mach-1',
      machineLabel: 'MacBook Pro',
      toolName: 'shell',
      category: 'shell' as const,
      summary: 'rm -rf dist',
      expiresAt: NOW,
      createdAt: NOW,
    };

    expect(AttentionItemSchema.parse(valid)).toEqual(valid);
    expect(AttentionListResultSchema.parse({ items: [valid] })).toEqual({
      items: [valid],
    });
    expect(AttentionUpdatedPayloadSchema.parse({ items: [valid] })).toEqual({
      items: [valid],
    });

    // Reject speculative handoff variant
    expect(
      AttentionItemSchema.safeParse({
        ...valid,
        kind: 'handoff',
      }).success,
    ).toBe(false);

    // Reject missing required metadata
    expect(
      AttentionItemSchema.safeParse({
        ...valid,
        approvalId: '',
      }).success,
    ).toBe(false);
    expect(
      AttentionItemSchema.safeParse({
        ...valid,
        category: 'unknown_category',
      }).success,
    ).toBe(false);
  });

  it('validates all ActivityItemStatusSchema values and round-trips ActivityItemSchema', () => {
    const statuses = [
      'running',
      'succeeded',
      'failed',
      'skipped_busy',
      'rate_limited',
      'missed',
      'aborted',
      'target_missing',
      'budget_stopped',
    ] as const;

    for (const status of statuses) {
      expect(ActivityItemStatusSchema.parse(status)).toBe(status);
    }
    expect(ActivityItemStatusSchema.safeParse('pending').success).toBe(false);

    const item = {
      id: 'rr-1',
      routineId: 'routine-1',
      routineName: 'Morning Digest',
      triggerKind: 'schedule' as const,
      status: 'succeeded' as const,
      chatRunId: 'chat-run-1',
      targetType: 'bot' as const,
      targetId: 'bot-1',
      summary: 'Sent morning summary',
      errorMessage: null,
      triggeredAt: NOW,
      finishedAt: NOW,
      durationMs: 1240,
    };

    expect(ActivityItemSchema.parse(item)).toEqual(item);
    expect(
      ActivityItemSchema.parse({
        ...item,
        triggerKind: 'manual',
        status: 'rate_limited',
        chatRunId: null,
        targetType: null,
        targetId: null,
        summary: null,
        errorMessage: 'Hourly quota exceeded',
        finishedAt: null,
        durationMs: null,
      }).triggerKind,
    ).toBe('manual');

    expect(ActivityListParamsSchema.parse({ limit: 50, status: 'failed' })).toEqual({
      limit: 50,
      status: 'failed',
    });
    expect(ActivityListParamsSchema.safeParse({ limit: 0 }).success).toBe(false);
    expect(ActivityListParamsSchema.safeParse({ limit: 201 }).success).toBe(false);
    expect(ActivityListResultSchema.parse({ items: [item] })).toEqual({
      items: [item],
    });
    expect(ActivityUpdatedPayloadSchema.parse({ item })).toEqual({ item });
  });

  it('validates PushCapabilitySchema and PushSubscriptionInputSchema', () => {
    const capability = {
      configured: true,
      vapidPublicKey: 'BEl62iUYgUivxIkv69yViEuiBIa',
      subscribed: true,
      subscriptionCount: 1,
    };
    expect(PushCapabilitySchema.parse(capability)).toEqual(capability);
    expect(
      PushCapabilitySchema.parse({
        configured: false,
        vapidPublicKey: null,
      }),
    ).toEqual({
      configured: false,
      vapidPublicKey: null,
    });

    const input = {
      endpoint: 'https://fcm.googleapis.com/fcm/send/abc123',
      keys: {
        p256dh: 'BNcRdreALRFXTkOOUHK1EtK2wtaz5Ry4YfYCA_0QTpQtUbVlUls0VJXg7A8u',
        auth: 'tBHItJI5svbpez7KI4CCXg',
      },
      deviceLabel: 'Chrome on macOS',
    };
    expect(PushSubscriptionInputSchema.parse(input)).toEqual(input);

    // Reject non-HTTPS or malformed endpoints
    expect(
      PushSubscriptionInputSchema.safeParse({
        ...input,
        endpoint: 'http://insecure.example.com/push',
      }).success,
    ).toBe(false);
    expect(
      PushSubscriptionInputSchema.safeParse({
        ...input,
        endpoint: 'not-a-url',
      }).success,
    ).toBe(false);
    expect(
      PushSubscriptionInputSchema.safeParse({
        ...input,
        keys: { p256dh: '', auth: 'ok' },
      }).success,
    ).toBe(false);

    expect(
      PushSubscribeResultSchema.parse({
        subscribed: true,
        subscriptionId: 'sub-1',
        capability,
      }).subscribed,
    ).toBe(true);
    expect(
      PushUnsubscribeParamsSchema.parse({
        endpoint: input.endpoint,
      }).endpoint,
    ).toBe(input.endpoint);
    expect(
      PushUnsubscribeResultSchema.parse({
        removed: true,
        capability,
      }).removed,
    ).toBe(true);
  });

  it('validates machine.activity.notified frame in ServerToMachineFrameSchema', () => {
    const frame = {
      type: 'machine.activity.notified' as const,
      eventId: 'evt-1',
      kind: 'routine_failed' as const,
      routineId: 'routine-1',
      routineName: 'Nightly Backup',
      sessionId: 'sess-1',
      summary: 'Backup exited with status 1',
      occurredAt: NOW,
    };

    expect(MachineActivityNotifiedFrameSchema.parse(frame)).toEqual(frame);
    expect(ServerToMachineFrameSchema.parse(frame)).toEqual(frame);
    expect(
      MachineActivityNotifiedFrameSchema.safeParse({
        ...frame,
        kind: 'routine_succeeded',
      }).success,
    ).toBe(false);
  });

  it('exposes new RPC methods and WS events on WsMethodMap and WsEventMap', () => {
    type ActivityMethods = Pick<
      WsMethodMap,
      | 'attention.list'
      | 'activity.list'
      | 'push.status'
      | 'push.subscribe'
      | 'push.unsubscribe'
    >;
    const methodKeys: Array<keyof ActivityMethods> = [
      'attention.list',
      'activity.list',
      'push.status',
      'push.subscribe',
      'push.unsubscribe',
    ];
    expect(methodKeys).toHaveLength(5);

    type ActivityEvents = Pick<
      WsEventMap,
      'attention.updated' | 'activity.updated'
    >;
    const eventKeys: Array<keyof ActivityEvents> = [
      'attention.updated',
      'activity.updated',
    ];
    expect(eventKeys).toHaveLength(2);
  });
});
