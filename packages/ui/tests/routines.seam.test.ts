import { flushPromises, mount } from '@vue/test-utils';
import { describe, expect, it } from 'vitest';
import {
  createBotsClient,
  WS_READY_STATE,
  type PlatformBridge,
  type WebSocketCloseEventLike,
  type WebSocketLike,
  type WebSocketMessageEventLike,
} from '@bots/client-core';
import type {
  BotDto,
  ChatMessageDto,
  GroupDto,
  RoutineDto,
  WsReqFrame,
} from '@bots/protocol';
import BotsWorkspace from '../src/components/BotsWorkspace.vue';
import ChatStage from '../src/components/ChatStage.vue';
import ProfileDrawer from '../src/components/ProfileDrawer.vue';
import RoutinesDrawer from '../src/components/RoutinesDrawer.vue';

const PRIME_BOT: BotDto = {
  id: 'bot-prime',
  userId: 'user-1',
  name: 'Prime',
  description: 'Default personal Bot',
  avatar: 'sparkles',
  systemPrompt: 'Helpful assistant.',
  memoryNotes: '',
  executionEnabled: true,
  webSearchEnabled: true,
  targetPreference: 'auto',
  skillIds: [],
  secretIds: [],
  isDefault: true,
  createdAt: '2026-12-22T00:00:00.000Z',
  updatedAt: '2026-12-22T00:00:00.000Z',
};

const REVIEWER_BOT: BotDto = {
  id: 'bot-reviewer',
  userId: 'user-1',
  name: 'Reviewer',
  description: 'Code reviewer',
  avatar: 'shield',
  systemPrompt: 'Review code carefully.',
  memoryNotes: '',
  executionEnabled: true,
  webSearchEnabled: false,
  targetPreference: 'cloud_only',
  skillIds: [],
  secretIds: [],
  isDefault: false,
  createdAt: '2026-12-22T00:00:00.000Z',
  updatedAt: '2026-12-22T00:00:00.000Z',
};

const ENG_GROUP: GroupDto = {
  id: 'grp-eng',
  userId: 'user-1',
  name: 'Engineering Sync',
  description: 'Daily engineering standup group',
  memberBotIds: ['bot-prime', 'bot-reviewer'],
  createdAt: '2026-12-22T00:00:00.000Z',
  updatedAt: '2026-12-22T00:00:00.000Z',
};

const BOT_SCHEDULE_ROUTINE: RoutineDto = {
  id: 'rt-bot-1',
  userId: 'user-1',
  name: 'Morning PR Digest',
  prompt: 'Summarize yesterday PRs',
  target: { type: 'bot', id: 'bot-prime' },
  trigger: {
    kind: 'schedule',
    scheduleKind: 'cron',
    cron: '0 9 * * 1-5',
    timezone: 'Asia/Shanghai',
  },
  enabled: true,
  nextRunAt: '2026-12-23T01:00:00.000Z',
  lastRunAt: '2026-12-22T01:00:00.000Z',
  lastRunStatus: 'succeeded',
  lastError: null,
  consecutiveFailures: 0,
  createdAt: '2026-12-22T00:00:00.000Z',
  updatedAt: '2026-12-22T00:00:00.000Z',
};

const GROUP_WEBHOOK_ROUTINE: RoutineDto = {
  id: 'rt-grp-1',
  userId: 'user-1',
  name: 'CI Alert Hook',
  prompt: 'Triage CI failure payload',
  target: { type: 'group', id: 'grp-eng', mentionBotIds: ['bot-reviewer'] },
  trigger: {
    kind: 'webhook',
    tokenPrefix: 'brt_abc1',
    webhookUrl: 'http://127.0.0.1:3000/api/webhooks/routines/rt-grp-1',
  },
  enabled: false,
  nextRunAt: null,
  lastRunAt: '2026-12-22T02:00:00.000Z',
  lastRunStatus: 'skipped_busy',
  lastError: null,
  consecutiveFailures: 0,
  createdAt: '2026-12-22T00:00:00.000Z',
  updatedAt: '2026-12-22T00:00:00.000Z',
};

