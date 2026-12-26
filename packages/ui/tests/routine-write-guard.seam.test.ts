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
  AttentionItem,
  BotDto,
  PushCapability,
  ToolCallProjection,
  UserDto,
  WsReqFrame,
} from '@bots/protocol';
import ActivityDrawer from '../src/components/ActivityDrawer.vue';
import AppShell from '../src/components/AppShell.vue';
import BotsWorkspace from '../src/components/BotsWorkspace.vue';
import ExecutionApprovalCard from '../src/components/ExecutionApprovalCard.vue';
import RoutinesDrawer from '../src/components/RoutinesDrawer.vue';
import { createTestClientState } from './support/test-client-state.js';

const NOW_ISO = '2026-12-25T12:00:00.000Z';
const EXPIRES_ISO = '2026-12-25T12:05:00.000Z';

const USER: UserDto = {
  id: 'user-1',
  email: 'dev@bots.local',
  displayName: 'Dev User',
  createdAt: NOW_ISO,
};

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
  createdAt: NOW_ISO,
  updatedAt: NOW_ISO,
};

const UNCONFIGURED_PUSH: PushCapability = {
  configured: false,
  vapidPublicKey: null,
  subscribed: false,
  subscriptionCount: 0,
};

function makeAttentionItem(
  category: AttentionItem['category'],
  approvalId: string,
): AttentionItem {
  return {
    kind: 'execution_approval',
    approvalId,
    sessionId: PRIME_BOT.id,
    runId: `run-${approvalId}`,
    machineId: category === 'routine_write' ? 'routine:rt-1' : 'mac-1',
    machineLabel:
      category === 'routine_write' ? 'Routine: Morning Sync' : 'MacBook Pro',
    toolName:
      category === 'routine_write'
        ? 'memory_save'
        : category === 'human_handoff'
          ? 'browser_request_handoff'
          : 'bash',
    category,
    summary: `summary-${category}`,
    expiresAt: EXPIRES_ISO,
    createdAt: NOW_ISO,
  };
}

function makeApprovalToolCall(
  category: NonNullable<ToolCallProjection['approval']>['category'],
  approvalId = `appr-${category}`,
): ToolCallProjection {
  const toolName =
    category === 'routine_write' ? 'memory_save' : 'bash';
  return {
    id: `tc-${approvalId}`,
    name:
      category === 'routine_write'
        ? 'mcp__self_config__memory_save'
        : 'mcp__computer__bash',
    status: 'awaiting_approval',
    summary:
      category === 'routine_write'
        ? 'memory_save (user): Remember dark mode'
        : 'echo hi',
    input:
      category === 'routine_write'
        ? { scope: 'user', content: 'Remember dark mode' }
        : { command: 'echo hi' },
    approval: {
      approvalId,
      category,
      machineId: category === 'routine_write' ? 'routine:rt-1' : 'mac-1',
      machineLabel:
        category === 'routine_write' ? 'Routine: Morning Sync' : 'MacBook Pro',
      toolName,
      summary:
        category === 'routine_write'
          ? 'memory_save (user): Remember dark mode'
          : 'echo hi',
      expiresAt: '2026-12-25T12:05:00.000Z',
    },
  };
}

