import type { BotDto, GroupDto } from '@bots/protocol';
import type {
  InferenceRunRequest,
  InferenceStreamEvent,
} from '@bots/server/testing';
import { describe, expect, it, vi } from 'vitest';
import {
  ScriptedGroupResponderRouter,
  unwrapGroupTurnPrompt,
} from '../kit/scripted-group.js';
import { ScriptedInferenceRunner } from '../kit/scripted-inference.js';
import { createE2eServerOptions } from '../kit/server-launcher.js';

describe('unwrapGroupTurnPrompt', () => {
  it('returns an unwrapped turn 1 group prompt untouched', () => {
    const result = unwrapGroupTurnPrompt(
      '  @Reviewer @Coder Review release plan  ',
      'Reviewer',
    );
    expect(result).toEqual({
      latestMessage: '@Reviewer @Coder Review release plan',
      priorSpeakers: [],
      isWrapped: false,
    });
  });

  it('extracts latest message and prior teammate speakers for turn 1 responder 2+', () => {
    const wrapped = [
      'Recent group conversation (for shared context):',
      '[User]: @Reviewer @Coder Review release plan',
      '[Reviewer]: [Reviewer] Scripted reply to: @Reviewer @Coder Review release plan',
      '',
      'Respond to the latest user message above as yourself:',
      '@Reviewer @Coder Review release plan',
    ].join('\n');

    const result = unwrapGroupTurnPrompt(wrapped, 'Coder');
    expect(result).toEqual({
      latestMessage: '@Reviewer @Coder Review release plan',
      priorSpeakers: ['Reviewer'],
      isWrapped: true,
    });
  });

  it('deduplicates prior speakers in first-appearance order and excludes User and currentBotName on turn 2+', () => {
    const wrapped = [
      'Recent group conversation (for shared context):',
      '[User]: First question',
      '[Prime]: Initial response',
      '[Coder]: Code check',
      '[Reviewer]: Review notes',
      '[Prime]: Follow-up note',
      '[User]: Second question',
      '',
      'Respond to the latest user message above as yourself:',
      'Second question',
    ].join('\n');

    const result = unwrapGroupTurnPrompt(wrapped, 'Coder');
    expect(result).toEqual({
      latestMessage: 'Second question',
      priorSpeakers: ['Prime', 'Reviewer'],
      isWrapped: true,
    });
  });

  it('leaves a 1v1 Thread prompt untouched', () => {
    const result = unwrapGroupTurnPrompt(
      '[e2e:create-bot] Coder | Writes code',
      'Prime',
    );
    expect(result).toEqual({
      latestMessage: '[e2e:create-bot] Coder | Writes code',
      priorSpeakers: [],
      isWrapped: false,
    });
  });
});

function makeBot(id: string, name: string, isDefault = false): BotDto {
  const now = '2026-01-01T00:00:00.000Z';
  return {
    id,
    userId: 'user-1',
    name,
    description: `${name} specialist`,
    avatar: 'default',
    systemPrompt: `You are ${name}.`,
    memoryNotes: '',
    isDefault,
    executionEnabled: false,
    webSearchEnabled: false,
    targetPreference: 'auto',
    preferredMachineId: null,
    modelTier: null,
    connectorIds: [],
    skillIds: [],
    createdAt: now,
    updatedAt: now,
  };
}

const TEST_GROUP: GroupDto = {
  id: 'group-1',
  userId: 'user-1',
  name: 'Release Crew',
  description: 'Multi-bot release review',
  memberBotIds: ['bot-prime', 'bot-coder', 'bot-reviewer'],
  createdAt: '2026-01-01T00:00:00.000Z',
  updatedAt: '2026-01-01T00:00:00.000Z',
};

const TEST_MEMBERS: readonly BotDto[] = [
  makeBot('bot-prime', 'Prime', true),
  makeBot('bot-coder', 'Coder'),
  makeBot('bot-reviewer', 'Reviewer'),
];

