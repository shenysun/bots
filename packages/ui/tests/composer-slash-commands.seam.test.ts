import { flushPromises, mount } from '@vue/test-utils';
import { afterEach, describe, expect, it } from 'vitest';
import {
  createBotsClient, WS_READY_STATE, type BotsClient, type PlatformBridge,
  type WebSocketCloseEventLike, type WebSocketLike, type WebSocketMessageEventLike,
} from '@bots/client-core';
import type {
  BotDto, DesktopHostDto, GroupDto, ModelTierStatuses, SkillDto,
  TurnOverrides, UserDto, WsReqFrame,
} from '@bots/protocol';
import AppShell from '../src/components/AppShell.vue';
import BotsWorkspace from '../src/components/BotsWorkspace.vue';
import { createTestClientState } from './support/test-client-state.js';

const NOW = '2026-12-26T00:00:00.000Z';
const USER: UserDto = { id: 'user-1', email: 'slash@bots.local', displayName: 'Slash Tester', createdAt: NOW };

const makeSkill = (id: string, name: string, slug: string, description: string, mountedBotIds: string[]): SkillDto => ({
  id, name, slug, description, content: `# ${name}\n- Check`, mountedBotIds, createdAt: NOW, updatedAt: NOW,
});

const makeHost = (id: string, machineId: string, label: string, online: boolean, remoteUseEnabled: boolean): DesktopHostDto => ({
  id, machineId, label, platform: 'darwin', arch: 'arm64', appVersion: '0.1.0',
  online, remoteUseEnabled, lastSeenAt: NOW, createdAt: NOW, updatedAt: NOW,
});

const makeBot = (id: string, name: string, executionEnabled: boolean, skillIds: string[], isDefault = false): BotDto => ({
  id, userId: USER.id, name, description: `${name} bot`, avatar: 'sparkles',
  systemPrompt: `You are ${name}.`, memoryNotes: '', executionEnabled,
  webSearchEnabled: true, targetPreference: 'auto', skillIds, secretIds: [], isDefault, createdAt: NOW, updatedAt: NOW,
});

const SKILL_RELEASE = makeSkill('skill-release', 'Release Checklist', 'release-checklist', 'Verify preflight release steps', ['bot-prime']);
const SKILL_REVIEW = makeSkill('skill-review', 'Code Review', 'code-review', 'Structured review checklist', ['bot-coder']);
const SKILL_UNMOUNTED = makeSkill('skill-unmounted', 'Secret Ops', 'secret-ops', 'Not mounted on active bot', []);
const MACHINE_ONLINE = makeHost('host-1', 'macbook-pro-1', 'MacBook Pro', true, true);
const MACHINE_DISABLED = makeHost('host-2', 'studio-mac-2', 'Mac Studio', true, false);
const MACHINE_OFFLINE = makeHost('host-3', 'linux-box-3', 'Linux Workstation', false, true);
const BOT_PRIME = makeBot('bot-prime', 'Prime', true, ['skill-release'], true);
const BOT_CODER = makeBot('bot-coder', 'Coder', false, ['skill-review']);
const GROUP_TEAM: GroupDto = {
  id: 'group-team', userId: USER.id, name: 'Release Crew', description: 'Prime & Coder',
  memberBotIds: ['bot-prime', 'bot-coder'], createdAt: NOW, updatedAt: NOW,
};
const MODEL_TIER_STATUSES: ModelTierStatuses = {
  default: { configured: true, warnings: [] },
  fast: { configured: true, warnings: [] },
  balanced: { configured: false, warnings: [] },
  deep: { configured: true, warnings: ['missing_vision'] },
};

async function typeDraft(wrapper: ReturnType<typeof mount>, value: string, caret = value.length) {
  const input = wrapper.get('[data-testid="chat-input"]');
  const textarea = input.element as HTMLTextAreaElement;
  await input.setValue(value);
  textarea.selectionStart = caret;
  textarea.selectionEnd = caret;
  await input.trigger('input');
  await flushPromises();
  return input;
}

