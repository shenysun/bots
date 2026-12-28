import { afterEach, describe, expect, it } from 'vitest';
import { flushPromises, mount } from '@vue/test-utils';
import {
  createBotsClient,
  WS_READY_STATE,
  type BotsClient,
  type PlatformBridge,
  type WebSocketCloseEventLike,
  type WebSocketLike,
  type WebSocketMessageEventLike,
} from '@bots/client-core';
import type { BotDto, SkillDto, UserDto, WsReqFrame } from '@bots/protocol';
import AccountSettingsDrawer from '../src/components/AccountSettingsDrawer.vue';
import BotsWorkspace from '../src/components/BotsWorkspace.vue';
import ProfileDrawer from '../src/components/ProfileDrawer.vue';

const NOW = '2026-12-22T00:00:00.000Z';

const USER: UserDto = {
  id: 'u1',
  email: 'user@example.com',
  displayName: 'Alice',
  createdAt: NOW,
};

const BOT_CODER: BotDto = {
  id: 'bot-coder',
  userId: 'u1',
  name: 'Coder',
  description: 'Coding specialist',
  avatar: 'code',
  systemPrompt: 'You are Coder.',
  memoryNotes: '',
  executionEnabled: true,
  webSearchEnabled: false,
  targetPreference: 'auto',
  skillIds: ['skill-review'],
  secretIds: [],
  isDefault: false,
  createdAt: NOW,
  updatedAt: NOW,
};

const BOT_PRIME: BotDto = {
  id: 'bot-prime',
  userId: 'u1',
  name: 'Prime',
  description: 'Default Bot',
  avatar: 'sparkles',
  systemPrompt: 'You are Prime.',
  memoryNotes: '',
  executionEnabled: true,
  webSearchEnabled: true,
  targetPreference: 'auto',
  skillIds: ['skill-review'],
  secretIds: [],
  isDefault: true,
  createdAt: NOW,
  updatedAt: NOW,
};

const SKILL_REVIEW: SkillDto = {
  id: 'skill-review',
  name: '代码评审规范',
  slug: 'code-review',
  description: '提交前执行三步结构化代码评审',
  content: '# 代码评审\n\n- 检查边界条件\n- 确认 `pnpm check` 通过',
  mountedBotIds: ['bot-prime'],
  createdAt: NOW,
  updatedAt: NOW,
};

const SKILL_RELEASE: SkillDto = {
  id: 'skill-release',
  name: '发版清单',
  slug: 'release-checklist',
  description: '线上发布前校验与回滚步骤',
  content: '## 发版步骤\n\n1. 核对迁移脚本\n2. 验证灰度指标',
  mountedBotIds: [],
  createdAt: NOW,
  updatedAt: NOW,
};

