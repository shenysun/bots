import { describe, expect, it } from 'vitest';
import {
  TurnModelTierOverrideSchema,
  TurnOverridesSchema,
  TurnTargetOverrideSchema,
} from '../src/chat-overrides.js';
import {
  ChatPendingUpdatedPayloadSchema,
  PendingChatMessageSchema,
} from '../src/chat-pending.js';
import {
  ChatSendParamsSchema,
  ChatSendResultSchema,
} from '../src/chat-send.js';
import * as wsModule from '../src/ws.js';
import * as indexModule from '../src/index.js';
import type { WsEventMap, WsMethodMap } from '../src/index.js';

describe('TurnOverrides protocol schemas', () => {
  it('validates TurnModelTierOverrideSchema tiers and explicit null default override', () => {
    expect(TurnModelTierOverrideSchema.parse('fast')).toBe('fast');
    expect(TurnModelTierOverrideSchema.parse('balanced')).toBe('balanced');
    expect(TurnModelTierOverrideSchema.parse('deep')).toBe('deep');
    expect(TurnModelTierOverrideSchema.parse(null)).toBeNull();

    expect(TurnModelTierOverrideSchema.safeParse('ultra').success).toBe(false);
    expect(TurnModelTierOverrideSchema.safeParse('').success).toBe(false);
    expect(TurnModelTierOverrideSchema.safeParse(undefined).success).toBe(false);
  });

  it('validates TurnTargetOverrideSchema and rejects preferredMachineId with cloud_only', () => {
    expect(
      TurnTargetOverrideSchema.parse({ targetPreference: 'cloud_only' }),
    ).toEqual({ targetPreference: 'cloud_only' });

    expect(
      TurnTargetOverrideSchema.parse({
        targetPreference: 'cloud_only',
        preferredMachineId: null,
      }),
    ).toEqual({
      targetPreference: 'cloud_only',
      preferredMachineId: null,
    });

    expect(
      TurnTargetOverrideSchema.parse({
        targetPreference: 'prefer_desktop',
        preferredMachineId: '  machine-studio  ',
      }),
    ).toEqual({
      targetPreference: 'prefer_desktop',
      preferredMachineId: 'machine-studio',
    });

    expect(
      TurnTargetOverrideSchema.parse({
        targetPreference: 'auto',
        preferredMachineId: null,
      }),
    ).toEqual({
      targetPreference: 'auto',
      preferredMachineId: null,
    });

    expect(
      TurnTargetOverrideSchema.safeParse({
        targetPreference: 'cloud_only',
        preferredMachineId: 'machine-studio',
      }).success,
    ).toBe(false);

    expect(
      TurnTargetOverrideSchema.safeParse({
        targetPreference: 'prefer_desktop',
        preferredMachineId: '   ',
      }).success,
    ).toBe(false);

    expect(
      TurnTargetOverrideSchema.safeParse({
        targetPreference: 'prefer_desktop',
        preferredMachineId: 'm'.repeat(65),
      }).success,
    ).toBe(false);
  });

  it('requires at least one defined field on TurnOverridesSchema including modelTier: null', () => {
    expect(TurnOverridesSchema.safeParse({}).success).toBe(false);
    expect(
      TurnOverridesSchema.safeParse({
        skillSlug: undefined,
        target: undefined,
        modelTier: undefined,
      }).success,
    ).toBe(false);

    expect(TurnOverridesSchema.parse({ modelTier: null })).toEqual({
      modelTier: null,
    });

    expect(
      TurnOverridesSchema.parse({
        skillSlug: '  deploy-checklist  ',
        target: {
          targetPreference: 'prefer_desktop',
          preferredMachineId: 'machine-1',
        },
        modelTier: 'deep',
      }),
    ).toEqual({
      skillSlug: 'deploy-checklist',
      target: {
        targetPreference: 'prefer_desktop',
        preferredMachineId: 'machine-1',
      },
      modelTier: 'deep',
    });

    expect(
      TurnOverridesSchema.safeParse({ skillSlug: 'INVALID_SLUG' }).success,
    ).toBe(false);
  });

  it('round-trips turnOverrides on PendingChatMessageSchema and optional error on ChatPendingUpdatedPayloadSchema', () => {
    const pending = PendingChatMessageSchema.parse({
      id: 'pending-1',
      sessionId: 'bot-1',
      content: 'Run tests on desktop',
      turnOverrides: {
        skillSlug: 'run-tests',
        target: {
          targetPreference: 'prefer_desktop',
          preferredMachineId: 'machine-1',
        },
        modelTier: 'fast',
      },
      createdAt: '2026-12-26T00:00:00.000Z',
    });
    expect(pending.turnOverrides).toEqual({
      skillSlug: 'run-tests',
      target: {
        targetPreference: 'prefer_desktop',
        preferredMachineId: 'machine-1',
      },
      modelTier: 'fast',
    });

    expect(
      PendingChatMessageSchema.safeParse({
        id: 'pending-2',
        sessionId: 'bot-1',
        content: 'Bad override',
        turnOverrides: {},
        createdAt: '2026-12-26T00:00:00.000Z',
      }).success,
    ).toBe(false);

    const drainedWithError = ChatPendingUpdatedPayloadSchema.parse({
      sessionId: 'bot-1',
      pendingMessage: null,
      error: {
        code: 'VALIDATION_ERROR',
        message: 'Skill "run-tests" is no longer mounted',
      },
    });
    expect(drainedWithError.pendingMessage).toBeNull();
    expect(drainedWithError.error).toEqual({
      code: 'VALIDATION_ERROR',
      message: 'Skill "run-tests" is no longer mounted',
    });

    const clearedWithoutError = ChatPendingUpdatedPayloadSchema.parse({
      sessionId: 'bot-1',
      pendingMessage: null,
    });
    expect(clearedWithoutError.error).toBeUndefined();

    expect(
      ChatPendingUpdatedPayloadSchema.safeParse({
        sessionId: 'bot-1',
        pendingMessage: null,
        error: { code: 'UNKNOWN_CODE', message: 'nope' },
      }).success,
    ).toBe(false);
  });

  it('round-trips turnOverrides through ChatSendParamsSchema and ChatSendResultSchema', () => {
    const params: WsMethodMap['chat.send']['params'] =
      ChatSendParamsSchema.parse({
        sessionId: 'bot-1',
        content: '  Check logs  ',
        turnOverrides: {
          skillSlug: 'log-audit',
          target: { targetPreference: 'cloud_only' },
          modelTier: null,
        },
      });
    expect(params).toEqual({
      sessionId: 'bot-1',
      content: 'Check logs',
      turnOverrides: {
        skillSlug: 'log-audit',
        target: { targetPreference: 'cloud_only' },
        modelTier: null,
      },
    });

    // Attachment-only send with turnOverrides is valid
    expect(
      ChatSendParamsSchema.safeParse({
        sessionId: 'bot-1',
        content: '',
        attachmentIds: ['att-1'],
        turnOverrides: { modelTier: 'deep' },
      }).success,
    ).toBe(true);

    // Empty content without attachments is still rejected even when turnOverrides is set
    expect(
      ChatSendParamsSchema.safeParse({
        sessionId: 'bot-1',
        content: '   ',
        turnOverrides: { modelTier: 'deep' },
      }).success,
    ).toBe(false);

    // Invalid turnOverrides is rejected on chat.send
    expect(
      ChatSendParamsSchema.safeParse({
        sessionId: 'bot-1',
        content: 'hello',
        turnOverrides: {
          target: {
            targetPreference: 'cloud_only',
            preferredMachineId: 'machine-1',
          },
        },
      }).success,
    ).toBe(false);

    const result: WsMethodMap['chat.send']['result'] =
      ChatSendResultSchema.parse({
        runId: null,
        sessionId: 'bot-1',
        queued: true,
        pendingMessage: {
          id: 'pending-1',
          sessionId: 'bot-1',
          content: 'Check logs',
          turnOverrides: { modelTier: 'balanced' },
          createdAt: '2026-12-26T00:00:00.000Z',
        },
      });
    expect(result.pendingMessage?.turnOverrides).toEqual({
      modelTier: 'balanced',
    });

    const pendingEvent: WsEventMap['chat.pending.updated'] =
      ChatPendingUpdatedPayloadSchema.parse({
        sessionId: 'bot-1',
        pendingMessage: null,
        error: { code: 'VALIDATION_ERROR', message: 'Invalid override' },
      });
    expect(pendingEvent.error?.code).toBe('VALIDATION_ERROR');
  });

  it('evaluates the protocol module chain acyclically and re-exports schemas from ws and index', async () => {
    const [overridesMod, pendingMod, sendMod, wsMod, indexMod] =
      await Promise.all([
        import('../src/chat-overrides.js'),
        import('../src/chat-pending.js'),
        import('../src/chat-send.js'),
        import('../src/ws.js'),
        import('../src/index.js'),
      ]);

    expect(wsModule.TurnOverridesSchema).toBe(overridesMod.TurnOverridesSchema);
    expect(indexModule.TurnOverridesSchema).toBe(
      overridesMod.TurnOverridesSchema,
    );
    expect(wsMod.ChatSendParamsSchema).toBe(sendMod.ChatSendParamsSchema);
    expect(indexMod.ChatSendParamsSchema).toBe(sendMod.ChatSendParamsSchema);
    expect(wsMod.ChatSendResultSchema).toBe(sendMod.ChatSendResultSchema);
    expect(indexMod.ChatSendResultSchema).toBe(sendMod.ChatSendResultSchema);
    expect(wsMod.PendingChatMessageSchema).toBe(
      pendingMod.PendingChatMessageSchema,
    );
    expect(indexMod.ChatPendingUpdatedPayloadSchema).toBe(
      pendingMod.ChatPendingUpdatedPayloadSchema,
    );
  });
});
