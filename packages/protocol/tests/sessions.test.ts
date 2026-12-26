import { describe, expect, it } from 'vitest';
import {
  BotDtoSchema,
  GroupDtoSchema,
  SessionsArchiveParamsSchema,
  SessionsArchiveResultSchema,
  type WsMethodMap,
} from '../src/index.js';

const baseBot = {
  id: 'bot-1',
  userId: 'user-1',
  name: 'Prime',
  description: 'Default assistant',
  avatar: 'bot',
  systemPrompt: 'Be helpful.',
  memoryNotes: '',
  executionEnabled: true,
  webSearchEnabled: true,
  targetPreference: 'auto' as const,
  isDefault: true,
  createdAt: '2026-12-26T00:00:00.000Z',
  updatedAt: '2026-12-26T00:00:00.000Z',
};

const baseGroup = {
  id: 'group-1',
  userId: 'user-1',
  name: 'Core Team',
  description: 'Multi-bot group',
  memberBotIds: ['bot-1'],
  createdAt: '2026-12-26T00:00:00.000Z',
  updatedAt: '2026-12-26T00:00:00.000Z',
};

describe('sessions archive protocol contracts', () => {
  it('accepts omitted, null, and ISO timestamp archivedAt on BotDto and GroupDto', () => {
    expect(BotDtoSchema.parse(baseBot).archivedAt).toBeUndefined();
    expect(BotDtoSchema.parse({ ...baseBot, archivedAt: null }).archivedAt).toBeNull();
    expect(
      BotDtoSchema.parse({
        ...baseBot,
        archivedAt: '2026-12-26T01:00:00.000Z',
      }).archivedAt,
    ).toBe('2026-12-26T01:00:00.000Z');

    expect(GroupDtoSchema.parse(baseGroup).archivedAt).toBeUndefined();
    expect(GroupDtoSchema.parse({ ...baseGroup, archivedAt: null }).archivedAt).toBeNull();
    expect(
      GroupDtoSchema.parse({
        ...baseGroup,
        archivedAt: '2026-12-26T01:00:00.000Z',
      }).archivedAt,
    ).toBe('2026-12-26T01:00:00.000Z');

    expect(
      BotDtoSchema.safeParse({ ...baseBot, archivedAt: 123 }).success,
    ).toBe(false);
    expect(
      GroupDtoSchema.safeParse({ ...baseGroup, archivedAt: true }).success,
    ).toBe(false);
  });

  it('validates sessions.archive params, result, and WsMethodMap registration', () => {
    const params: WsMethodMap['sessions.archive']['params'] =
      SessionsArchiveParamsSchema.parse({
        sessionId: '  bot-2  ',
        archived: true,
      });
    expect(params).toEqual({ sessionId: 'bot-2', archived: true });

    const botResult: WsMethodMap['sessions.archive']['result'] =
      SessionsArchiveResultSchema.parse({
        sessionId: 'bot-2',
        kind: 'bot',
        archivedAt: '2026-12-26T01:00:00.000Z',
      });
    expect(botResult).toEqual({
      sessionId: 'bot-2',
      kind: 'bot',
      archivedAt: '2026-12-26T01:00:00.000Z',
    });

    const groupResult = SessionsArchiveResultSchema.parse({
      sessionId: 'group-1',
      kind: 'group',
      archivedAt: null,
    });
    expect(groupResult).toEqual({
      sessionId: 'group-1',
      kind: 'group',
      archivedAt: null,
    });
  });

  it('rejects malformed sessions.archive payloads', () => {
    expect(
      SessionsArchiveParamsSchema.safeParse({ sessionId: '   ', archived: true })
        .success,
    ).toBe(false);
    expect(
      SessionsArchiveParamsSchema.safeParse({ sessionId: 'bot-1' }).success,
    ).toBe(false);
    expect(
      SessionsArchiveResultSchema.safeParse({
        sessionId: 'bot-1',
        kind: 'thread',
        archivedAt: null,
      }).success,
    ).toBe(false);
  });
});