describe('ScriptedGroupResponderRouter', () => {
  it('matches plain-word member names case-insensitively in first-appearance order', async () => {
    const router = new ScriptedGroupResponderRouter();
    const ids = await router.selectResponders({
      group: TEST_GROUP,
      members: TEST_MEMBERS,
      recentMessages: [],
      userMessage: 'Please ask reviewer and then CODER to check the patch.',
    });
    expect(ids).toEqual(['bot-reviewer', 'bot-coder']);
  });

  it('caps matched responders at 2 in order of first appearance', async () => {
    const router = new ScriptedGroupResponderRouter();
    const ids = await router.selectResponders({
      group: TEST_GROUP,
      members: TEST_MEMBERS,
      recentMessages: [],
      userMessage: 'Coder, Reviewer, and Prime should coordinate on release.',
    });
    expect(ids).toEqual(['bot-coder', 'bot-reviewer']);
  });

  it('ignores @-prefixed mentions and partial-word substrings', async () => {
    const router = new ScriptedGroupResponderRouter();
    const ids = await router.selectResponders({
      group: TEST_GROUP,
      members: TEST_MEMBERS,
      recentMessages: [],
      userMessage: '@Coder and ReCoder should not match, only @Reviewer.',
    });
    expect(ids).toEqual([]);
  });

  it('returns an empty list when no member name matches so fallback routing applies', async () => {
    const router = new ScriptedGroupResponderRouter();
    const ids = await router.selectResponders({
      group: TEST_GROUP,
      members: TEST_MEMBERS,
      recentMessages: [],
      userMessage: 'What should we ship next?',
    });
    expect(ids).toEqual([]);
  });
});

function makeInferenceRequest(
  overrides: Partial<InferenceRunRequest> & {
    readonly bot: BotDto;
    readonly sessionId: string;
    readonly userMessage: string;
  },
): InferenceRunRequest {
  return {
    model: 'claude-sonnet-test',
    resumeSessionId: null,
    claudeConfigDir: '/tmp/bots-claude-cfg-test',
    systemPrompt: overrides.bot.systemPrompt,
    disallowedTools: [],
    allowedTools: [],
    selfConfigMcpServer: {} as InferenceRunRequest['selfConfigMcpServer'],
    computerMcpServer: {} as InferenceRunRequest['computerMcpServer'],
    sessionStore: {
      append: vi.fn().mockResolvedValue(undefined),
      read: vi.fn().mockResolvedValue([]),
      delete: vi.fn().mockResolvedValue(undefined),
      settle: vi.fn().mockResolvedValue(undefined),
    } as unknown as InferenceRunRequest['sessionStore'],
    computerTools: {
      invoke: vi.fn().mockResolvedValue({ ok: true, code: 'OK', message: 'ok' }),
    } as unknown as InferenceRunRequest['computerTools'],
    selfConfigTools: {
      invoke: vi.fn().mockResolvedValue({ ok: true, code: 'BOT_CREATED', message: 'ok' }),
    } as unknown as InferenceRunRequest['selfConfigTools'],
    ...overrides,
  };
}

async function collectCompletedReply(
  runner: ScriptedInferenceRunner,
  request: InferenceRunRequest,
): Promise<string> {
  const events: InferenceStreamEvent[] = [];
  for await (const event of runner.runTurn(request)) {
    events.push(event);
  }
  const completed = events.find((e) => e.type === 'completed');
  if (!completed || completed.type !== 'completed') {
    throw new Error('Expected completed event');
  }
  return completed.message.content;
}