describe('Routine Write Guard UI Seams', () => {
  describe('ExecutionApprovalCard', () => {
    it('renders routine_write badge with allow_once and deny while hiding allow_for_session', async () => {
      const wrapper = mount(ExecutionApprovalCard, {
        props: {
          toolCalls: [makeApprovalToolCall('routine_write', 'appr-rw-1')],
        },
      });

      const card = wrapper.get('[data-testid="execution-approval-card"]');
      expect(card.text()).toContain('例程写入');
      expect(card.text()).toContain('Routine: Morning Sync');
      expect(card.text()).toContain('memory_save (user): Remember dark mode');
      expect(card.find('[data-testid="approval-allow-session"]').exists()).toBe(
        false,
      );
      expect(card.find('[data-testid="approval-open-live-view"]').exists()).toBe(
        false,
      );
      expect(card.get('[data-testid="approval-allow-once"]').text()).toBe(
        '仅本次允许',
      );
      expect(card.get('[data-testid="approval-deny"]').text()).toBe('拒绝');

      await card.get('[data-testid="approval-allow-once"]').trigger('click');
      await card.get('[data-testid="approval-deny"]').trigger('click');

      expect(wrapper.emitted('resolveApproval')).toEqual([
        [{ approvalId: 'appr-rw-1', decision: 'allow_once' }],
        [{ approvalId: 'appr-rw-1', decision: 'deny' }],
      ]);

      wrapper.unmount();
    });

    it('keeps allow_for_session visible for session-exemptible categories such as shell', () => {
      const wrapper = mount(ExecutionApprovalCard, {
        props: {
          toolCalls: [makeApprovalToolCall('shell', 'appr-shell-1')],
        },
      });

      expect(
        wrapper.find('[data-testid="approval-allow-session"]').exists(),
      ).toBe(true);
      wrapper.unmount();
    });
  });

  describe('ActivityDrawer Attention Inbox', () => {
    it('omits allow_for_session for routine_write and human_handoff while keeping allow_once and deny', async () => {
      const wrapper = mount(ActivityDrawer, {
        props: {
          open: true,
          attentionItems: [
            makeAttentionItem('routine_write', 'appr-att-rw'),
            makeAttentionItem('human_handoff', 'appr-att-hh'),
            makeAttentionItem('shell', 'appr-att-shell'),
          ],
          activityItems: [],
          pushCapability: UNCONFIGURED_PUSH,
          pushSupported: false,
          bots: [PRIME_BOT],
          groups: [],
          nowMs: Date.parse(NOW_ISO),
        },
      });

      const rwCard = wrapper.get('[data-testid="attention-card-appr-att-rw"]');
      expect(rwCard.text()).toContain('例程写入');
      expect(
        rwCard
          .find('[data-testid="attention-allow-session-appr-att-rw"]')
          .exists(),
      ).toBe(false);
      expect(
        rwCard.get('[data-testid="attention-allow-once-appr-att-rw"]').text(),
      ).toBe('仅本次允许');
      expect(
        rwCard.get('[data-testid="attention-deny-appr-att-rw"]').text(),
      ).toBe('拒绝');

      const hhCard = wrapper.get('[data-testid="attention-card-appr-att-hh"]');
      expect(
        hhCard
          .find('[data-testid="attention-allow-session-appr-att-hh"]')
          .exists(),
      ).toBe(false);

      const shellCard = wrapper.get(
        '[data-testid="attention-card-appr-att-shell"]',
      );
      expect(
        shellCard
          .find('[data-testid="attention-allow-session-appr-att-shell"]')
          .exists(),
      ).toBe(true);

      await rwCard
        .get('[data-testid="attention-allow-once-appr-att-rw"]')
        .trigger('click');
      await rwCard
        .get('[data-testid="attention-deny-appr-att-rw"]')
        .trigger('click');

      expect(wrapper.emitted('resolveApproval')).toEqual([
        [
          {
            sessionId: PRIME_BOT.id,
            runId: 'run-appr-att-rw',
            approvalId: 'appr-att-rw',
            decision: 'allow_once',
          },
        ],
        [
          {
            sessionId: PRIME_BOT.id,
            runId: 'run-appr-att-rw',
            approvalId: 'appr-att-rw',
            decision: 'deny',
          },
        ],
      ]);

      wrapper.unmount();
    });
  });

  describe('RoutinesDrawer Write Guard toggle', () => {
    it('renders switch state, emits toggleRoutineWriteGuard, and displays busy and error states', async () => {
      const wrapper = mount(RoutinesDrawer, {
        props: {
          open: true,
          routines: [],
          routineWriteGuardEnabled: true,
        },
      });

      const drawerText = wrapper.get('[data-testid="routines-drawer"]').text();
      expect(drawerText).toContain('后台例程写入保护');
      expect(drawerText).toContain('用户记忆');
      expect(drawerText).toContain('Bot');

      const toggle = wrapper.get('[data-testid="routine-write-guard-toggle"]');
      expect(toggle.attributes('role')).toBe('switch');
      expect(toggle.attributes('aria-checked')).toBe('true');
      expect(toggle.attributes('disabled')).toBeUndefined();

      await toggle.trigger('click');
      expect(wrapper.emitted('toggleRoutineWriteGuard')).toEqual([[false]]);

      await wrapper.setProps({ routineWriteGuardEnabled: false });
      expect(toggle.attributes('aria-checked')).toBe('false');
      await toggle.trigger('click');
      expect(wrapper.emitted('toggleRoutineWriteGuard')).toEqual([
        [false],
        [true],
      ]);

      await wrapper.setProps({
        writeGuardBusy: true,
        writeGuardError: '无法保存写入保护设置',
      });
      expect(toggle.attributes('disabled')).toBeDefined();
      await toggle.trigger('click');
      expect(wrapper.emitted('toggleRoutineWriteGuard')).toHaveLength(2);

      const errorEl = wrapper.get('[data-testid="routine-write-guard-error"]');
      expect(errorEl.attributes('role')).toBe('alert');
      expect(errorEl.text()).toContain('无法保存写入保护设置');

      wrapper.unmount();
    });

    it('threads ClientState.routineWriteGuardEnabled and routineUi through AppShell', async () => {
      const state = createTestClientState({
        user: USER,
        bots: [PRIME_BOT],
        selectedSessionId: PRIME_BOT.id,
        routineWriteGuardEnabled: false,
      });

      const wrapper = mount(AppShell, {
        props: {
          state,
          routineUi: {
            error: null,
            busyIds: {},
            runFeedbackById: {},
            writeGuardBusy: false,
            writeGuardError: '网络超时',
          },
        },
      });

      await wrapper
        .get('[data-testid="open-routines-drawer-btn"]')
        .trigger('click');
      await flushPromises();

      const toggle = wrapper.get('[data-testid="routine-write-guard-toggle"]');
      expect(toggle.attributes('aria-checked')).toBe('false');
      expect(
        wrapper.get('[data-testid="routine-write-guard-error"]').text(),
      ).toContain('网络超时');

      await toggle.trigger('click');
      expect(wrapper.emitted('toggleRoutineWriteGuard')).toEqual([[true]]);

      wrapper.unmount();
    });

    it('wires BotsWorkspace toggle to BotsClient.setRoutineWriteGuard with busy lock, error handling, and live WS sync', async () => {
      let uuidSeq = 0;
      let serverGuardEnabled = true;
      let pendingSetResolve: ((enabled: boolean) => void) | null = null;
      let failNextSet = false;
      const setCalls: boolean[] = [];

      interface MockSocket extends Omit<WebSocketLike, 'readyState'> {
        readyState: number;
        deliver(frame: unknown): void;
      }
      let socketRef: MockSocket | null = null;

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
              time: NOW_ISO,
              devLoginEnabled: true,
            });
          }
          if (url.endsWith('/api/auth/me')) {
            return jsonRes({ user: USER });
          }
          if (url.endsWith('/api/auth/ws-ticket')) {
            return jsonRes({
              ticket: 'ticket-rwg',
              expiresAt: EXPIRES_ISO,
            });
          }
          return jsonRes({ ok: true });
        },
        createWebSocket: () => {
          const sock: MockSocket = {
            readyState: WS_READY_STATE.CONNECTING,
            onopen: null,
            onmessage: null,
            onclose: null,
            onerror: null,
            deliver(frame: unknown) {
              this.onmessage?.({
                data: JSON.stringify(frame),
              } as WebSocketMessageEventLike);
            },
            send(raw: string) {
              const req = JSON.parse(raw) as WsReqFrame;
              const ok = (data: unknown) =>
                queueMicrotask(() =>
                  sock.deliver({ type: 'res', id: req.id, ok: true, data }),
                );
              switch (req.method) {
                case 'bots.list':
                  return ok({ bots: [PRIME_BOT] });
                case 'groups.list':
                  return ok({ groups: [] });
                case 'machines.list':
                  return ok({ machines: [] });
                case 'connectors.list':
                  return ok({ connectors: [] });
                case 'memories.list':
                  return ok({ memories: [] });
                case 'skills.list':
                  return ok({ skills: [] });
                case 'channels.list':
                  return ok({ channels: [] });
                case 'artifacts.list':
                  return ok({ artifacts: [] });
                case 'activity.list':
                  return ok({ items: [] });
                case 'attention.list':
                  return ok({ items: [] });
                case 'push.status':
                  return ok({ capability: UNCONFIGURED_PUSH });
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
                case 'routines.list':
                  return ok({
                    routines: [],
                    routineWriteGuardEnabled: serverGuardEnabled,
                  });
                case 'routines.writeGuard.set': {
                  const { enabled } = req.params as { enabled: boolean };
                  setCalls.push(enabled);
                  if (failNextSet) {
                    failNextSet = false;
                    queueMicrotask(() =>
                      sock.deliver({
                        type: 'res',
                        id: req.id,
                        ok: false,
                        error: {
                          code: 'INTERNAL_ERROR',
                          message: '写入保护保存失败',
                        },
                      }),
                    );
                    return;
                  }
                  pendingSetResolve = (resolvedEnabled: boolean) => {
                    serverGuardEnabled = resolvedEnabled;
                    sock.deliver({
                      type: 'res',
                      id: req.id,
                      ok: true,
                      data: { enabled: resolvedEnabled },
                    });
                  };
                  return;
                }
                default:
                  return ok({});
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

      await wrapper
        .get('[data-testid="open-routines-drawer-btn"]')
        .trigger('click');
      await flushPromises();

      const toggle = wrapper.get('[data-testid="routine-write-guard-toggle"]');
      expect(toggle.attributes('aria-checked')).toBe('true');

      // Click starts RPC; button is disabled while saving and ignores duplicate clicks
      await toggle.trigger('click');
      await flushPromises();
      expect(setCalls).toEqual([false]);
      expect(toggle.attributes('disabled')).toBeDefined();

      await toggle.trigger('click');
      await flushPromises();
      expect(setCalls).toEqual([false]);

      // Complete RPC
      pendingSetResolve!(false);
      pendingSetResolve = null;
      await flushPromises();
      expect(toggle.attributes('disabled')).toBeUndefined();
      expect(toggle.attributes('aria-checked')).toBe('false');
      expect(client.getState().routineWriteGuardEnabled).toBe(false);

      // Failed RPC shows inline error and keeps previous value
      failNextSet = true;
      await toggle.trigger('click');
      await flushPromises();
      expect(setCalls).toEqual([false, true]);
      expect(toggle.attributes('aria-checked')).toBe('false');
      expect(
        wrapper.get('[data-testid="routine-write-guard-error"]').text(),
      ).toContain('写入保护保存失败');

      // Multi-client WS broadcast updates toggle immediately
      socketRef!.deliver({
        type: 'event',
        event: 'routines.writeGuard.updated',
        seq: 1,
        payload: { enabled: true },
      });
      await flushPromises();
      expect(toggle.attributes('aria-checked')).toBe('true');

      wrapper.unmount();
      client.dispose();
    });
  });
});