function createWorkspaceChannel() {
  const sentPayloads: Array<{
    sessionId: string;
    content: string;
    turnOverrides?: TurnOverrides;
    mentionBotIds?: string[];
    mentionAll?: boolean;
  }> = [];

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
        this.onmessage?.({
          data: JSON.stringify({
            type: 'event',
            event: 'connection.ready',
            payload: { user: USER, connectionId: 'conn-slash-ui', modelTierStatuses: MODEL_TIER_STATUSES },
          }),
        });
      });
    }

    send(data: string): void {
      const req = JSON.parse(data) as WsReqFrame;
      const reply = (payload: unknown) =>
        this.onmessage?.({ data: JSON.stringify({ type: 'res', id: req.id, ok: true, data: payload }) });
      if (req.method === 'bots.list') reply({ bots: [BOT_PRIME, BOT_CODER] });
      else if (req.method === 'groups.list') reply({ groups: [GROUP_TEAM] });
      else if (req.method === 'machines.list') reply({ machines: [MACHINE_ONLINE, MACHINE_DISABLED, MACHINE_OFFLINE] });
      else if (req.method === 'skills.list') reply({ skills: [SKILL_RELEASE, SKILL_REVIEW, SKILL_UNMOUNTED] });
      else if (req.method === 'chat.messages.list') reply({ sessionId: (req.params as { sessionId: string }).sessionId, messages: [] });
      else if (req.method === 'chat.subscribe') reply({ mode: 'snapshot', sessionId: (req.params as { sessionId: string }).sessionId, runId: null, status: null });
      else if (req.method === 'chat.send') {
        const params = req.params as (typeof sentPayloads)[number];
        sentPayloads.push(params);
        reply({ runId: `run-${sentPayloads.length}`, sessionId: params.sessionId, deduplicated: false });
      }
    }

    close(code = 1000, reason = ''): void {
      this.readyState = WS_READY_STATE.CLOSED;
      this.onclose?.({ code, reason });
    }
  }

  const json = (body: unknown) => new Response(JSON.stringify(body), { status: 200, headers: { 'content-type': 'application/json' } });
  const fakeFetch: typeof globalThis.fetch = async (input) => {
    const url = String(input);
    if (url.endsWith('/healthz')) return json({ ok: true, service: 'bots-server', devLoginEnabled: true });
    if (url.endsWith('/api/auth/me')) return json({ user: USER });
    if (url.endsWith('/api/auth/ws-ticket')) return json({ ticket: 'ticket-slash', expiresAt: new Date(Date.now() + 60_000).toISOString() });
    return new Response(JSON.stringify({ error: { code: 'NOT_FOUND' } }), { status: 404 });
  };

  const bridge: PlatformBridge = {
    sessionToken: { get: () => null, set: () => {}, clear: () => {} },
    fetch: fakeFetch,
    createWebSocket: () => new InMemoryWs(),
    storage: { getItem: () => null, setItem: () => {}, removeItem: () => {} },
    randomUUID: () => `uuid-${sentPayloads.length + 1}`,
  };
  return { bridge, sentPayloads };
}