describe('Routines UI Seam', () => {
  it('renders distinct Routine trigger headers for schedule and webhook messages in Thread and Group timelines', async () => {
    const threadMessages: ChatMessageDto[] = [
      {
        id: 'm-human',
        role: 'user',
        content: 'Hello Prime',
        createdAt: '2026-12-22T08:00:00.000Z',
      },
      {
        id: 'm-sched',
        role: 'user',
        content: 'Summarize yesterday PRs',
        routineMeta: {
          routineId: 'rt-1',
          routineName: 'Morning PR Digest',
          triggerKind: 'schedule',
          triggeredAt: '2026-12-22T09:00:00.000Z',
        },
        createdAt: '2026-12-22T09:00:00.000Z',
      },
    ];

    const threadWrapper = mount(ChatStage, {
      props: {
        bot: PRIME_BOT,
        messages: threadMessages,
        wsStatus: 'connected',
      },
    });
    await flushPromises();

    const userBubbles = threadWrapper.findAll('[data-testid="user-message"]');
    expect(userBubbles).toHaveLength(2);
    expect(
      userBubbles[0]!.find('[data-testid="routine-message-badge"]').exists(),
    ).toBe(false);

    const scheduleBadge = userBubbles[1]!.get(
      '[data-testid="routine-message-badge"]',
    );
    expect(scheduleBadge.get('[data-testid="routine-message-name"]').text()).toBe(
      'Morning PR Digest',
    );
    expect(
      scheduleBadge.get('[data-testid="routine-trigger-kind"]').text(),
    ).toContain('定时');

    const groupMessages: ChatMessageDto[] = [
      {
        id: 'm-webhook',
        role: 'user',
        content: 'Deploy failed on staging',
        routineMeta: {
          routineId: 'rt-2',
          routineName: 'CI Alert Hook',
          triggerKind: 'webhook',
          triggeredAt: '2026-12-22T10:00:00.000Z',
        },
        createdAt: '2026-12-22T10:00:00.000Z',
      },
    ];

    const groupWrapper = mount(ChatStage, {
      props: {
        bot: null,
        group: ENG_GROUP,
        groupMembers: [PRIME_BOT, REVIEWER_BOT],
        messages: groupMessages,
        wsStatus: 'connected',
      },
    });
    await flushPromises();

    const webhookBadge = groupWrapper.get(
      '[data-testid="routine-message-badge"]',
    );
    expect(webhookBadge.get('[data-testid="routine-message-name"]').text()).toBe(
      'CI Alert Hook',
    );
    expect(
      webhookBadge.get('[data-testid="routine-trigger-kind"]').text(),
    ).toContain('Webhook');
  });

  it('renders scoped read-only Routines summary in ProfileDrawer for both Bot and Group modes', async () => {
    const allRoutines = [BOT_SCHEDULE_ROUTINE, GROUP_WEBHOOK_ROUTINE];

    const botDrawer = mount(ProfileDrawer, {
      props: {
        open: true,
        bot: PRIME_BOT,
        routines: allRoutines,
        executionTargetStatus: {
          kind: 'cloud_sandbox',
          status: 'ready',
          label: 'Personal Cloud Sandbox',
        },
      },
    });

    expect(botDrawer.get('[data-testid="profile-routines-count"]').text()).toBe(
      '1',
    );
    expect(
      botDrawer.find('[data-testid="profile-routine-item-rt-bot-1"]').text(),
    ).toContain('Morning PR Digest');
    expect(
      botDrawer.find('[data-testid="profile-routine-item-rt-bot-1"]').text(),
    ).toContain('0 9 * * 1-5');
    expect(
      botDrawer.find('[data-testid="profile-routine-item-rt-grp-1"]').exists(),
    ).toBe(false);
    expect(botDrawer.find('form').exists()).toBe(false);

    await botDrawer
      .get('[data-testid="profile-open-routines-btn"]')
      .trigger('click');
    expect(botDrawer.emitted('openRoutines')).toHaveLength(1);

    const groupDrawer = mount(ProfileDrawer, {
      props: {
        open: true,
        bot: null,
        group: ENG_GROUP,
        groupMembers: [PRIME_BOT, REVIEWER_BOT],
        routines: allRoutines,
        executionTargetStatus: {
          kind: 'cloud_sandbox',
          status: 'ready',
          label: 'Personal Cloud Sandbox',
        },
      },
    });

    expect(
      groupDrawer.get('[data-testid="profile-routines-count"]').text(),
    ).toBe('1');
    expect(
      groupDrawer.find('[data-testid="profile-routine-item-rt-grp-1"]').text(),
    ).toContain('CI Alert Hook');
    expect(
      groupDrawer.find('[data-testid="profile-routine-item-rt-grp-1"]').text(),
    ).toContain('繁忙跳过');
    expect(
      groupDrawer
        .find('[data-testid="profile-routine-item-rt-bot-1"]')
        .exists(),
    ).toBe(false);

    await groupDrawer
      .get('[data-testid="profile-open-routines-btn"]')
      .trigger('click');
    expect(groupDrawer.emitted('openRoutines')).toHaveLength(1);
  });

  it('supports toggle, Run Now, webhook rotate one-time copy dialog, confirmed delete, jump to target, and has zero create/edit forms in RoutinesDrawer', async () => {
    const wrapper = mount(RoutinesDrawer, {
      props: {
        open: true,
        routines: [BOT_SCHEDULE_ROUTINE, GROUP_WEBHOOK_ROUTINE],
        bots: [PRIME_BOT, REVIEWER_BOT],
        groups: [ENG_GROUP],
      },
    });

    // Thin plumbing: zero create/edit forms
    expect(wrapper.find('form').exists()).toBe(false);

    // Displays target names, trigger summaries, next run, and status badges
    const botCard = wrapper.get('[data-testid="routine-card-rt-bot-1"]');
    expect(botCard.text()).toContain('Morning PR Digest');
    expect(botCard.text()).toContain('Prime');
    expect(botCard.text()).toContain('0 9 * * 1-5');
    expect(botCard.text()).toContain('成功');
    expect(
      botCard.find('[data-testid="routine-next-run-rt-bot-1"]').text(),
    ).not.toBe('—');
    expect(
      botCard.find('[data-testid="routine-rotate-rt-bot-1"]').exists(),
    ).toBe(false);

    const groupCard = wrapper.get('[data-testid="routine-card-rt-grp-1"]');
    expect(groupCard.text()).toContain('CI Alert Hook');
    expect(groupCard.text()).toContain('Engineering Sync');
    expect(groupCard.text()).toContain('brt_abc1');
    expect(groupCard.text()).toContain('繁忙跳过');

    // Enable/disable switch
    await wrapper.get('[data-testid="routine-toggle-rt-bot-1"]').trigger('click');
    expect(wrapper.emitted('toggleRoutine')).toEqual([['rt-bot-1', false]]);

    // Run Now
    await wrapper
      .get('[data-testid="routine-run-now-rt-bot-1"]')
      .trigger('click');
    expect(wrapper.emitted('runRoutineNow')).toEqual([['rt-bot-1']]);

    // Jump to conversation target
    await wrapper.get('[data-testid="routine-jump-rt-grp-1"]').trigger('click');
    expect(wrapper.emitted('jumpToTarget')).toEqual([['grp-eng']]);

    // Rotate webhook token -> dialog renders one-time secret and dismisses cleanly
    await wrapper
      .get('[data-testid="routine-rotate-rt-grp-1"]')
      .trigger('click');
    expect(wrapper.emitted('rotateRoutineWebhook')).toEqual([['rt-grp-1']]);

    await wrapper.setProps({
      rotatedWebhook: {
        routineId: 'rt-grp-1',
        routineName: 'CI Alert Hook',
        webhookToken: 'brt_once_secret_xyz',
        webhookUrl: 'http://127.0.0.1:3000/api/webhooks/routines/rt-grp-1',
      },
    });
    expect(wrapper.get('[data-testid="rotated-webhook-url"]').text()).toContain(
      'http://127.0.0.1:3000/api/webhooks/routines/rt-grp-1',
    );
    expect(
      wrapper.get('[data-testid="rotated-webhook-token"]').text(),
    ).toContain('brt_once_secret_xyz');

    await wrapper
      .get('[data-testid="dismiss-rotated-webhook-btn"]')
      .trigger('click');
    expect(wrapper.emitted('dismissRotatedWebhook')).toHaveLength(1);

    // Confirmed delete: cancel does not delete; confirm deletes
    await wrapper
      .get('[data-testid="routine-delete-rt-bot-1"]')
      .trigger('click');
    expect(wrapper.emitted('deleteRoutine')).toBeUndefined();
    await wrapper
      .get('[data-testid="routine-delete-cancel-rt-bot-1"]')
      .trigger('click');
    expect(
      wrapper.find('[data-testid="routine-delete-confirm-rt-bot-1"]').exists(),
    ).toBe(false);

    await wrapper
      .get('[data-testid="routine-delete-rt-bot-1"]')
      .trigger('click');
    await wrapper
      .get('[data-testid="routine-delete-confirm-rt-bot-1"]')
      .trigger('click');
    expect(wrapper.emitted('deleteRoutine')).toEqual([['rt-bot-1']]);
  });

  it('wires Sidebar -> RoutinesDrawer -> ProfileDrawer -> live Routine run badge end-to-end through BotsWorkspace', async () => {
    let serverRoutines: RoutineDto[] = [
      BOT_SCHEDULE_ROUTINE,
      GROUP_WEBHOOK_ROUTINE,
    ];
    let socketRef: { deliver: (frame: unknown) => void } | null = null;
    let uuidSeq = 0;

    const jsonRes = (body: unknown) =>
      new Response(JSON.stringify(body), {
        status: 200,
        headers: { 'content-type': 'application/json' },
      });

    const bridge: PlatformBridge = {
      fetch: async (input) => {
        const url = typeof input === 'string' ? input : input.toString();
        if (url.endsWith('/healthz')) {
          return jsonRes({
            status: 'ok',
            service: 'bots-server',
            time: '2026-12-22T00:00:00.000Z',
            devLoginEnabled: true,
          });
        }
        if (url.endsWith('/api/auth/me')) {
          return jsonRes({
            user: {
              id: 'user-1',
              email: 'alice@example.com',
              displayName: 'Alice',
              createdAt: '2026-12-22T00:00:00.000Z',
            },
          });
        }
        if (url.endsWith('/api/auth/ws-ticket')) {
          return jsonRes({
            ticket: 't-1',
            expiresAt: '2026-12-22T12:00:00.000Z',
          });
        }
        return jsonRes({ ok: true });
      },
      createWebSocket: () => {
        const sock: Omit<WebSocketLike, 'readyState'> & {
          readyState: number;
          deliver: (frame: unknown) => void;
        } = {
          readyState: WS_READY_STATE.CONNECTING,
          onopen: null,
          onmessage: null,
          onclose: null,
          onerror: null,
          deliver(frame: unknown) {
            this.onmessage?.({ data: JSON.stringify(frame) });
          },
          send(data: string) {
            const req = JSON.parse(data) as WsReqFrame;
            const ok = (payload: unknown) =>
              sock.deliver({ type: 'res', id: req.id, ok: true, data: payload });
            switch (req.method) {
              case 'bots.list':
                return ok({ bots: [PRIME_BOT, REVIEWER_BOT] });
              case 'groups.list':
                return ok({ groups: [ENG_GROUP] });
              case 'machines.list':
                return ok({ machines: [] });
              case 'connectors.list':
                return ok({ connectors: [] });
              case 'memories.list':
                return ok({ memories: [] });
              case 'routines.list':
                return ok({ routines: serverRoutines });
              case 'chat.messages.list': {
                const { sessionId } = req.params as { sessionId: string };
                return ok({ sessionId, messages: [] });
              }
              case 'chat.subscribe': {
                const { sessionId } = req.params as { sessionId: string };
                return ok({
                  mode: 'snapshot',
                  sessionId,
                  runId: null,
                  status: null,
                });
              }
              case 'routines.toggle': {
                const { routineId, enabled } = req.params as {
                  routineId: string;
                  enabled: boolean;
                };
                serverRoutines = serverRoutines.map((r) =>
                  r.id === routineId ? { ...r, enabled } : r,
                );
                return ok({
                  routine: serverRoutines.find((r) => r.id === routineId),
                });
              }
              case 'routines.runNow': {
                const { routineId } = req.params as { routineId: string };
                return ok({ accepted: true, routineId });
              }
              case 'routines.rotateWebhookToken': {
                const { routineId } = req.params as { routineId: string };
                serverRoutines = serverRoutines.map((r) =>
                  r.id === routineId && r.trigger.kind === 'webhook'
                    ? {
                        ...r,
                        trigger: { ...r.trigger, tokenPrefix: 'brt_rot9' },
                      }
                    : r,
                );
                return ok({
                  routine: serverRoutines.find((r) => r.id === routineId),
                  webhookToken: 'brt_rot9_plain_once',
                  webhookUrl: `http://127.0.0.1:3000/api/webhooks/routines/${routineId}`,
                });
              }
              case 'routines.delete': {
                const { routineId } = req.params as { routineId: string };
                serverRoutines = serverRoutines.filter(
                  (r) => r.id !== routineId,
                );
                return ok({ deleted: true, routineId });
              }
              default:
                sock.deliver({
                  type: 'res',
                  id: req.id,
                  ok: false,
                  error: { code: 'BAD_REQUEST', message: req.method },
                });
            }
          },
          close(code = 1000, reason = '') {
            this.readyState = WS_READY_STATE.CLOSED;
            this.onclose?.({ code, reason } as WebSocketCloseEventLike);
          },
        };
        socketRef = sock;
        queueMicrotask(() => {
          sock.readyState = WS_READY_STATE.OPEN;
          sock.onopen?.({} as WebSocketMessageEventLike);
        });
        return sock;
      },
      storage: {
        getItem: () => null,
        setItem: () => undefined,
        removeItem: () => undefined,
      },
      randomUUID: () => `u-${++uuidSeq}`,
    };

    const client = createBotsClient({
      baseUrl: 'http://127.0.0.1:3000',
      wsUrl: 'ws://127.0.0.1:3000/ws',
      bridge,
      heartbeatIntervalMs: 0,
    });

    const wrapper = mount(BotsWorkspace, { props: { client } });
    await client.initialize();
    await flushPromises();

    // Sidebar footer shows Routines entry with enabled count = 1
    expect(
      wrapper.get('[data-testid="sidebar-routine-count"]').text(),
    ).toBe('1');

    // Open Routines drawer from Sidebar, then toggle closed from Sidebar
    await wrapper
      .get('[data-testid="open-routines-drawer-btn"]')
      .trigger('click');
    await flushPromises();
    expect(wrapper.find('[data-testid="routines-drawer"]').exists()).toBe(true);
    await wrapper
      .get('[data-testid="open-routines-drawer-btn"]')
      .trigger('click');
    await flushPromises();
    expect(wrapper.find('[data-testid="routines-drawer"]').exists()).toBe(false);

    // Open again via Sidebar for the rotation/jump checks
    await wrapper
      .get('[data-testid="open-routines-drawer-btn"]')
      .trigger('click');
    await flushPromises();
    expect(wrapper.find('[data-testid="routines-drawer"]').exists()).toBe(true);

    // Rotate webhook token opens one-time copy dialog and dismiss clears client state
    await wrapper
      .get('[data-testid="routine-rotate-rt-grp-1"]')
      .trigger('click');
    await flushPromises();
    expect(
      wrapper.get('[data-testid="rotated-webhook-token"]').text(),
    ).toContain('brt_rot9_plain_once');
    await wrapper
      .get('[data-testid="dismiss-rotated-webhook-btn"]')
      .trigger('click');
    await flushPromises();
    expect(
      wrapper.find('[data-testid="routine-rotate-dialog"]').exists(),
    ).toBe(false);

    // Jump to Group target switches selected session and closes Routines drawer
    await wrapper.get('[data-testid="routine-jump-rt-grp-1"]').trigger('click');
    await flushPromises();
    expect(client.getState().selectedSessionId).toBe('grp-eng');
    expect(wrapper.find('[data-testid="routines-drawer"]').exists()).toBe(
      false,
    );

    // Live chat.run.started with routineMeta displays Routine badge immediately
    socketRef!.deliver({
      type: 'event',
      event: 'chat.run.started',
      seq: 1,
      payload: {
        sessionId: 'grp-eng',
        runId: 'run-live-1',
        botId: 'bot-reviewer',
        userMessage: {
          id: 'msg-live-rt',
          role: 'user',
          content: 'Webhook payload received',
          routineMeta: {
            routineId: 'rt-grp-1',
            routineName: 'CI Alert Hook',
            triggerKind: 'webhook',
          },
          createdAt: '2026-12-22T11:00:00.000Z',
        },
      },
    });
    await flushPromises();
    expect(
      wrapper.get('[data-testid="routine-message-badge"]').text(),
    ).toContain('CI Alert Hook');

    wrapper.unmount();
    client.dispose();
  });
});