describe('ScriptedInferenceRunner group & create-bot support', () => {
  it('prefixes Group replies with bot name and includes saw suffix when wrapped with prior speakers', async () => {
    const runner = new ScriptedInferenceRunner(0);
    const coder = makeBot('bot-coder', 'Coder');
    const wrapped = [
      'Recent group conversation (for shared context):',
      '[User]: @Reviewer @Coder Review release plan',
      '[Reviewer]: [Reviewer] Scripted reply to: @Reviewer @Coder Review release plan',
      '',
      'Respond to the latest user message above as yourself:',
      '@Reviewer @Coder Review release plan',
    ].join('\n');

    const reply = await collectCompletedReply(
      runner,
      makeInferenceRequest({
        bot: coder,
        sessionId: TEST_GROUP.id,
        userMessage: wrapped,
      }),
    );

    expect(reply).toBe(
      '[Coder] Scripted reply to: @Reviewer @Coder Review release plan (saw: Reviewer)',
    );
  });

  it('omits saw suffix on unwrapped turn 1 Group reply', async () => {
    const runner = new ScriptedInferenceRunner(0);
    const reviewer = makeBot('bot-reviewer', 'Reviewer');
    const reply = await collectCompletedReply(
      runner,
      makeInferenceRequest({
        bot: reviewer,
        sessionId: TEST_GROUP.id,
        userMessage: '@Reviewer @Coder Review release plan',
      }),
    );

    expect(reply).toBe(
      '[Reviewer] Scripted reply to: @Reviewer @Coder Review release plan',
    );
  });

  it('keeps 1v1 Thread default replies unchanged', async () => {
    const runner = new ScriptedInferenceRunner(0);
    const prime = makeBot('bot-prime', 'Prime', true);
    const reply = await collectCompletedReply(
      runner,
      makeInferenceRequest({
        bot: prime,
        sessionId: prime.id,
        userMessage: 'Hello 1v1 thread',
      }),
    );
    expect(reply).toBe('Scripted reply to: Hello 1v1 thread');
  });

  it('invokes create_bot via selfConfigTools with synthesized systemPrompt when omitted', async () => {
    const runner = new ScriptedInferenceRunner(0);
    const prime = makeBot('bot-prime', 'Prime', true);
    const invoke = vi.fn().mockResolvedValue({
      ok: true,
      code: 'BOT_CREATED',
      message: 'Created derived Bot "Coder".',
    });

    const reply = await collectCompletedReply(
      runner,
      makeInferenceRequest({
        bot: prime,
        sessionId: prime.id,
        userMessage: '[e2e:create-bot] Coder | Writes TypeScript',
        selfConfigTools: { invoke },
      }),
    );

    expect(invoke).toHaveBeenCalledWith(
      'create_bot',
      expect.objectContaining({
        name: 'Coder',
        description: 'Writes TypeScript',
        systemPrompt: expect.stringMatching(/\S+/),
      }),
    );
    expect(reply).toContain('Coder');
  });

  it('passes explicit systemPrompt to create_bot when provided', async () => {
    const runner = new ScriptedInferenceRunner(0);
    const prime = makeBot('bot-prime', 'Prime', true);
    const invoke = vi.fn().mockResolvedValue({
      ok: true,
      code: 'BOT_CREATED',
      message: 'Created derived Bot "Reviewer".',
    });

    await collectCompletedReply(
      runner,
      makeInferenceRequest({
        bot: prime,
        sessionId: prime.id,
        userMessage:
          '[e2e:create-bot] Reviewer | Audits changes | Focus on regressions.',
        selfConfigTools: { invoke },
      }),
    );

    expect(invoke).toHaveBeenCalledWith('create_bot', {
      name: 'Reviewer',
      description: 'Audits changes',
      systemPrompt: 'Focus on regressions.',
    });
  });
});

describe('createE2eServerOptions groupResponderRouter wiring', () => {
  it('wires ScriptedGroupResponderRouter in scripted mode and omits it in live mode', () => {
    const scripted = createE2eServerOptions({});
    expect(scripted.buildOptions.groupResponderRouter).toBeInstanceOf(
      ScriptedGroupResponderRouter,
    );

    const live = createE2eServerOptions({ E2E_LIVE: '1' });
    expect(live.buildOptions.groupResponderRouter).toBeUndefined();
  });
});
