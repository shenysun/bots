import type {
  BotsSessionStore,
  InferenceRunRequest,
  InferenceStreamEvent,
} from '@bots/server/testing';
import { describe, expect, it, vi } from 'vitest';
import { ScriptedInferenceRunner } from '../kit/scripted-inference.js';

function createRequest(
  userMessage: string,
  invokeSelfConfig: InferenceRunRequest['selfConfigTools']['invoke'],
): InferenceRunRequest {
  const sessionStore: BotsSessionStore = {
    append: vi.fn(async () => {}),
    load: vi.fn(async () => null),
  } as unknown as BotsSessionStore;

  return {
    sessionId: 'bot-1',
    bot: {
      id: 'bot-1',
      userId: 'user-1',
      name: 'Default Bot',
      description: 'Helper',
      avatar: 'bot',
      systemPrompt: 'Initial prompt',
      memoryNotes: '',
      executionEnabled: true,
      webSearchEnabled: false,
      targetPreference: 'auto',
      preferredMachineId: null,
      modelTier: null,
      connectorIds: [],
      skillIds: [],
      isDefault: true,
      createdAt: '2026-01-01T00:00:00.000Z',
      updatedAt: '2026-01-01T00:00:00.000Z',
    },
    userMessage,
    systemPrompt: 'Initial prompt',
    model: 'test-model',
    resumeSessionId: 'sdk-sess-1',
    claudeConfigDir: '/tmp/claude',
    sessionStore,
    disallowedTools: [],
    allowedTools: [],
    selfConfigMcpServer: {} as InferenceRunRequest['selfConfigMcpServer'],
    selfConfigTools: { invoke: invokeSelfConfig },
    computerMcpServer: {} as InferenceRunRequest['computerMcpServer'],
    computerTools: {
      invoke: vi.fn(async () => ({
        ok: true,
        code: 'OK',
        message: 'ok',
      })),
    },
  };
}

async function collectEvents(
  runner: ScriptedInferenceRunner,
  request: InferenceRunRequest,
): Promise<InferenceStreamEvent[]> {
  const events: InferenceStreamEvent[] = [];
  for await (const event of runner.runTurn(request)) {
    events.push(event);
  }
  return events;
}

describe('ScriptedInferenceRunner routine write directives', () => {
  it('invokes memory_save(scope: user) for [e2e:memory-save-user] even with a <bots_routine> prefix', async () => {
    const invoke = vi.fn(async () => ({
      ok: true,
      code: 'MEMORY_SAVED',
      message: 'Saved User Memory.',
    }));
    const runner = new ScriptedInferenceRunner(0);
    const events = await collectEvents(
      runner,
      createRequest(
        '<bots_routine meta="eyJyb3V0aW5lSWQiOiJyMSJ9" />\n[e2e:memory-save-user] Prefers concise summaries',
        invoke,
      ),
    );

    expect(invoke).toHaveBeenCalledWith('memory_save', {
      scope: 'user',
      content: 'Prefers concise summaries',
    });
    expect(events.find((e) => e.type === 'tool_started')).toMatchObject({
      name: 'mcp__self_config__memory_save',
      input: { scope: 'user', content: 'Prefers concise summaries' },
    });
    expect(events.find((e) => e.type === 'tool_completed')).toMatchObject({
      name: 'mcp__self_config__memory_save',
      isError: false,
    });
    const completed = events.find((e) => e.type === 'completed');
    expect(completed?.type === 'completed' && completed.message.content).toBe(
      'Saved user memory: Prefers concise summaries',
    );
  });

  it('reports denial cleanly for [e2e:memory-save-user] when selfConfigTools rejects', async () => {
    const invoke = vi.fn(async () => ({
      ok: false,
      code: 'APPROVAL_DENIED',
      message: 'User denied the approval request',
    }));
    const runner = new ScriptedInferenceRunner(0);
    const events = await collectEvents(
      runner,
      createRequest('[e2e:memory-save-user] Blocked note', invoke),
    );

    expect(events.find((e) => e.type === 'tool_completed')).toMatchObject({
      name: 'mcp__self_config__memory_save',
      isError: true,
    });
    const completed = events.find((e) => e.type === 'completed');
    expect(completed?.type === 'completed' && completed.message.content).toBe(
      'User memory save failed (APPROVAL_DENIED): User denied the approval request',
    );
  });

  it('invokes update_self_bot(systemPrompt) for [e2e:update-bot-persona]', async () => {
    const invoke = vi.fn(async () => ({
      ok: true,
      code: 'BOT_UPDATED',
      message: 'Updated bot.',
    }));
    const runner = new ScriptedInferenceRunner(0);
    const events = await collectEvents(
      runner,
      createRequest(
        '<bots_routine meta="eyJyb3V0aW5lSWQiOiJyMiJ9" />\n[e2e:update-bot-persona] Always answer in bullet points.',
        invoke,
      ),
    );

    expect(invoke).toHaveBeenCalledWith('update_self_bot', {
      systemPrompt: 'Always answer in bullet points.',
    });
    expect(events.find((e) => e.type === 'tool_started')).toMatchObject({
      name: 'mcp__self_config__update_self_bot',
      input: { systemPrompt: 'Always answer in bullet points.' },
    });
    expect(events.find((e) => e.type === 'tool_completed')).toMatchObject({
      name: 'mcp__self_config__update_self_bot',
      isError: false,
    });
    const completed = events.find((e) => e.type === 'completed');
    expect(completed?.type === 'completed' && completed.message.content).toBe(
      'Updated bot persona: Always answer in bullet points.',
    );
  });
});
