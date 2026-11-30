import { flushPromises, mount } from '@vue/test-utils';
import { afterEach, describe, expect, it } from 'vitest';
import {
  createBotsClient,
  WS_READY_STATE,
  type BotsClient,
  type PlatformBridge,
  type WebSocketCloseEventLike,
  type WebSocketLike,
  type WebSocketMessageEventLike,
} from '@bots/client-core';
import type {
  BotDto,
  ChatMessageDto,
  GroupDto,
  UserDto,
  WsReqFrame,
} from '@bots/protocol';
import { BotsWorkspace } from '../src/index.js';

function createGroupUiChannel() {
  const now = new Date().toISOString();
  const user: UserDto = {
    id: 'user-1',
    email: 'group@bots.local',
    displayName: 'Group Tester',
    createdAt: now,
  };
  const bots: BotDto[] = [
    {
      id: 'bot-prime',
      userId: user.id,
      name: 'Prime',
      description: 'General coordinator',
      avatar: 'sparkles',
      systemPrompt: 'You are Prime.',
      memoryNotes: '',
      executionEnabled: true,
      webSearchEnabled: false,
      targetPreference: 'auto',
      isDefault: true,
      createdAt: now,
      updatedAt: now,
    },
    {
      id: 'bot-coder',
      userId: user.id,
      name: 'Coder',
      description: 'TypeScript engineer',
      avatar: 'code',
      systemPrompt: 'You are Coder.',
      memoryNotes: '',
      executionEnabled: true,
      webSearchEnabled: false,
      targetPreference: 'auto',
      isDefault: false,
      createdAt: now,
      updatedAt: now,
    },
    {
      id: 'bot-muse',
      userId: user.id,
      name: 'Muse',
      description: 'Visual designer',
      avatar: 'palette',
      systemPrompt: 'You are Muse.',
      memoryNotes: '',
      executionEnabled: false,
      webSearchEnabled: false,
      targetPreference: 'auto',
      isDefault: false,
      createdAt: now,
      updatedAt: now,
    },
  ];

  let groups: GroupDto[] = [];
  const messagesBySession: Record<string, ChatMessageDto[]> = {
    'bot-prime': [],
    'bot-coder': [],
    'bot-muse': [],
  };
  const sentPayloads: Array<{
    sessionId: string;
    content: string;
    mentionBotIds?: string[];
    mentionAll?: boolean;
  }> = [];

  let activeSocket: InMemoryWs | null = null;
  let seq = 1;

  class InMemoryWs implements WebSocketLike {
    readyState: number = WS_READY_STATE.CONNECTING;
    onopen: ((event: unknown) => void) | null = null;
    onmessage: ((event: WebSocketMessageEventLike) => void) | null = null;
    onclose: ((event: WebSocketCloseEventLike) => void) | null = null;
    onerror: ((event: unknown) => void) | null = null;

    constructor() {
      queueMicrotask(() => {
        this.readyState = WS_READY_STATE.OPEN;
        this.onopen?.({});
        this.emitEvent('connection.ready', {
          user,
          connectionId: 'conn-group-ui',
        });
      });
    }

    emitEvent(event: string, payload: unknown, withSeq = false): void {
      this.onmessage?.({
        data: JSON.stringify({
          type: 'event',
          event,
          payload,
          ...(withSeq ? { seq: seq++ } : {}),
        }),
      });
    }

    send(data: string): void {
      const req = JSON.parse(data) as WsReqFrame;
      if (req.method === 'bots.list') {
        this.reply(req.id, { bots });
      } else if (req.method === 'groups.list') {
        this.reply(req.id, { groups });
      } else if (req.method === 'machines.list') {
        this.reply(req.id, { machines: [] });
      } else if (req.method === 'groups.create') {
        const params = req.params as {
          name: string;
          description?: string;
          memberBotIds: string[];
        };
        const created: GroupDto = {
          id: 'group-design-eng',
          userId: user.id,
          name: params.name,
          description: params.description ?? '',
          memberBotIds: params.memberBotIds,
          createdAt: now,
          updatedAt: now,
        };
        groups = [...groups, created];
        messagesBySession[created.id] = [];
        this.emitEvent('groups.created', { group: created });
        this.reply(req.id, { group: created });
      } else if (req.method === 'chat.messages.list') {
        const sessionId = (req.params as { sessionId: string }).sessionId;
        this.reply(req.id, {
          sessionId,
          messages: messagesBySession[sessionId] ?? [],
        });
      } else if (req.method === 'chat.subscribe') {
        const sessionId = (req.params as { sessionId: string }).sessionId;
        this.reply(req.id, {
          mode: 'snapshot',
          sessionId,
          runId: null,
          status: null,
        });
      } else if (req.method === 'chat.send') {
        const params = req.params as {
          sessionId: string;
          content: string;
          mentionBotIds?: string[];
          mentionAll?: boolean;
        };
        sentPayloads.push(params);
        const runId = `run-${sentPayloads.length}`;
        const userMsg: ChatMessageDto = {
          id: `u-${sentPayloads.length}`,
          role: 'user',
          content: params.content,
          createdAt: now,
        };
        const firstReply: ChatMessageDto = {
          id: `a-${sentPayloads.length}-1`,
          role: 'assistant',
          senderBotId: 'bot-coder',
          content: 'Schema and WS RPC are ready.',
          createdAt: now,
        };
        const secondReply: ChatMessageDto = {
          id: `a-${sentPayloads.length}-2`,
          role: 'assistant',
          senderBotId: 'bot-muse',
          content: 'Glass capsules and attribution bar are styled.',
          createdAt: now,
        };

        this.emitEvent(
          'chat.run.started',
          {
            runId,
            sessionId: params.sessionId,
            botId: 'bot-coder',
            userMessage: userMsg,
          },
          true,
        );
        this.reply(req.id, {
          runId,
          sessionId: params.sessionId,
          deduplicated: false,
        });
        this.emitEvent(
          'chat.relay.step',
          {
            runId,
            sessionId: params.sessionId,
            completedMessage: firstReply,
            nextBotId: 'bot-muse',
          },
          true,
        );
        messagesBySession[params.sessionId] = [
          ...(messagesBySession[params.sessionId] ?? []),
          userMsg,
          firstReply,
          secondReply,
        ];
        this.emitEvent(
          'chat.run.completed',
          {
            runId,
            sessionId: params.sessionId,
            message: secondReply,
          },
          true,
        );
      }
    }

    private reply(id: string, data: unknown): void {
      this.onmessage?.({
        data: JSON.stringify({ type: 'res', id, ok: true, data }),
      });
    }

    close(code = 1000, reason = ''): void {
      this.readyState = WS_READY_STATE.CLOSED;
      this.onclose?.({ code, reason });
    }
  }

  const fakeFetch: typeof globalThis.fetch = async (input) => {
    const url = String(input);
    if (url.endsWith('/healthz')) {
      return new Response(
        JSON.stringify({ ok: true, service: 'bots-server', devLoginEnabled: true }),
        { status: 200, headers: { 'content-type': 'application/json' } },
      );
    }
    if (url.endsWith('/api/auth/me')) {
      return new Response(JSON.stringify({ user }), {
        status: 200,
        headers: { 'content-type': 'application/json' },
      });
    }
    if (url.endsWith('/api/auth/ws-ticket')) {
      return new Response(
        JSON.stringify({
          ticket: 'ticket-group',
          expiresAt: new Date(Date.now() + 60_000).toISOString(),
        }),
        { status: 200, headers: { 'content-type': 'application/json' } },
      );
    }
    return new Response(JSON.stringify({ error: { code: 'NOT_FOUND' } }), {
      status: 404,
    });
  };

  const bridge: PlatformBridge = {
    sessionToken: { get: () => null, set: () => {}, clear: () => {} },
    fetch: fakeFetch,
    createWebSocket: () => {
      activeSocket = new InMemoryWs();
      return activeSocket;
    },
    storage: {
      getItem: () => null,
      setItem: () => {},
      removeItem: () => {},
    },
    randomUUID: () => `uuid-${sentPayloads.length + 1}`,
  };

  return { bridge, sentPayloads };
}

