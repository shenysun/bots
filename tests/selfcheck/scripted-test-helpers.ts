import type { BotDto } from '@bots/protocol';
import type {
  InferenceRunRequest,
  InferenceStreamEvent,
} from '@bots/server/testing';
import { vi } from 'vitest';
import type { ScriptedInferenceRunner } from '../kit/scripted-inference.js';

export function makeBot(id: string, name: string, isDefault = false): BotDto {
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
    secretIds: [],
    createdAt: now,
    updatedAt: now,
  };
}

export function makeInferenceRequest(
  overrides: Partial<InferenceRunRequest> & {
    readonly bot: BotDto;
    readonly userMessage: string;
  },
): InferenceRunRequest {
  return {
    sessionId: overrides.bot.id,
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
      invoke: vi.fn().mockResolvedValue({ ok: true, code: 'OK', message: 'ok' }),
    } as unknown as InferenceRunRequest['selfConfigTools'],
    ...overrides,
  };
}

export async function collectCompletedReply(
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