describe('Skills Drawer UI — ProfileDrawer mounted skills & preview', () => {
  const wrappers: Array<ReturnType<typeof mount>> = [];

  afterEach(() => {
    for (const w of wrappers) {
      w.unmount();
    }
    wrappers.length = 0;
  });

  it('lists only the current Bot mounted skills with name, slug, description and opens read-only Markdown preview modal', async () => {
    const wrapper = mount(ProfileDrawer, {
      attachTo: document.body,
      props: {
        open: true,
        bot: BOT_PRIME,
        skills: [SKILL_REVIEW, SKILL_RELEASE],
        executionTargetStatus: {
          kind: 'cloud_sandbox',
          status: 'ready',
          label: 'Personal Cloud Sandbox',
        },
      },
    });
    wrappers.push(wrapper);

    const skillsSection = wrapper.get('[data-testid="profile-drawer-skills"]');
    expect(skillsSection.find('[data-testid="profile-skill-item-skill-review"]').exists()).toBe(true);
    expect(skillsSection.find('[data-testid="profile-skill-item-skill-release"]').exists()).toBe(false);

    const skillItem = skillsSection.get('[data-testid="profile-skill-item-skill-review"]');
    expect(skillItem.text()).toContain('代码评审规范');
    expect(skillItem.text()).toContain('code-review');
    expect(skillItem.text()).toContain('提交前执行三步结构化代码评审');

    // Strictly read-only: zero inputs/forms
    expect(wrapper.findAll('input, textarea, select, form').length).toBe(0);

    // Click to open read-only Markdown preview modal
    await skillItem.trigger('click');
    await flushPromises();

    const modal = document.body.querySelector('[data-testid="skill-preview-modal"]');
    expect(modal).not.toBeNull();
    expect(modal?.querySelector('[data-testid="skill-preview-name"]')?.textContent).toContain(
      '代码评审规范',
    );
    expect(modal?.querySelector('[data-testid="skill-preview-slug"]')?.textContent).toContain(
      'code-review',
    );
    expect(
      modal?.querySelector('[data-testid="skill-preview-description"]')?.textContent,
    ).toContain('提交前执行三步结构化代码评审');
    const contentEl = modal?.querySelector('[data-testid="skill-preview-content"]');
    expect(contentEl?.querySelector('h1')?.textContent).toBe('代码评审');
    expect(contentEl?.querySelector('code')?.textContent).toBe('pnpm check');
    expect(modal?.querySelectorAll('input, textarea, select, form').length).toBe(0);

    // Pressing Escape closes ONLY the preview modal, leaving ProfileDrawer open
    document.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true }));
    await flushPromises();

    expect(document.body.querySelector('[data-testid="skill-preview-modal"]')).toBeNull();
    expect(wrapper.emitted('close')).toBeUndefined();
  });
});

describe('Skills Drawer UI — AccountSettingsDrawer skills list, preview & confirmed delete', () => {
  const wrappers: Array<ReturnType<typeof mount>> = [];

  afterEach(() => {
    for (const w of wrappers) {
      w.unmount();
    }
    wrappers.length = 0;
  });

  it('shows empty-state hint directing users to create Skills via chat when user has no skills', () => {
    const wrapper = mount(AccountSettingsDrawer, {
      props: {
        open: true,
        user: USER,
        wsStatus: 'connected',
        skills: [],
        bots: [BOT_PRIME],
      },
    });
    wrappers.push(wrapper);

    const empty = wrapper.get('[data-testid="account-skills-empty"]');
    expect(empty.text()).toContain('对话');
    expect(wrapper.findAll('input, textarea, select, form').length).toBe(0);
  });

  it('lists all user skills with mounted Bot badges, previews rendered Markdown, and requires confirmation before emitting deleteSkill', async () => {
    // Deliberately reverse mountedBotIds relative to props.bots to verify deterministic ordering
    const sharedSkill: SkillDto = {
      ...SKILL_REVIEW,
      mountedBotIds: ['bot-coder', 'bot-prime'],
    };
    const wrapper = mount(AccountSettingsDrawer, {
      attachTo: document.body,
      props: {
        open: true,
        user: USER,
        wsStatus: 'connected',
        skills: [sharedSkill, SKILL_RELEASE],
        bots: [BOT_PRIME, BOT_CODER],
      },
    });
    wrappers.push(wrapper);

    expect(wrapper.get('[data-testid="account-skills-count"]').text().trim()).toBe('2');
    expect(wrapper.findAll('input, textarea, select, form').length).toBe(0);

    // Mounted Bot badges on shared skill render in deterministic bots order (Prime, then Coder)
    const listBadges = wrapper
      .findAll('[data-testid^="account-skill-bot-badge-skill-review-"]')
      .map((el) => el.text().trim());
    expect(listBadges).toEqual(['Prime', 'Coder']);
    // Unmounted skill indicates not mounted
    expect(
      wrapper.get('[data-testid="account-skill-item-skill-release"]').text(),
    ).toContain('未挂载');

    // Click to preview rendered Markdown + mounted Bot badges in the same deterministic order
    await wrapper.get('[data-testid="account-skill-preview-skill-review"]').trigger('click');
    await flushPromises();

    const modal = document.body.querySelector('[data-testid="skill-preview-modal"]');
    expect(modal).not.toBeNull();
    const modalBadges = Array.from(
      modal?.querySelectorAll('[data-testid="skill-preview-mounted-bots"] span.rounded-pill') ?? [],
    ).map((el) => el.textContent?.trim());
    expect(modalBadges).toEqual(['Prime', 'Coder']);
    expect(
      modal?.querySelector('[data-testid="skill-preview-content"] h1')?.textContent,
    ).toBe('代码评审');

    // Close preview via Escape without closing drawer
    document.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true }));
    await flushPromises();
    expect(document.body.querySelector('[data-testid="skill-preview-modal"]')).toBeNull();
    expect(wrapper.emitted('close')).toBeUndefined();

    // Confirmed delete flow: first click shows confirmation bar without emitting
    await wrapper.get('[data-testid="account-skill-delete-skill-review"]').trigger('click');
    expect(wrapper.emitted('deleteSkill')).toBeUndefined();
    expect(
      wrapper.find('[data-testid="account-skill-delete-confirm-bar-skill-review"]').exists(),
    ).toBe(true);

    // Cancel dismisses confirmation bar without emitting
    await wrapper.get('[data-testid="account-skill-delete-cancel-skill-review"]').trigger('click');
    expect(wrapper.emitted('deleteSkill')).toBeUndefined();
    expect(
      wrapper.find('[data-testid="account-skill-delete-confirm-bar-skill-review"]').exists(),
    ).toBe(false);

    // Second delete + confirm emits deleteSkill
    await wrapper.get('[data-testid="account-skill-delete-skill-review"]').trigger('click');
    await wrapper.get('[data-testid="account-skill-delete-confirm-skill-review"]').trigger('click');
    expect(wrapper.emitted('deleteSkill')).toEqual([['skill-review']]);
  });
});

