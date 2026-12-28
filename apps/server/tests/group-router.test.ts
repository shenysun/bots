import { describe, expect, it, vi } from 'vitest';
import type { BotDto, ChatMessageDto, GroupDto } from '@bots/protocol';
import {
  AnthropicHttpGroupResponderRouter,
  DEFAULT_GROUP_ROUTER_TIMEOUT_MS,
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
    skillIds: [],
    secretIds: [],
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

  it('uses an 8-second default timeout', () => {
    expect(DEFAULT_GROUP_ROUTER_TIMEOUT_MS).toBe(8_000);
  });

  it('calls Anthropic Messages HTTP API with apiKey, custom baseUrl, and capability-aware prompt', async () => {
    const calls: Array<{ url: string; init: RequestInit | undefined }> = [];
    const fetchFn: typeof globalThis.fetch = async (input, init) => {
      calls.push({ url: String(input), init });
      return new Response(
        JSON.stringify({
          content: [{ type: 'text', text: '{"botIds":["bot-2"]}' }],
        }),
        { status: 200, headers: { 'content-type': 'application/json' } },
      );
    };

    const membersWithCaps: BotDto[] = [
      {
        ...makeBot('bot-1', 'Prime', 'General coordinator'),
        executionEnabled: false,
        webSearchEnabled: true,
        targetPreference: 'cloud_only',
      },
      {
        ...makeBot('bot-2', 'Coder', 'TypeScript & backend engineer'),
        executionEnabled: true,
        webSearchEnabled: false,
        targetPreference: 'prefer_desktop',
        connectorIds: ['conn-linear', 'conn-github'],
      },
    ];

    const router = new AnthropicHttpGroupResponderRouter({
      model: 'claude-haiku-4-5',
      apiKey: 'sk-ant-test-key',
      baseUrl: 'https://proxy.example.com/',
      fetchFn,
    });

    const responders = await resolveGroupResponders({
      group: GROUP,
      members: membersWithCaps,
      recentMessages: [],
      userMessage: 'Check our Linear issues and run local tests',
      connectorNamesById: {
        'conn-linear': 'Linear',
        'conn-github': 'GitHub',
      },
      router,
    });

    expect(responders.map((b) => b.id)).toEqual(['bot-2']);
    expect(calls).toHaveLength(1);
    expect(calls[0]?.url).toBe('https://proxy.example.com/v1/messages');
    const headers = new Headers(calls[0]?.init?.headers);
    expect(headers.get('x-api-key')).toBe('sk-ant-test-key');
    expect(headers.get('anthropic-version')).toBe('2023-06-01');

    const body = JSON.parse(String(calls[0]?.init?.body)) as {
      model: string;
      messages: Array<{ content: string }>;
    };
    expect(body.model).toBe('claude-haiku-4-5');
    const prompt = body.messages[0]?.content ?? '';
    expect(prompt).toContain('TypeScript & backend engineer');
    expect(prompt).toContain('execution');
    expect(prompt).toContain('web_search');
    expect(prompt).toContain('prefer_desktop');
    expect(prompt).toContain('cloud_only');
    expect(prompt).toContain('Linear');
    expect(prompt).toContain('GitHub');
  });

  it('supports ANTHROPIC_AUTH_TOKEN bearer auth and skips fetch when no credentials are configured', async () => {
    const calls: Array<{ url: string; init: RequestInit | undefined }> = [];
    const fetchFn: typeof globalThis.fetch = async (input, init) => {
      calls.push({ url: String(input), init });
      return new Response(
        JSON.stringify({
          content: [{ type: 'text', text: '{"botIds":["bot-3"]}' }],
        }),
        { status: 200, headers: { 'content-type': 'application/json' } },
      );
    };

    const tokenRouter = new AnthropicHttpGroupResponderRouter({
      model: 'claude-sonnet-4-6',
      authToken: 'my-auth-token',
      baseUrl: 'http://127.0.0.1:3425/v1',
      fetchFn,
    });

    const routed = await resolveGroupResponders({
      group: GROUP,
      members: MEMBERS,
      recentMessages: [],
      userMessage: 'Polish the hero card',
      router: tokenRouter,
    });
    expect(routed.map((b) => b.id)).toEqual(['bot-3']);
    expect(calls).toHaveLength(1);
    expect(calls[0]?.url).toBe('http://127.0.0.1:3425/v1/messages');
    const headers = new Headers(calls[0]?.init?.headers);
    expect(headers.get('authorization')).toBe('Bearer my-auth-token');
    expect(headers.get('x-api-key')).toBeNull();

    const noCredsRouter = new AnthropicHttpGroupResponderRouter({
      model: 'claude-sonnet-4-6',
      fetchFn,
    });
    const fallback = await resolveGroupResponders({
      group: GROUP,
      members: MEMBERS,
      recentMessages: [],
      userMessage: 'No creds configured',
      router: noCredsRouter,
    });
    expect(fallback.map((b) => b.id)).toEqual(['bot-1']);
    expect(calls).toHaveLength(1);
  });

  it('falls back cleanly when Anthropic HTTP API returns non-2xx or aborts on timeout', async () => {
    const errorFetch: typeof globalThis.fetch = async () =>
      new Response('upstream error', { status: 502 });
    const errorRouter = new AnthropicHttpGroupResponderRouter({
      model: 'claude-sonnet-4-6',
      apiKey: 'sk-test',
      fetchFn: errorFetch,
    });
    const fallbackOnError = await resolveGroupResponders({
      group: GROUP,
      members: MEMBERS,
      recentMessages: [],
      userMessage: 'Hello',
      router: errorRouter,
    });
    expect(fallbackOnError.map((b) => b.id)).toEqual(['bot-1']);

    let aborted = false;
    const hangingFetch: typeof globalThis.fetch = (_input, init) =>
      new Promise((_resolve, reject) => {
        init?.signal?.addEventListener('abort', () => {
          aborted = true;
          reject(new DOMException('Aborted', 'AbortError'));
        });
      });
    const slowRouter = new AnthropicHttpGroupResponderRouter({
      model: 'claude-sonnet-4-6',
      apiKey: 'sk-test',
      fetchFn: hangingFetch,
    });
    const fallbackOnTimeout = await resolveGroupResponders({
      group: GROUP,
      members: MEMBERS,
      recentMessages: [],
      userMessage: 'Hello',
      router: slowRouter,
      timeoutMs: 25,
    });
    expect(fallbackOnTimeout.map((b) => b.id)).toEqual(['bot-1']);
    expect(aborted).toBe(true);
  });
});
