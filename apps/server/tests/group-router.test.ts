import { describe, expect, it, vi } from 'vitest';
import type { BotDto, ChatMessageDto, GroupDto } from '@bots/protocol';
import {
  extractInlineMentionBotIds,
  parseRouterBotIdsJson,
  resolveGroupResponders,
  selectFallbackResponder,
  type GroupResponderRouter,
} from '../src/orchestrator/group-router.js';

const NOW = '2026-11-26T00:00:00.000Z';

function makeBot(id: string, name: string, description = ''): BotDto {
  return {
    id,
    userId: 'user-1',
    name,
    description,
    avatar: 'bot',
    systemPrompt: `You are ${name}`,
    memoryNotes: '',
    executionEnabled: true,
    webSearchEnabled: false,
    targetPreference: 'auto',
    isDefault: id === 'bot-1',
    createdAt: NOW,
    updatedAt: NOW,
  };
}

const GROUP: GroupDto = {
  id: 'group-1',
  userId: 'user-1',
  name: 'Architecture Crew',
  description: 'Backend and UI specialists',
  memberBotIds: ['bot-1', 'bot-2', 'bot-3'],
  createdAt: NOW,
  updatedAt: NOW,
};

const MEMBERS: BotDto[] = [
  makeBot('bot-1', 'Prime', 'General coordinator'),
  makeBot('bot-2', 'Coder', 'TypeScript & backend engineer'),
  makeBot('bot-3', 'Muse', 'UI & visual designer'),
];

describe('group-router', () => {
  it('bypasses router when mentionAll is true', async () => {
    const selectResponders = vi.fn<GroupResponderRouter['selectResponders']>();
    const responders = await resolveGroupResponders({
      group: GROUP,
      members: MEMBERS,
      recentMessages: [],
      userMessage: 'Everyone weigh in',
      mentionAll: true,
      router: { selectResponders },
    });
    expect(responders.map((b) => b.id)).toEqual(['bot-1', 'bot-2', 'bot-3']);
    expect(selectResponders).not.toHaveBeenCalled();
  });

  it('bypasses router when explicit mentionBotIds are provided and deduplicates them', async () => {
    const selectResponders = vi.fn<GroupResponderRouter['selectResponders']>();
    const responders = await resolveGroupResponders({
      group: GROUP,
      members: MEMBERS,
      recentMessages: [],
      userMessage: 'Check this',
      mentionBotIds: ['bot-3', 'bot-2', 'bot-3', 'unknown-bot'],
      router: { selectResponders },
    });
    expect(responders.map((b) => b.id)).toEqual(['bot-3', 'bot-2']);
    expect(selectResponders).not.toHaveBeenCalled();
  });

  it('extracts inline @BotName mentions in order and bypasses router', async () => {
    expect(
      extractInlineMentionBotIds('Hey @Muse and @Coder, thoughts?', MEMBERS),
    ).toEqual(['bot-3', 'bot-2']);

    const selectResponders = vi.fn<GroupResponderRouter['selectResponders']>();
    const responders = await resolveGroupResponders({
      group: GROUP,
      members: MEMBERS,
      recentMessages: [],
      userMessage: 'Please review @Muse then @Coder',
      router: { selectResponders },
    });
    expect(responders.map((b) => b.id)).toEqual(['bot-3', 'bot-2']);
    expect(selectResponders).not.toHaveBeenCalled();
  });

  it('uses router when no explicit mention and caps auto responders at 2', async () => {
    const router: GroupResponderRouter = {
      selectResponders: async () => ['bot-2', 'bot-3', 'bot-1'],
    };
    const responders = await resolveGroupResponders({
      group: GROUP,
      members: MEMBERS,
      recentMessages: [],
      userMessage: 'Design the API and UI card',
      router,
    });
    expect(responders.map((b) => b.id)).toEqual(['bot-2', 'bot-3']);
  });

  it('falls back to last active speaker or first member on router timeout or error', async () => {
    const history: ChatMessageDto[] = [
      {
        id: 'm-1',
        role: 'assistant',
        senderBotId: 'bot-2',
        content: 'Earlier reply from Coder',
        createdAt: NOW,
      },
    ];
    expect(selectFallbackResponder(MEMBERS, history).map((b) => b.id)).toEqual([
      'bot-2',
    ]);
    expect(selectFallbackResponder(MEMBERS, []).map((b) => b.id)).toEqual([
      'bot-1',
    ]);

    const slowRouter: GroupResponderRouter = {
      selectResponders: () =>
        new Promise((resolve) => {
          setTimeout(() => resolve(['bot-3']), 500);
        }),
    };
    const timedOut = await resolveGroupResponders({
      group: GROUP,
      members: MEMBERS,
      recentMessages: history,
      userMessage: 'Follow up question',
      router: slowRouter,
      timeoutMs: 25,
    });
    expect(timedOut.map((b) => b.id)).toEqual(['bot-2']);

    const failingRouter: GroupResponderRouter = {
      selectResponders: async () => {
        throw new Error('Upstream router unavailable');
      },
    };
    const failed = await resolveGroupResponders({
      group: GROUP,
      members: MEMBERS,
      recentMessages: [],
      userMessage: 'Anything',
      router: failingRouter,
    });
    expect(failed.map((b) => b.id)).toEqual(['bot-1']);
  });

  it('parses JSON router output defensively', () => {
    expect(parseRouterBotIdsJson('{"botIds":["bot-2"]}')).toEqual(['bot-2']);
    expect(
      parseRouterBotIdsJson('```json\n{"botIds":["bot-1","bot-3"]}\n```'),
    ).toEqual(['bot-1', 'bot-3']);
    expect(parseRouterBotIdsJson('not json')).toEqual([]);
  });
});