function createWorkspaceSkillChannel() {
  let bots: BotDto[] = [BOT_PRIME, BOT_CODER];
  let skills: SkillDto[] = [
    { ...SKILL_REVIEW, mountedBotIds: ['bot-prime', 'bot-coder'] },
    SKILL_RELEASE,
  ];
  const deletedSkillIds: string[] = [];
  let activeSocket: InMemoryWs | null = null;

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
        this.emitEvent('connection.ready', { user: USER, connectionId: 'conn-1' });
      });
    }

    emitEvent(event: string, payload: unknown): void {
      this.onmessage?.({
        data: JSON.stringify({ type: 'event', event, payload }),
      });
    }

    send(data: string): void {
      const req = JSON.parse(data) as WsReqFrame;
      const ok = (payload: unknown) => {
        this.onmessage?.({
          data: JSON.stringify({ type: 'res', id: req.id, ok: true, data: payload }),
        });
      };

      switch (req.method) {
        case 'bots.list':
          ok({ bots });
          return;
        case 'groups.list':
          ok({ groups: [] });
          return;
        case 'machines.list':
          ok({ machines: [] });
          return;
        case 'connectors.list':
          ok({ connectors: [] });
          return;
        case 'memories.list':
          ok({ memories: [] });
          return;
        case 'skills.list':
          ok({ skills });
          return;
        case 'skills.delete': {
          const { skillId } = req.params as { skillId: string };
          deletedSkillIds.push(skillId);
          skills = skills.filter((s) => s.id !== skillId);
          bots = bots.map((b) => ({
            ...b,
            skillIds: (b.skillIds ?? []).filter((id) => id !== skillId),
          }));
          this.emitEvent('skills.updated', { skills });
          this.emitEvent('bots.updated', { bots });
          ok({ deleted: true, skillId });
          return;
        }
        case 'chat.messages.list': {
          const { sessionId } = req.params as { sessionId: string };
          ok({ sessionId, messages: [] });
          return;
        }
        case 'chat.subscribe': {
          const { sessionId } = req.params as { sessionId: string };
          ok({ mode: 'snapshot', sessionId, runId: null, status: null });
          return;
        }
        default:
          this.onmessage?.({
            data: JSON.stringify({
              type: 'res',
              id: req.id,
              ok: false,
              error: { code: 'BAD_REQUEST', message: `Unknown method: ${req.method}` },
            }),
          });
      }
    }

    close(code = 1000, reason = ''): void {
      this.readyState = WS_READY_STATE.CLOSED;
      this.onclose?.({ code, reason });
    }
  }

  const fakeFetch: typeof globalThis.fetch = async (input) => {
    const url = typeof input === 'string' ? input : input.toString();
    const path = new URL(url).pathname;
    const jsonRes = (status: number, body: unknown) =>
      new Response(JSON.stringify(body), {
        status,
        headers: { 'content-type': 'application/json' },
      });

    if (path === '/healthz') {
      return jsonRes(200, { ok: true, service: 'bots-server', devLoginEnabled: true });
    }
    if (path === '/api/auth/me' || path === '/api/auth/dev-login') {
      return jsonRes(200, { user: USER });
    }
    if (path === '/api/auth/ws-ticket') {
      return jsonRes(200, {
        ticket: 'ticket-1',
        expiresAt: new Date(Date.now() + 30_000).toISOString(),
      });
    }
    return jsonRes(404, { error: { code: 'NOT_FOUND', message: 'Not found' } });
  };

  const storage = new Map<string, string>();
  const bridge: PlatformBridge = {
    fetch: fakeFetch,
    createWebSocket: () => {
      activeSocket = new InMemoryWs();
      return activeSocket;
    },
    storage: {
      getItem: (k) => storage.get(k) ?? null,
      setItem: (k, v) => {
        storage.set(k, v);
      },
      removeItem: (k) => {
        storage.delete(k);
      },
    },
    randomUUID: () => crypto.randomUUID(),
  };

  return { bridge, deletedSkillIds };
}