describe('Composer Slash Command Palette UI Seam', () => {
  const wrappers: Array<{ unmount: () => void }> = [];
  const clients: BotsClient[] = [];

  async function mountWorkspace() {
    const channel = createWorkspaceChannel();
    const client = createBotsClient({ baseUrl: 'http://localhost:3000', wsUrl: 'ws://localhost:3000/ws', bridge: channel.bridge });
    clients.push(client);
    const wrapper = mount(BotsWorkspace, { props: { client }, attachTo: document.body });
    wrappers.push(wrapper);
    await client.initialize();
    await flushPromises();
    return { channel, client, wrapper };
  }

  afterEach(() => {
    for (const w of wrappers) w.unmount();
    wrappers.length = 0;
    for (const c of clients) c.dispose();
    clients.length = 0;
    document.body.innerHTML = '';
  });

  it('navigates Stage 1 -> Stage 2 via keyboard, attaches/removes chips, and forwards turnOverrides over WS chat.send', async () => {
    const { channel, wrapper } = await mountWorkspace();

    const input = await typeDraft(wrapper, '/');
    expect(wrapper.find('[data-testid="mention-autocomplete"]').exists()).toBe(true);
    expect(wrapper.findAll('[data-testid="mention-autocomplete-item"]').map((el) => el.text())).toEqual([
      expect.stringContaining('/skill'),
      expect.stringContaining('/target'),
      expect.stringContaining('/tier'),
      expect.stringContaining('/help'),
    ]);

    // ArrowDown x2 -> /tier, Tab drills into Stage 2 tier options
    await input.trigger('keydown', { key: 'ArrowDown' });
    await input.trigger('keydown', { key: 'ArrowDown' });
    await input.trigger('keydown', { key: 'Tab' });
    await flushPromises();
    expect((input.element as HTMLTextAreaElement).value).toBe('/tier ');
    expect(wrapper.findAll('[data-testid="mention-autocomplete-item"]').map((el) => el.text())).toEqual([
      expect.stringContaining('fast'),
      expect.stringContaining('balanced'),
      expect.stringContaining('deep'),
      expect.stringContaining('default'),
    ]);

    // ArrowDown x2 -> deep, ArrowUp -> balanced, ArrowDown -> deep, Enter commits chip
    await input.trigger('keydown', { key: 'ArrowDown' });
    await input.trigger('keydown', { key: 'ArrowDown' });
    await input.trigger('keydown', { key: 'ArrowUp' });
    await input.trigger('keydown', { key: 'ArrowDown' });
    await input.trigger('keydown', { key: 'Enter' });
    await flushPromises();
    expect(channel.sentPayloads).toHaveLength(0);
    expect((input.element as HTMLTextAreaElement).value).toBe('');
    expect(wrapper.find('[data-testid="composer-slash-chip-tier"]').text()).toContain('Deep');

    // Escape closes popover without clearing committed chip
    await typeDraft(wrapper, '/target ');
    expect(wrapper.find('[data-testid="mention-autocomplete"]').exists()).toBe(true);
    await input.trigger('keydown', { key: 'Escape' });
    await flushPromises();
    expect(wrapper.find('[data-testid="mention-autocomplete"]').exists()).toBe(false);

    // Select /target cloud, then /skill release-checklist, then remove /target and select MacBook Pro
    await typeDraft(wrapper, '/target cl');
    await wrapper.get('[data-testid="mention-autocomplete-item"]').trigger('click');
    await flushPromises();
    expect(wrapper.find('[data-testid="composer-slash-chip-target"]').text()).toContain('仅云端');

    await typeDraft(wrapper, '/skill ');
    const skillItems = wrapper.findAll('[data-testid="mention-autocomplete-item"]');
    expect(skillItems).toHaveLength(1);
    expect(skillItems[0]!.text()).toContain('release-checklist');
    await skillItems[0]!.trigger('click');
    await flushPromises();
    expect(wrapper.find('[data-testid="composer-slash-chip-skill"]').text()).toContain('release-checklist');

    await wrapper.get('[data-testid="composer-slash-chip-remove-target"]').trigger('click');
    await flushPromises();
    expect(wrapper.find('[data-testid="composer-slash-chip-target"]').exists()).toBe(false);

    await typeDraft(wrapper, '/target MacBook');
    await wrapper.get('[data-testid="mention-autocomplete-item"]').trigger('click');
    await flushPromises();
    expect(wrapper.find('[data-testid="composer-slash-chip-target"]').text()).toContain('MacBook Pro');

    await typeDraft(wrapper, 'Run release checks');
    await wrapper.get('[data-testid="chat-send-btn"]').trigger('submit');
    await flushPromises();
    expect(channel.sentPayloads).toHaveLength(1);
    expect(channel.sentPayloads[0]).toMatchObject({
      sessionId: 'bot-prime',
      content: 'Run release checks',
      turnOverrides: {
        skillSlug: 'release-checklist',
        target: { targetPreference: 'prefer_desktop', preferredMachineId: 'macbook-pro-1' },
        modelTier: 'deep',
      },
    });
  });

  it('resets chips on send and session switch, commits bare /target & /tier without empty send, and submits bare /skill <slug>', async () => {
    const { channel, client, wrapper } = await mountWorkspace();

    // Bare /target cloud commits chip without sending; send button remains disabled
    const input = await typeDraft(wrapper, '/target cloud');
    await input.trigger('keydown', { key: 'Escape' });
    await wrapper.get('[data-testid="chat-send-btn"]').trigger('submit');
    await flushPromises();
    expect(channel.sentPayloads).toHaveLength(0);
    expect((input.element as HTMLTextAreaElement).value).toBe('');
    expect(wrapper.find('[data-testid="composer-slash-chip-target"]').text()).toContain('仅云端');
    expect((wrapper.get('[data-testid="chat-send-btn"]').element as HTMLButtonElement).disabled).toBe(true);

    // Bare /tier deep commits second chip without sending
    await typeDraft(wrapper, '/tier deep');
    await input.trigger('keydown', { key: 'Escape' });
    await input.trigger('keydown', { key: 'Enter' });
    await flushPromises();
    expect(channel.sentPayloads).toHaveLength(0);
    expect(wrapper.find('[data-testid="composer-slash-chip-tier"]').text()).toContain('Deep');

    // Session switch clears chips
    await client.selectSession(BOT_CODER.id);
    await flushPromises();
    expect(wrapper.find('[data-testid="composer-slash-chips"]').exists()).toBe(false);

    // Bare /skill via chip selection + Enter submits content '/skill release-checklist' and resets chips
    await client.selectSession(BOT_PRIME.id);
    await flushPromises();
    await typeDraft(wrapper, '/skill release-checklist');
    await input.trigger('keydown', { key: 'Enter' });
    await flushPromises();
    expect(channel.sentPayloads).toHaveLength(0);
    expect((wrapper.get('[data-testid="chat-send-btn"]').element as HTMLButtonElement).disabled).toBe(false);
    await input.trigger('keydown', { key: 'Enter' });
    await flushPromises();
    expect(channel.sentPayloads).toHaveLength(1);
    expect(channel.sentPayloads[0]).toMatchObject({
      sessionId: 'bot-prime',
      content: '/skill release-checklist',
      turnOverrides: { skillSlug: 'release-checklist' },
    });
    expect(wrapper.find('[data-testid="composer-slash-chips"]').exists()).toBe(false);

    // Direct typed bare /skill release-checklist (escaped popover) also sends cleanly
    await typeDraft(wrapper, '/skill release-checklist');
    await input.trigger('keydown', { key: 'Escape' });
    await input.trigger('keydown', { key: 'Enter' });
    await flushPromises();
    expect(channel.sentPayloads[1]).toMatchObject({
      content: '/skill release-checklist',
      turnOverrides: { skillSlug: 'release-checklist' },
    });
  });

  it('extracts valid inline leading commands and passes unrecognized /... inputs through untouched', async () => {
    const { channel, wrapper } = await mountWorkspace();
    const submitInline = async (text: string) => {
      const input = await typeDraft(wrapper, text);
      await input.trigger('keydown', { key: 'Enter' });
      await flushPromises();
    };

    await submitInline('/tier deep /target cloud run tests');
    expect(channel.sentPayloads.at(-1)).toMatchObject({
      content: 'run tests',
      turnOverrides: { modelTier: 'deep', target: { targetPreference: 'cloud_only' } },
    });

    await submitInline('/tier default /target desktop inspect logs');
    expect(channel.sentPayloads.at(-1)).toMatchObject({
      content: 'inspect logs',
      turnOverrides: { modelTier: null, target: { targetPreference: 'prefer_desktop' } },
    });
    expect(channel.sentPayloads.at(-1)?.turnOverrides?.target).not.toHaveProperty('preferredMachineId');

    await submitInline('/target MacBook Pro /skill release-checklist deploy now');
    expect(channel.sentPayloads.at(-1)).toMatchObject({
      content: 'deploy now',
      turnOverrides: {
        skillSlug: 'release-checklist',
        target: { targetPreference: 'prefer_desktop', preferredMachineId: 'macbook-pro-1' },
      },
    });

    for (const raw of ['/etc/hosts', '/shrug', '/tier ultra do x', '/skill missing do x', '/skill secret-ops do x']) {
      await submitInline(raw);
      expect(channel.sentPayloads.at(-1)?.content).toBe(raw);
      expect(channel.sentPayloads.at(-1)?.turnOverrides).toBeUndefined();
    }
  });

  it('opens and dismisses local /help strip without sending any WebSocket frame', async () => {
    const { channel, wrapper } = await mountWorkspace();

    const input = await typeDraft(wrapper, '/he');
    await input.trigger('keydown', { key: 'Enter' });
    await flushPromises();
    expect(channel.sentPayloads).toHaveLength(0);
    expect((input.element as HTMLTextAreaElement).value).toBe('');
    const helpStrip = wrapper.get('[data-testid="composer-slash-help"]');
    expect(helpStrip.text()).toContain('/skill');
    expect(helpStrip.text()).toContain('/target');
    expect(helpStrip.text()).toContain('/tier');

    await wrapper.get('[data-testid="composer-slash-help-dismiss"]').trigger('click');
    await flushPromises();
    expect(wrapper.find('[data-testid="composer-slash-help"]').exists()).toBe(false);

    await typeDraft(wrapper, '/help');
    await input.trigger('keydown', { key: 'Escape' });
    await input.trigger('keydown', { key: 'Enter' });
    await flushPromises();
    expect(channel.sentPayloads).toHaveLength(0);
    expect(wrapper.find('[data-testid="composer-slash-help"]').exists()).toBe(true);
  });

  it('opens local /help via Enter or Send button while disconnected and strips leading whitespace on Stage 2 chip commit', async () => {
    const state = createTestClientState({
      user: USER,
      bots: [BOT_PRIME],
      selectedSessionId: BOT_PRIME.id,
      wsStatus: 'disconnected',
      skills: [SKILL_RELEASE],
      machines: [MACHINE_ONLINE],
      modelTierStatuses: MODEL_TIER_STATUSES,
    });
    const wrapper = mount(AppShell, { props: { state }, attachTo: document.body });
    wrappers.push(wrapper);

    // 1. /help submit via Enter while disconnected opens local help strip without emitting sendMessage
    const input = await typeDraft(wrapper, '/help');
    await input.trigger('keydown', { key: 'Escape' });
    await input.trigger('keydown', { key: 'Enter' });
    await flushPromises();
    expect(wrapper.emitted('sendMessage')).toBeUndefined();
    expect((input.element as HTMLTextAreaElement).value).toBe('');
    expect(wrapper.find('[data-testid="composer-slash-help"]').exists()).toBe(true);

    // Dismiss and verify clicking/submitting Send button on /help also works while disconnected
    await wrapper.get('[data-testid="composer-slash-help-dismiss"]').trigger('click');
    await flushPromises();
    await typeDraft(wrapper, '  /help  ');
    const sendBtn = wrapper.get('[data-testid="chat-send-btn"]');
    expect((sendBtn.element as HTMLButtonElement).disabled).toBe(false);
    await sendBtn.trigger('submit');
    await flushPromises();
    expect(wrapper.emitted('sendMessage')).toBeUndefined();
    expect((input.element as HTMLTextAreaElement).value).toBe('');
    expect(wrapper.find('[data-testid="composer-slash-help"]').exists()).toBe(true);

    // 2. Committing a Stage 2 chip from leading whitespace leaves no stray spaces in draft
    await typeDraft(wrapper, '  /tier ');
    await input.trigger('keydown', { key: 'Enter' });
    await flushPromises();
    expect(wrapper.find('[data-testid="composer-slash-chip-tier"]').text()).toContain('Fast');
    expect((input.element as HTMLTextAreaElement).value).toBe('');

    // Also when trailing prose exists after the caret
    await typeDraft(wrapper, '  /tier de  check logs', '  /tier de'.length);
    await input.trigger('keydown', { key: 'Enter' });
    await flushPromises();
    expect(wrapper.find('[data-testid="composer-slash-chip-tier"]').text()).toContain('Deep');
    expect((input.element as HTMLTextAreaElement).value).toBe('check logs');
  });

  it('unions group mounted skills and keeps slash palette mutually exclusive with @mention', async () => {
    const state = createTestClientState({
      user: USER,
      bots: [BOT_PRIME, BOT_CODER],
      groups: [GROUP_TEAM],
      selectedSessionId: GROUP_TEAM.id,
      skills: [SKILL_RELEASE, SKILL_REVIEW, SKILL_UNMOUNTED],
      machines: [MACHINE_ONLINE],
      modelTierStatuses: MODEL_TIER_STATUSES,
    });
    const wrapper = mount(AppShell, { props: { state } });
    wrappers.push(wrapper);

    const input = await typeDraft(wrapper, '/skill ');
    expect(wrapper.get('[data-testid="mention-autocomplete"]').attributes('aria-label')).toBe('斜杠指令建议');
    expect(wrapper.findAll('[data-testid="mention-autocomplete-item"]').map((el) => el.text())).toEqual([
      expect.stringContaining('release-checklist'),
      expect.stringContaining('code-review'),
    ]);

    await typeDraft(wrapper, '/tier deep @Co');
    expect(wrapper.findAll('[data-testid="mention-autocomplete"]')).toHaveLength(1);
    expect(wrapper.get('[data-testid="mention-autocomplete"]').attributes('aria-label')).toBe('提及群组成员');
    expect(wrapper.get('[data-testid="mention-autocomplete-item"]').text()).toContain('@Coder');

    await input.trigger('keydown', { key: 'Enter' });
    await flushPromises();
    expect((input.element as HTMLTextAreaElement).value).toBe('/tier deep @Coder ');
    await typeDraft(wrapper, '/tier deep @Coder please check');
    await input.trigger('keydown', { key: 'Enter' });
    await flushPromises();
    expect(wrapper.emitted('sendMessage')?.[0]).toEqual([
      GROUP_TEAM.id,
      { content: '@Coder please check', mentionBotIds: [BOT_CODER.id], turnOverrides: { modelTier: 'deep' } },
    ]);
  });

  it('shows host online/remote-use badges, executionEnabled: false hint, tier warnings, and PendingMessageBar override tags', async () => {
    const state = createTestClientState({
      user: USER,
      bots: [BOT_PRIME, BOT_CODER],
      selectedSessionId: BOT_CODER.id,
      skills: [SKILL_REVIEW],
      machines: [MACHINE_ONLINE, MACHINE_DISABLED, MACHINE_OFFLINE],
      modelTierStatuses: MODEL_TIER_STATUSES,
      pendingMessageBySessionId: {
        [BOT_CODER.id]: {
          id: 'pending-1',
          sessionId: BOT_CODER.id,
          content: 'Queued follow-up',
          turnOverrides: {
            skillSlug: 'code-review',
            target: { targetPreference: 'prefer_desktop', preferredMachineId: 'macbook-pro-1' },
            modelTier: 'deep',
          },
          createdAt: NOW,
        },
      },
    });
    const wrapper = mount(AppShell, { props: { state } });
    wrappers.push(wrapper);

    expect(wrapper.findAll('[data-testid="pending-override-tag"]').map((t) => t.text())).toEqual([
      '/skill code-review',
      '/target MacBook Pro',
      '/tier Deep',
    ]);

    await typeDraft(wrapper, '/ta');
    expect(wrapper.get('[data-testid="mention-autocomplete-item"]').text()).toContain('执行已关闭');

    await typeDraft(wrapper, '/target ');
    const targetItems = wrapper.findAll('[data-testid="mention-autocomplete-item"]');
    expect(targetItems.some((el) => el.text().includes('MacBook Pro') && el.text().includes('在线'))).toBe(true);
    expect(targetItems.some((el) => el.text().includes('Mac Studio') && el.text().includes('远程已关闭'))).toBe(true);
    expect(targetItems.some((el) => el.text().includes('Linux Workstation') && el.text().includes('离线'))).toBe(true);

    await targetItems[1]!.trigger('click');
    await flushPromises();
    expect(wrapper.find('[data-testid="slash-execution-disabled-hint"]').exists()).toBe(true);

    await typeDraft(wrapper, '/tier ');
    const tierItems = wrapper.findAll('[data-testid="mention-autocomplete-item"]');
    expect(tierItems.find((el) => el.text().includes('fast'))!.text()).toContain('已配置');
    expect(tierItems.find((el) => el.text().includes('balanced'))!.text()).toContain('未配置');
    expect(tierItems.find((el) => el.text().includes('deep'))!.text()).toContain('需注意');
    expect(tierItems.find((el) => el.text().includes('default'))!.text()).toContain('默认');
  });
});
