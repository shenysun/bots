import { describe, expect, it } from 'vitest';
import { mount } from '@vue/test-utils';
import type { ActiveSessionRun } from '@bots/client-core';
import BotAvatar from '../src/components/BotAvatar.vue';
import {
  resolveBotAppearance,
  resolveRunVisualState,
} from '../src/utils/botVisualState.js';

function makeRun(
  overrides: Partial<ActiveSessionRun> = {},
): ActiveSessionRun {
  return {
    runId: 'run-1',
    botId: 'bot-prime',
    prompt: {
      id: 'msg-1',
      role: 'user',
      content: 'hello',
      toolCalls: [],
      createdAt: '2026-11-26T00:00:00.000Z',
    },
    lastSeq: 1,
    status: 'thinking',
    thinking: '',
    content: '',
    toolCalls: [],
    subagents: [],
    ...overrides,
  };
}

describe('BotAvatar & botVisualState', () => {
  it('derives deterministic appearance per botId', () => {
    const a = resolveBotAppearance('bot-prime');
    const b = resolveBotAppearance('bot-prime');
    expect(a).toEqual(b);
  });

  it('prioritizes awaiting_approval > working > thinking > error > idle', () => {
    expect(resolveRunVisualState(undefined, null)).toBe('idle');
    expect(resolveRunVisualState(undefined, 'Network error')).toBe('error');
    expect(resolveRunVisualState(makeRun({ status: 'thinking' }), null)).toBe('thinking');
    expect(resolveRunVisualState(makeRun({ status: 'streaming' }), null)).toBe('working');
    expect(
      resolveRunVisualState(
        makeRun({
          status: 'streaming',
          toolCalls: [
            {
              id: 'tc-1',
              name: 'computer.exec',
              summary: 'Run shell command',
              status: 'awaiting_approval',
            },
          ],
        }),
        null,
      ),
    ).toBe('awaiting_approval');
  });

  it('renders BotAvatar with data-state and accessible role', () => {
    const wrapper = mount(BotAvatar, {
      props: { botId: 'bot-muse', name: 'Muse Architect', state: 'working', size: 'lg' },
    });
    const root = wrapper.get('[role="img"]');
    expect(root.attributes('data-state')).toBe('working');
    expect(root.attributes('aria-label')).toBe('Muse Architect');
  });
});