describe('Group Chat UI Seam (Flat Sidebar, GroupModal, @Mention Pills & Speaker Attribution)', () => {
  const mountedWrappers: Array<{ unmount: () => void }> = [];
  const clients: BotsClient[] = [];

  afterEach(() => {
    for (const w of mountedWrappers) w.unmount();
    mountedWrappers.length = 0;
    for (const c of clients) c.dispose();
    clients.length = 0;
    document.body.innerHTML = '';
  });

  it('creates a group via GroupModal, selects @mention pills, sends mentionBotIds/mentionAll, and renders speaker attribution bars for relayed replies', async () => {
    const channel = createGroupUiChannel();
    const client = createBotsClient({
      baseUrl: 'http://localhost:3000',
      wsUrl: 'ws://localhost:3000/ws',
      bridge: channel.bridge,
    });
    clients.push(client);

    const wrapper = mount(BotsWorkspace, {
      props: { client },
      attachTo: document.body,
    });
    mountedWrappers.push(wrapper);

    await client.initialize();
    await flushPromises();

    // Open GroupModal from sidebar
    await wrapper.get('[data-testid="create-group-btn"]').trigger('click');
    await flushPromises();

    // Modal is teleported to body
    const nameInput = document.body.querySelector(
      '[data-testid="group-name-input"]',
    ) as HTMLInputElement;
    expect(nameInput).not.toBeNull();
    nameInput.value = 'Design & Eng';
    nameInput.dispatchEvent(new Event('input'));
    await flushPromises();

    // Select Muse so the group contains Prime, Coder, and Muse
    const memberOptions = Array.from(
      document.body.querySelectorAll<HTMLButtonElement>(
        '[data-testid="group-member-option"]',
      ),
    );
    const museOption = memberOptions.find((el) => el.textContent?.includes('Muse'));
    expect(museOption).toBeDefined();
    museOption!.click();
    await flushPromises();

    // Submit form
    const form = document.body.querySelector(
      '[data-testid="group-modal"] form',
    ) as HTMLFormElement;
    form.dispatchEvent(new Event('submit', { cancelable: true }));
    await flushPromises();

    // Group is now selected and @mention bar is rendered
    expect(client.getState().selectedSessionId).toBe('group-design-eng');
    expect(wrapper.find('[data-testid="mention-bar"]').exists()).toBe(true);
    expect(wrapper.find('[data-testid="mention-all-pill"]').exists()).toBe(true);

    // Toggle @Coder pill and send message
    const memberPills = wrapper.findAll('[data-testid="mention-member-pill"]');
    const coderPill = memberPills.find((p) => p.text().includes('@Coder'));
    expect(coderPill).toBeDefined();
    await coderPill!.trigger('click');
    expect(coderPill!.attributes('aria-pressed')).toBe('true');

    const input = wrapper.get('[data-testid="chat-input"]');
    await input.setValue('Review the group protocol');
    await wrapper.get('[data-testid="chat-send-btn"]').trigger('submit');
    await flushPromises();

    expect(channel.sentPayloads).toHaveLength(1);
    expect(channel.sentPayloads[0]).toMatchObject({
      sessionId: 'group-design-eng',
      content: 'Review the group protocol',
      mentionBotIds: ['bot-coder'],
    });

    // Both relayed replies render with minimalist speaker attribution bars
    const speakerBars = wrapper.findAll('[data-testid="group-speaker-bar"]');
    expect(speakerBars.length).toBeGreaterThanOrEqual(2);
    expect(speakerBars[0]?.text()).toContain('Coder');
    expect(speakerBars[0]?.text()).toContain('TypeScript engineer');
    expect(speakerBars[1]?.text()).toContain('Muse');
    expect(speakerBars[1]?.text()).toContain('Visual designer');

    // Toggle @全员 pill and send second message
    await wrapper.get('[data-testid="mention-all-pill"]').trigger('click');
    await input.setValue('Sync everyone');
    await wrapper.get('[data-testid="chat-send-btn"]').trigger('submit');
    await flushPromises();

    expect(channel.sentPayloads).toHaveLength(2);
    expect(channel.sentPayloads[1]).toMatchObject({
      sessionId: 'group-design-eng',
      content: 'Sync everyone',
      mentionAll: true,
    });
  });
});
