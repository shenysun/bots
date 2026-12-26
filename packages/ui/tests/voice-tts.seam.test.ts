import { flushPromises, mount } from '@vue/test-utils';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { BotDto, ChatMessageDto } from '@bots/protocol';
import ChatStage from '../src/components/ChatStage.vue';
import { extractPlainTextForSpeech } from '../src/utils/renderMarkdown.js';

describe('extractPlainTextForSpeech', () => {
  it('strips Markdown syntax and skips fenced and indented code blocks', () => {
    const source = [
      '## 部署说明',
      '',
      '请先运行 `pnpm check` 确认 **全部通过**，然后查看 [文档](https://example.com/docs)。',
      '',
      '```ts',
      'const secret = "should not be spoken";',
      'console.log(secret);',
      '```',
      '',
      '- 第一步：*准备环境*',
      '- 第二步：~~跳过旧步骤~~完成发布',
      '',
      '> 注意备份数据库',
      '',
      '    indentedCodeBlock();',
      '',
      '| 名称 | 状态 |',
      '| --- | --- |',
      '| API | 正常 |',
    ].join('\n');

    const spoken = extractPlainTextForSpeech(source);

    expect(spoken).toContain('部署说明');
    expect(spoken).toContain('请先运行 pnpm check 确认 全部通过，然后查看 文档。');
    expect(spoken).toContain('第一步：准备环境');
    expect(spoken).toContain('第二步：跳过旧步骤完成发布');
    expect(spoken).toContain('注意备份数据库');
    expect(spoken).toContain('API');
    expect(spoken).toContain('正常');

    expect(spoken).not.toContain('##');
    expect(spoken).not.toContain('**');
    expect(spoken).not.toContain('~~');
    expect(spoken).not.toContain('`');
    expect(spoken).not.toContain('https://example.com/docs');
    expect(spoken).not.toContain('should not be spoken');
    expect(spoken).not.toContain('indentedCodeBlock');
    expect(spoken).not.toContain('|');
  });

  it('returns empty string for blank or code-only input', () => {
    expect(extractPlainTextForSpeech('')).toBe('');
    expect(extractPlainTextForSpeech('```js\nconst a = 1;\n```')).toBe('');
  });
});

interface MockUtterance {
  text: string;
  onend: (() => void) | null;
  onerror: (() => void) | null;
}

const BOT_A: BotDto = {
  id: 'bot-a',
  userId: 'user-1',
  name: 'Alpha',
  description: 'First bot',
  avatar: 'sparkles',
  systemPrompt: 'Helpful assistant.',
  memoryNotes: '',
  executionEnabled: true,
  webSearchEnabled: true,
  targetPreference: 'auto',
  skillIds: [],
  secretIds: [],
  isDefault: true,
  createdAt: '2026-12-23T00:00:00.000Z',
  updatedAt: '2026-12-23T00:00:00.000Z',
};

const BOT_B: BotDto = {
  ...BOT_A,
  id: 'bot-b',
  name: 'Beta',
  isDefault: false,
};

const MESSAGES: ChatMessageDto[] = [
  {
    id: 'msg-1',
    role: 'assistant',
    content: '**第一条**回复\n\n```ts\nconst hidden = true;\n```',
    createdAt: '2026-12-23T00:00:01.000Z',
  },
  {
    id: 'msg-2',
    role: 'assistant',
    content: '第二条[说明](https://example.com)',
    createdAt: '2026-12-23T00:00:02.000Z',
  },
];

function installMockSpeechSynthesis() {
  const utterances: MockUtterance[] = [];
  const speak = vi.fn((u: MockUtterance) => {
    utterances.push(u);
  });
  const cancel = vi.fn();

  class FakeUtterance {
    text: string;
    onend: (() => void) | null = null;
    onerror: (() => void) | null = null;
    constructor(text: string) {
      this.text = text;
    }
  }

  Object.defineProperty(window, 'speechSynthesis', {
    value: { speak, cancel },
    configurable: true,
  });
  vi.stubGlobal('SpeechSynthesisUtterance', FakeUtterance);

  return { speak, cancel, utterances };
}

function removeSpeechSynthesis() {
  delete (window as unknown as Record<string, unknown>).speechSynthesis;
}

