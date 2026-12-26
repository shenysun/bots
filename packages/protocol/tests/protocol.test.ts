import { describe, expect, it } from 'vitest';
import {
  AuthSessionResponseSchema,
  BotDtoSchema,
  ConnectionReadyPayloadSchema,
  DesktopHostDtoSchema,
  DesktopHostModeSchema,
  ExecutionApprovalCategorySchema,
  ExecutionErrorCodeSchema,
  ExecutionStatusGetParamsSchema,
  ExecutionStatusGetResultSchema,
  ExecutionTargetUpdatedPayloadSchema,
  HealthResponseSchema,
  MachineToolArgsSchemas,
  MachineToolErrorCodeSchema,
  MachineToolNameSchema,
  MachineToolResultSchemas,
  MachineToServerFrameSchema,
  MachinesRemoveParamsSchema,
  MachinesToggleRemoteUseParamsSchema,
  MemoriesUpdateParamsSchema,
  MemoriesUpdateResultSchema,
  ModelTierStatusSchema,
  ModelTierStatusesSchema,
  ModelTierWarningCodeSchema,
  RegisterRequestSchema,
  ServerToMachineFrameSchema,
  SetDesktopHostModeInputSchema,
  SKILL_CONTENT_MAX_BYTES,
  SkillDtoSchema,
  SkillsDeleteParamsSchema,
  SkillsDeleteResultSchema,
  SkillsListResultSchema,
  SkillSlugSchema,
  SkillsUpdatedPayloadSchema,
  TicketPurposeSchema,
  WsFrameSchema,
  WsTicketResponseSchema,
  ChatMessagesListParamsSchema,
  ChatSubscribeParamsSchema,
  type WsEventMap,
  type WsMethodMap,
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

  it('requires sessionId for chat.messages.list and chat.subscribe', () => {
    expect(ChatMessagesListParamsSchema.safeParse({}).success).toBe(false);
    expect(
      ChatMessagesListParamsSchema.safeParse({ sessionId: 'bot-1' }).success,
    ).toBe(true);
    expect(ChatSubscribeParamsSchema.safeParse({}).success).toBe(false);
    expect(
      ChatSubscribeParamsSchema.safeParse({ sessionId: 'bot-1' }).success,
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

  it('validates optional defaultCwd on machine.hello and cloudSandboxStatus on execution status payloads', () => {
    const helloWithCwd = MachineToServerFrameSchema.parse({
      type: 'machine.hello',
      machineId: 'machine-1',
      label: 'MacBook Pro',
      platform: 'darwin',
      arch: 'arm64',
      appVersion: '0.1.0',
      defaultCwd: '/Users/alice',
    });
    expect(helloWithCwd.type).toBe('machine.hello');
    if (helloWithCwd.type === 'machine.hello') {
      expect(helloWithCwd.defaultCwd).toBe('/Users/alice');
    }

    expect(
      MachineToServerFrameSchema.safeParse({
        type: 'machine.hello',
        machineId: 'machine-1',
        label: 'MacBook\n# Injected Heading',
        platform: 'darwin',
        arch: 'arm64',
        appVersion: '0.1.0',
      }).success,
    ).toBe(false);
    expect(
      MachineToServerFrameSchema.safeParse({
        type: 'machine.hello',
        machineId: 'machine-1',
        label: 'MacBook Pro',
        platform: 'darwin',
        arch: 'arm64',
        appVersion: '0.1.0',
        defaultCwd: '/Users/alice\0/evil',
      }).success,
    ).toBe(false);

    expect(ExecutionStatusGetParamsSchema.parse({})).toEqual({});
    expect(ExecutionStatusGetParamsSchema.parse({ botId: 'bot-1' })).toEqual({
      botId: 'bot-1',
    });
    expect(
      ExecutionStatusGetParamsSchema.safeParse({ botId: 'x'.repeat(65) })
        .success,
    ).toBe(false);

    const cloudStatus = {
      kind: 'cloud_sandbox' as const,
      status: 'ready' as const,
      label: 'Personal Cloud Sandbox',
    };
    const desktopStatus = {
      kind: 'desktop_host' as const,
      status: 'connected' as const,
      label: `Desktop Host (${'M'.repeat(120)})`,
    };

    expect(
      ExecutionStatusGetResultSchema.parse({
        status: desktopStatus,
        cloudSandboxStatus: cloudStatus,
      }).cloudSandboxStatus,
    ).toEqual(cloudStatus);

    expect(
      ExecutionTargetUpdatedPayloadSchema.parse({
        status: desktopStatus,
        cloudSandboxStatus: cloudStatus,
      }).cloudSandboxStatus,
    ).toEqual(cloudStatus);

    expect(
      ConnectionReadyPayloadSchema.parse({
        user: {
          id: 'u-1',
          email: 'a@b.com',
          displayName: 'Alice',
          createdAt: '2026-01-01T00:00:00.000Z',
        },
        connectionId: 'conn-1',
        executionTargetStatus: desktopStatus,
        cloudSandboxStatus: cloudStatus,
      }).cloudSandboxStatus,
    ).toEqual(cloudStatus);
  });

  it('validates SkillSlugSchema, SkillDtoSchema, BotDto.skillIds default, and skill WS contracts', () => {
    expect(SkillSlugSchema.parse('code-review')).toBe('code-review');
    expect(SkillSlugSchema.parse('a')).toBe('a');
    expect(SkillSlugSchema.parse('a'.repeat(63))).toBe('a'.repeat(63));
    expect(SkillSlugSchema.safeParse('').success).toBe(false);
    expect(SkillSlugSchema.safeParse('-leading-dash').success).toBe(false);
    expect(SkillSlugSchema.safeParse('Upper_Case').success).toBe(false);
    expect(SkillSlugSchema.safeParse('path/traversal').success).toBe(false);
    expect(SkillSlugSchema.safeParse('../escape').success).toBe(false);
    expect(SkillSlugSchema.safeParse('a'.repeat(64)).success).toBe(false);

    const skill = SkillDtoSchema.parse({
      id: 'skill-1',
      name: 'Code Review Playbook',
      slug: 'code-review',
      description: 'Review PRs for standards and regressions',
      content: '# Steps\n1. Read diff\n2. Check tests',
      mountedBotIds: ['bot-1'],
      createdAt: '2026-01-01T00:00:00.000Z',
      updatedAt: '2026-01-01T00:00:00.000Z',
    });
    expect(skill.slug).toBe('code-review');
    expect(skill.mountedBotIds).toEqual(['bot-1']);

    // UTF-8 byte ceiling (32 KB) rejects oversized multibyte content even when char length < 32768
    const oversizedUtf8 = '技'.repeat(Math.floor(SKILL_CONTENT_MAX_BYTES / 3) + 1);
    expect(oversizedUtf8.length).toBeLessThan(SKILL_CONTENT_MAX_BYTES);
    expect(
      SkillDtoSchema.safeParse({ ...skill, content: oversizedUtf8 }).success,
    ).toBe(false);

    const bot = BotDtoSchema.parse({
      id: 'bot-1',
      userId: 'user-1',
      name: 'Prime',
      description: 'Main bot',
      avatar: 'sparkles',
      systemPrompt: 'Be helpful.',
      memoryNotes: '',
      executionEnabled: true,
      webSearchEnabled: true,
      targetPreference: 'auto',
      isDefault: true,
      createdAt: '2026-01-01T00:00:00.000Z',
      updatedAt: '2026-01-01T00:00:00.000Z',
    });
    expect(bot.skillIds).toEqual([]);

    const listRes: WsMethodMap['skills.list']['result'] =
      SkillsListResultSchema.parse({ skills: [skill] });
    expect(listRes.skills).toHaveLength(1);

    const delParams: WsMethodMap['skills.delete']['params'] =
      SkillsDeleteParamsSchema.parse({ skillId: 'skill-1' });
    expect(delParams.skillId).toBe('skill-1');

    const delRes: WsMethodMap['skills.delete']['result'] =
      SkillsDeleteResultSchema.parse({ deleted: true, skillId: 'skill-1' });
    expect(delRes.deleted).toBe(true);

    const updatedEvent: WsEventMap['skills.updated'] =
      SkillsUpdatedPayloadSchema.parse({ skills: [skill] });
    expect(updatedEvent.skills).toHaveLength(1);
  });

  it('validates browser_action approval category, BROWSER_UNAVAILABLE error code, and 4 browser machine tool schemas', () => {
    expect(ExecutionApprovalCategorySchema.parse('browser_action')).toBe(
      'browser_action',
    );
    expect(ExecutionErrorCodeSchema.parse('BROWSER_UNAVAILABLE')).toBe(
      'BROWSER_UNAVAILABLE',
    );
    expect(ExecutionErrorCodeSchema.parse('NETWORK_BLOCKED')).toBe(
      'NETWORK_BLOCKED',
    );
    expect(MachineToolErrorCodeSchema.parse('NETWORK_BLOCKED')).toBe(
      'NETWORK_BLOCKED',
    );

    for (const tool of [
      'browser_navigate',
      'browser_snapshot',
      'browser_screenshot',
      'browser_act',
    ] as const) {
      expect(MachineToolNameSchema.parse(tool)).toBe(tool);
    }

    expect(
      MachineToolArgsSchemas.browser_navigate.parse({
        action: 'goto',
        url: 'https://example.com',
        threadId: 'thread-1',
      }),
    ).toEqual({
      action: 'goto',
      url: 'https://example.com',
      threadId: 'thread-1',
    });
    expect(MachineToolArgsSchemas.browser_navigate.parse({})).toEqual({});
    expect(
      MachineToolArgsSchemas.browser_navigate.safeParse({
        action: 'invalid_action',
      }).success,
    ).toBe(false);

    expect(
      MachineToolResultSchemas.browser_navigate.parse({
        url: 'https://example.com',
        title: 'Example',
        activeTabId: 'tab-1',
        tabs: [
          {
            tabId: 'tab-1',
            url: 'https://example.com',
            title: 'Example',
            active: true,
          },
        ],
      }).activeTabId,
    ).toBe('tab-1');

    expect(
      MachineToolArgsSchemas.browser_snapshot.parse({
        tabId: 'tab-1',
        threadId: 'thread-1',
      }),
    ).toEqual({ tabId: 'tab-1', threadId: 'thread-1' });
    expect(
      MachineToolResultSchemas.browser_snapshot.parse({
        url: 'https://example.com',
        title: 'Example',
        activeTabId: 'tab-1',
        tabs: [
          {
            tabId: 'tab-1',
            url: 'https://example.com',
            title: 'Example',
            active: true,
          },
        ],
        snapshot: '- document [ref=e1]',
        truncated: false,
      }).snapshot,
    ).toBe('- document [ref=e1]');

    expect(
      MachineToolArgsSchemas.browser_screenshot.parse({
        fullPage: true,
        threadId: 'thread-1',
      }),
    ).toEqual({ fullPage: true, threadId: 'thread-1' });
    expect(
      MachineToolResultSchemas.browser_screenshot.parse({
        url: 'https://example.com',
        title: 'Example',
        mimeType: 'image/jpeg',
        base64: 'AAAA',
        width: 1280,
        height: 720,
      }).mimeType,
    ).toBe('image/jpeg');

    expect(
      MachineToolArgsSchemas.browser_act.parse({
        action: 'click',
        ref: 'e12',
        threadId: 'thread-1',
      }),
    ).toEqual({ action: 'click', ref: 'e12', threadId: 'thread-1' });
    expect(
      MachineToolArgsSchemas.browser_act.safeParse({
        action: 'evaluate',
        text: 'document.cookie',
      }).success,
    ).toBe(false);
    expect(
      MachineToolArgsSchemas.browser_act.safeParse({
        action: 'upload',
        ref: 'e1',
      }).success,
    ).toBe(false);
    expect(
      MachineToolResultSchemas.browser_act.parse({
        action: 'click',
        url: 'https://example.com',
        title: 'Example',
        activeTabId: 'tab-1',
      }).action,
    ).toBe('click');
  });

  it('validates HealthResponseSchema with optional storageMode and buildCommit', () => {
    expect(
      HealthResponseSchema.parse({
        ok: true,
        service: 'bots-server',
        devLoginEnabled: true,
      }),
    ).toEqual({
      ok: true,
      service: 'bots-server',
      devLoginEnabled: true,
    });

    expect(
      HealthResponseSchema.parse({
        ok: true,
        service: 'bots-server',
        devLoginEnabled: false,
        storageMode: 'memory',
        buildCommit: 'c3d694b',
      }),
    ).toEqual({
      ok: true,
      service: 'bots-server',
      devLoginEnabled: false,
      storageMode: 'memory',
      buildCommit: 'c3d694b',
    });

    expect(
      HealthResponseSchema.safeParse({
        ok: true,
        service: 'bots-server',
        devLoginEnabled: true,
        storageMode: 'sqlite',
      }).success,
    ).toBe(false);
    expect(
      HealthResponseSchema.safeParse({
        ok: true,
        service: 'bots-server',
        devLoginEnabled: true,
        buildCommit: '',
      }).success,
    ).toBe(false);
  });

  it('validates MemoriesUpdateParamsSchema, MemoriesUpdateResultSchema, and memories.update WS contract', () => {
    const validParams: WsMethodMap['memories.update']['params'] =
      MemoriesUpdateParamsSchema.parse({
        memoryId: 'mem-1',
        scope: 'user',
        content: '  Prefers concise Chinese replies  ',
      });
    expect(validParams).toEqual({
      memoryId: 'mem-1',
      scope: 'user',
      content: 'Prefers concise Chinese replies',
    });

    const botParams = MemoriesUpdateParamsSchema.parse({
      memoryId: 'm'.repeat(128),
      scope: 'bot',
      botId: 'bot-1',
      content: 'a'.repeat(2_000),
    });
    expect(botParams.memoryId).toHaveLength(128);
    expect(botParams.content).toHaveLength(2_000);

    // Reject empty/whitespace content, >2000-char content, and empty/>128-char memoryId
    expect(
      MemoriesUpdateParamsSchema.safeParse({
        memoryId: 'mem-1',
        scope: 'user',
        content: '',
      }).success,
    ).toBe(false);
    expect(
      MemoriesUpdateParamsSchema.safeParse({
        memoryId: 'mem-1',
        scope: 'user',
        content: '   \n\t  ',
      }).success,
    ).toBe(false);
    expect(
      MemoriesUpdateParamsSchema.safeParse({
        memoryId: 'mem-1',
        scope: 'user',
        content: 'a'.repeat(2_001),
      }).success,
    ).toBe(false);
    expect(
      MemoriesUpdateParamsSchema.safeParse({
        memoryId: '',
        scope: 'user',
        content: 'Valid content',
      }).success,
    ).toBe(false);
    expect(
      MemoriesUpdateParamsSchema.safeParse({
        memoryId: 'm'.repeat(129),
        scope: 'user',
        content: 'Valid content',
      }).success,
    ).toBe(false);

    const validResult: WsMethodMap['memories.update']['result'] =
      MemoriesUpdateResultSchema.parse({
        memory: {
          id: 'mem-1',
          scope: 'user',
          botId: null,
          content: 'Prefers concise Chinese replies',
          categories: ['preference'],
          createdAt: '2026-01-01T00:00:00.000Z',
          updatedAt: '2026-01-02T00:00:00.000Z',
        },
      });
    expect(validResult.memory.id).toBe('mem-1');
  });

  it('validates DesktopHostModeSchema and strict SetDesktopHostModeInputSchema', () => {
    expect(DesktopHostModeSchema.parse('desktop_host')).toBe('desktop_host');
    expect(DesktopHostModeSchema.parse('remote_only')).toBe('remote_only');
    expect(DesktopHostModeSchema.safeParse('cloud_only').success).toBe(false);
    expect(DesktopHostModeSchema.safeParse('').success).toBe(false);
    expect(DesktopHostModeSchema.safeParse(123).success).toBe(false);

    expect(
      SetDesktopHostModeInputSchema.parse({ hostMode: 'desktop_host' }),
    ).toEqual({ hostMode: 'desktop_host' });
    expect(
      SetDesktopHostModeInputSchema.parse({ hostMode: 'remote_only' }),
    ).toEqual({ hostMode: 'remote_only' });

    expect(SetDesktopHostModeInputSchema.safeParse({}).success).toBe(false);
    expect(
      SetDesktopHostModeInputSchema.safeParse({ hostMode: 'invalid' }).success,
    ).toBe(false);
    expect(
      SetDesktopHostModeInputSchema.safeParse({
        hostMode: 'remote_only',
        extra: true,
      }).success,
    ).toBe(false);
  });

  it('validates ModelTierWarningCodeSchema, ModelTierStatusSchema, ModelTierStatusesSchema, and optional ConnectionReadyPayload.modelTierStatuses', () => {
    for (const code of [
      'unmapped_tier',
      'missing_tool_use',
      'missing_vision',
      'non_chat_model',
    ] as const) {
      expect(ModelTierWarningCodeSchema.parse(code)).toBe(code);
    }
    expect(ModelTierWarningCodeSchema.safeParse('unknown_warning').success).toBe(
      false,
    );

    const parsedStatus = ModelTierStatusSchema.parse({
      configured: true,
      warnings: ['missing_vision'],
      rawModelId: 'secret-provider/model-v1',
    });
    expect(parsedStatus).toEqual({
      configured: true,
      warnings: ['missing_vision'],
    });
    expect(Object.keys(ModelTierStatusSchema.shape)).toEqual([
      'configured',
      'warnings',
    ]);

    const statuses = ModelTierStatusesSchema.parse({
      default: { configured: true, warnings: [] },
      fast: { configured: true, warnings: ['missing_vision'] },
      balanced: { configured: false, warnings: ['unmapped_tier'] },
      deep: { configured: true, warnings: ['missing_tool_use', 'missing_vision'] },
    });
    expect(statuses.balanced).toEqual({
      configured: false,
      warnings: ['unmapped_tier'],
    });

    // Reject partial modelTierStatuses objects (all four keys are required)
    expect(
      ModelTierStatusesSchema.safeParse({
        default: { configured: true, warnings: [] },
        fast: { configured: true, warnings: [] },
      }).success,
    ).toBe(false);
    expect(
      ModelTierStatusesSchema.safeParse({
        fast: { configured: true, warnings: [] },
        balanced: { configured: true, warnings: [] },
        deep: { configured: true, warnings: [] },
      }).success,
    ).toBe(false);

    const baseReady = {
      user: {
        id: 'u-1',
        email: 'a@b.com',
        displayName: 'Alice',
        createdAt: '2026-01-01T00:00:00.000Z',
      },
      connectionId: 'conn-1',
    };
    const withoutStatuses: WsEventMap['connection.ready'] =
      ConnectionReadyPayloadSchema.parse(baseReady);
    expect(withoutStatuses.modelTierStatuses).toBeUndefined();

    const withStatuses: WsEventMap['connection.ready'] =
      ConnectionReadyPayloadSchema.parse({
        ...baseReady,
        modelTierStatuses: statuses,
      });
    expect(withStatuses.modelTierStatuses).toEqual(statuses);
    expect(JSON.stringify(withStatuses.modelTierStatuses)).not.toContain(
      'rawModelId',
    );
  });
});