describe('Skills Workspace Seam — BotsWorkspace -> AppShell -> Drawers', () => {
  const clients: BotsClient[] = [];
  const wrappers: Array<ReturnType<typeof mount>> = [];

  afterEach(() => {
    for (const w of wrappers) {
      w.unmount();
    }
    wrappers.length = 0;
    for (const c of clients) {
      c.dispose();
    }
    clients.length = 0;
  });

  it('wires hydrated skills into ProfileDrawer and AccountSettingsDrawer and deletes via skills.delete RPC', async () => {
    const channel = createWorkspaceSkillChannel();
    const client = createBotsClient({
      baseUrl: 'http://localhost',
      wsUrl: 'ws://localhost/ws',
      bridge: channel.bridge,
      heartbeatIntervalMs: 60_000,
    });
    clients.push(client);

    await client.devQuickLogin();
    const wrapper = mount(BotsWorkspace, {
      attachTo: document.body,
      props: { client },
    });
    wrappers.push(wrapper);
    await flushPromises();

    // Open ProfileDrawer and verify mounted skill is shown
    await wrapper.get('[data-testid="open-profile-drawer-btn"]').trigger('click');
    await flushPromises();
    expect(
      wrapper.find('[data-testid="profile-skill-item-skill-review"]').exists(),
    ).toBe(true);
    expect(
      wrapper.find('[data-testid="profile-skill-item-skill-release"]').exists(),
    ).toBe(false);

    // Open AccountSettingsDrawer and confirm-delete skill-review
    await wrapper
      .get('[data-testid="desktop-sidebar"] [data-testid="open-settings-drawer-btn"]')
      .trigger('click');
    await flushPromises();
    expect(
      wrapper.find('[data-testid="account-skill-item-skill-review"]').exists(),
    ).toBe(true);

    await wrapper.get('[data-testid="account-skill-delete-skill-review"]').trigger('click');
    await wrapper.get('[data-testid="account-skill-delete-confirm-skill-review"]').trigger('click');
    await flushPromises();

    expect(channel.deletedSkillIds).toEqual(['skill-review']);
    expect(
      wrapper.find('[data-testid="account-skill-item-skill-review"]').exists(),
    ).toBe(false);
    expect(
      wrapper.find('[data-testid="account-skill-item-skill-release"]').exists(),
    ).toBe(true);
  });
});