describe('ChatStage TTS playback', () => {
  afterEach(() => {
    removeSpeechSynthesis();
    vi.unstubAllGlobals();
    vi.restoreAllMocks();
  });

  it('hides speech button when window.speechSynthesis is unavailable', async () => {
    removeSpeechSynthesis();
    const wrapper = mount(ChatStage, {
      props: {
        bot: BOT_A,
        messages: MESSAGES,
        wsStatus: 'connected',
      },
    });
    await flushPromises();

    expect(wrapper.find('[data-testid="message-speech-btn"]').exists()).toBe(
      false,
    );
  });

  it('toggles play/stop on persisted assistant messages and omits streaming turns', async () => {
    const { speak, cancel, utterances } = installMockSpeechSynthesis();
    const wrapper = mount(ChatStage, {
      props: {
        bot: BOT_A,
        messages: MESSAGES,
        activeRun: {
          runId: 'run-1',
          botId: BOT_A.id,
          prompt: {
            id: 'prompt-1',
            role: 'user',
            content: 'hello',
            createdAt: '2026-12-23T00:00:00.000Z',
          },
          status: 'streaming',
          content: '正在流式输出...',
          thinking: '',
          statusText: '',
          toolCalls: [],
          subagents: [],
          lastSeq: 1,
        },
        wsStatus: 'connected',
      },
    });
    await flushPromises();

    const buttons = wrapper.findAll('[data-testid="message-speech-btn"]');
    expect(buttons).toHaveLength(2);
    expect(
      wrapper
        .get('[data-testid="streaming-turn"]')
        .find('[data-testid="message-speech-btn"]')
        .exists(),
    ).toBe(false);

    await buttons[0]!.trigger('click');
    expect(speak).toHaveBeenCalledTimes(1);
    expect(utterances[0]!.text).toBe('第一条回复');
    expect(buttons[0]!.attributes('aria-pressed')).toBe('true');

    await buttons[0]!.trigger('click');
    expect(cancel).toHaveBeenCalledTimes(1);
    expect(buttons[0]!.attributes('aria-pressed')).toBe('false');
  });

  it('cancels prior utterance when switching messages and ignores stale onend', async () => {
    const { speak, cancel, utterances } = installMockSpeechSynthesis();
    const wrapper = mount(ChatStage, {
      props: {
        bot: BOT_A,
        messages: MESSAGES,
        wsStatus: 'connected',
      },
    });
    await flushPromises();

    const buttons = wrapper.findAll('[data-testid="message-speech-btn"]');
    await buttons[0]!.trigger('click');
    expect(utterances).toHaveLength(1);
    expect(buttons[0]!.attributes('aria-pressed')).toBe('true');

    await buttons[1]!.trigger('click');
    expect(cancel).toHaveBeenCalledTimes(1);
    expect(speak).toHaveBeenCalledTimes(2);
    expect(utterances[1]!.text).toBe('第二条说明');
    expect(buttons[0]!.attributes('aria-pressed')).toBe('false');
    expect(buttons[1]!.attributes('aria-pressed')).toBe('true');

    // Late onend from the cancelled first utterance must not clear the second.
    utterances[0]!.onend?.();
    await flushPromises();
    expect(buttons[1]!.attributes('aria-pressed')).toBe('true');

    utterances[1]!.onend?.();
    await flushPromises();
    expect(buttons[1]!.attributes('aria-pressed')).toBe('false');
  });

  it('cancels active speech on session switch and unmount', async () => {
    const { cancel } = installMockSpeechSynthesis();
    const wrapper = mount(ChatStage, {
      props: {
        bot: BOT_A,
        messages: MESSAGES,
        wsStatus: 'connected',
      },
    });
    await flushPromises();

    await wrapper.findAll('[data-testid="message-speech-btn"]')[0]!.trigger('click');
    expect(cancel).toHaveBeenCalledTimes(0);

    await wrapper.setProps({ bot: BOT_B });
    await flushPromises();
    expect(cancel).toHaveBeenCalledTimes(1);

    await wrapper.findAll('[data-testid="message-speech-btn"]')[0]!.trigger('click');
    wrapper.unmount();
    expect(cancel).toHaveBeenCalledTimes(2);
  });
});
