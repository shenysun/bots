import { flushPromises, mount } from '@vue/test-utils';
import { afterEach, describe, expect, it } from 'vitest';
import { nextTick } from 'vue';
import type {
  ActivityItem,
  AttentionItem,
  BotDto,
  ChatMessageDto,
  PushCapability,
  RoutineDigestDto,
  RoutineDto,
  RunBudgetStopInfo,
  ToolCallProjection,
  UserDto,
} from '@bots/protocol';
import ActivityDrawer from '../src/components/ActivityDrawer.vue';
import AppShell from '../src/components/AppShell.vue';
import ExecutionApprovalCard from '../src/components/ExecutionApprovalCard.vue';
import ProfileDrawer from '../src/components/ProfileDrawer.vue';
import RoutinesDrawer from '../src/components/RoutinesDrawer.vue';
import RunTraceCard from '../src/components/RunTraceCard.vue';
import { createTestClientState } from './support/test-client-state.js';

const NOW_ISO = '2026-12-26T12:00:00.000Z';
const EXPIRES_ISO = '2026-12-26T12:05:00.000Z';

const USER: UserDto = {
  id: 'user-1',
  email: 'dev@bots.local',
  displayName: 'Dev User',
  createdAt: NOW_ISO,
};

const PRIME_BOT: BotDto = {
  id: 'bot-prime',
  userId: USER.id,
  name: 'Prime',
  description: 'Default personal Bot',
  avatar: 'sparkles',
  systemPrompt: 'Helpful assistant.',
  memoryNotes: '',
  executionEnabled: true,
  webSearchEnabled: true,
  targetPreference: 'auto',
  secretIds: [],
  skillIds: [],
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

function makeRunBudgetToolCall(approvalId = 'appr-budget-1'): ToolCallProjection {
  return {
    id: `tc-${approvalId}`,
    name: 'run_budget',
    status: 'awaiting_approval',
    summary: 'Run budget: step cap reached (20/20)',
    approval: {
      approvalId,
      category: 'run_budget',
      machineId: 'run:budget',
      machineLabel: 'Run Budget',
      toolName: 'run_budget',
      summary: 'Run budget: step cap reached (20/20)',
      expiresAt: EXPIRES_ISO,
    },
  };
}

function makeRunBudgetAttention(approvalId = 'appr-att-budget'): AttentionItem {
  return {
    kind: 'execution_approval',
    approvalId,
    sessionId: PRIME_BOT.id,
    runId: `run-${approvalId}`,
    machineId: 'run:budget',
    machineLabel: 'Run Budget',
    toolName: 'run_budget',
    category: 'run_budget',
    summary: 'Loop detected: repeated shell call',
    expiresAt: EXPIRES_ISO,
    createdAt: NOW_ISO,
  };
}

function makeRoutine(overrides: Partial<RoutineDto> = {}): RoutineDto {
  return {
    id: 'rt-budget-1',
    userId: USER.id,
    name: 'Nightly Audit',
    prompt: 'Audit logs',
    target: { type: 'bot', id: PRIME_BOT.id },
    modelTier: null,
    maxSteps: null,
    maxSpendUsd: null,
    trigger: {
      kind: 'schedule',
      scheduleKind: 'cron',
      cron: '0 9 * * *',
      timezone: 'UTC',
    },
    enabled: true,
    nextRunAt: NOW_ISO,
    lastRunAt: null,
    lastRunStatus: null,
    lastError: null,
    consecutiveFailures: 0,
    createdAt: NOW_ISO,
    updatedAt: NOW_ISO,
    ...overrides,
  };
}

describe('Run Budget UI Seams', () => {
  afterEach(() => {
    document.body.innerHTML = '';
  });

  describe('run_budget approvals', () => {
    it('renders 运行预算 badge with 继续执行 and 停止运行 buttons and hides allow_for_session in ExecutionApprovalCard', async () => {
      const wrapper = mount(ExecutionApprovalCard, {
        props: {
          toolCalls: [makeRunBudgetToolCall('appr-budget-1')],
        },
      });

      const card = wrapper.get('[data-testid="execution-approval-card"]');
      expect(card.text()).toContain('运行预算');
      expect(card.text()).toContain('Run budget: step cap reached (20/20)');
      expect(card.find('[data-testid="approval-allow-session"]').exists()).toBe(false);
      expect(card.find('[data-testid="approval-open-live-view"]').exists()).toBe(false);
      expect(card.get('[data-testid="approval-allow-once"]').text()).toBe('继续执行');
      expect(card.get('[data-testid="approval-deny"]').text()).toBe('停止运行');

      await card.get('[data-testid="approval-allow-once"]').trigger('click');
      await card.get('[data-testid="approval-deny"]').trigger('click');

      expect(wrapper.emitted('resolveApproval')).toEqual([
        [{ approvalId: 'appr-budget-1', decision: 'allow_once' }],
        [{ approvalId: 'appr-budget-1', decision: 'deny' }],
      ]);

      wrapper.unmount();
    });

    it('renders 运行预算 badge with 继续执行 and 停止运行 buttons and hides allow_for_session in ActivityDrawer', async () => {
      const wrapper = mount(ActivityDrawer, {
        props: {
          open: true,
          attentionItems: [makeRunBudgetAttention('appr-att-budget')],
          activityItems: [],
          pushCapability: UNCONFIGURED_PUSH,
          pushSupported: false,
          bots: [PRIME_BOT],
          groups: [],
          nowMs: Date.parse(NOW_ISO),
        },
      });

      const card = wrapper.get('[data-testid="attention-card-appr-att-budget"]');
      expect(card.text()).toContain('运行预算');
      expect(card.text()).toContain('Loop detected: repeated shell call');
      expect(
        card.find('[data-testid="attention-allow-session-appr-att-budget"]').exists(),
      ).toBe(false);
      expect(
        card.get('[data-testid="attention-allow-once-appr-att-budget"]').text(),
      ).toBe('继续执行');
      expect(
        card.get('[data-testid="attention-deny-appr-att-budget"]').text(),
      ).toBe('停止运行');

      await card.get('[data-testid="attention-allow-once-appr-att-budget"]').trigger('click');
      await card.get('[data-testid="attention-deny-appr-att-budget"]').trigger('click');

      expect(wrapper.emitted('resolveApproval')).toEqual([
        [
          {
            sessionId: PRIME_BOT.id,
            runId: 'run-appr-att-budget',
            approvalId: 'appr-att-budget',
            decision: 'allow_once',
          },
        ],
        [
          {
            sessionId: PRIME_BOT.id,
            runId: 'run-appr-att-budget',
            approvalId: 'appr-att-budget',
            decision: 'deny',
          },
        ],
      ]);

      wrapper.unmount();
    });
  });

  describe('RunTraceCard budget-stop banners in ChatStage', () => {
    it('keeps and renders a zero-text, zero-tool-call budget-stopped message in ChatStage without a 0-tool toggle', () => {
      const zeroToolStopMessage: ChatMessageDto = {
        id: 'msg-zero-tool-stop',
        role: 'assistant',
        content: '',
        runTrace: {
          durationMs: 1400,
          budgetStop: {
            reason: 'spend_cap',
            stepsUsed: 0,
            spendCapUsd: 1,
            estimatedCostUsd: 1.02,
            summary: 'Spend cap reached ($1.00)',
          },
        },
        createdAt: NOW_ISO,
      };

      const state = createTestClientState({
        user: USER,
        bots: [PRIME_BOT],
        selectedSessionId: PRIME_BOT.id,
        messagesBySessionId: { [PRIME_BOT.id]: [zeroToolStopMessage] },
      });

      const wrapper = mount(AppShell, {
        props: { state },
        attachTo: document.body,
      });

      const assistantMsg = wrapper.get('[data-testid="assistant-message"]');
      const card = assistantMsg.get('[data-testid="run-trace-card"]');
      const banner = card.get('[data-testid="run-trace-budget-stop"]');

      expect(card.find('[data-testid="run-trace-toggle"]').exists()).toBe(false);
      expect(card.text()).not.toContain('0 次工具调用');
      expect(banner.text()).toContain('达到费用上限');
      expect(banner.text()).toContain('0 步');
      expect(banner.text()).toContain('$1.02');
      expect(banner.text()).toContain('$1.00');
      expect(banner.text()).toContain('Spend cap reached ($1.00)');

      wrapper.unmount();
    });

    it('renders budget-stop banner alongside expandable tool steps on tool-bearing messages', async () => {
      const toolBearingStopMessage: ChatMessageDto = {
        id: 'msg-tool-stop',
        role: 'assistant',
        content: 'Partial progress before stopping.',
        toolCalls: [
          {
            id: 'tc-budget-1',
            name: 'mcp__computer__shell',
            status: 'completed',
            summary: 'mcp__computer__shell: npm test',
            durationMs: 800,
            executionTarget: { kind: 'cloud_sandbox', label: 'Cloud Sandbox' },
          },
        ],
        runTrace: {
          executionTarget: { kind: 'cloud_sandbox', label: 'Cloud Sandbox' },
          durationMs: 800,
          budgetStop: {
            reason: 'step_cap',
            stepsUsed: 20,
            stepCap: 20,
            summary: 'Run stopped at step cap (20/20)',
          },
        },
        createdAt: NOW_ISO,
      };

      const state = createTestClientState({
        user: USER,
        bots: [PRIME_BOT],
        selectedSessionId: PRIME_BOT.id,
        messagesBySessionId: { [PRIME_BOT.id]: [toolBearingStopMessage] },
      });

      const wrapper = mount(AppShell, {
        props: { state },
        attachTo: document.body,
      });

      const card = wrapper.get('[data-testid="run-trace-card"]');
      const toggle = card.get('[data-testid="run-trace-toggle"]');
      const banner = card.get('[data-testid="run-trace-budget-stop"]');

      expect(toggle.attributes('aria-expanded')).toBe('false');
      expect(toggle.text()).toContain('1 次工具调用');
      expect(banner.text()).toContain('达到步数上限');
      expect(banner.text()).toContain('20 / 20 步');
      expect(banner.text()).toContain('Run stopped at step cap (20/20)');

      await toggle.trigger('click');
      await nextTick();
      expect(card.findAll('[data-testid="run-trace-step"]')).toHaveLength(1);

      wrapper.unmount();
    });

    it.each<[RunBudgetStopInfo, string[]]>([
      [
        {
          reason: 'loop_identical_call',
          stepsUsed: 4,
          stepCap: 50,
          summary: 'Repeated shell call 3 times',
        },
        ['重复调用循环', '4 / 50 步', 'Repeated shell call 3 times'],
      ],
      [
        {
          reason: 'loop_consecutive_errors',
          stepsUsed: 6,
          stepCap: 50,
          summary: '5 consecutive tool errors',
        },
        ['连续报错循环', '6 / 50 步', '5 consecutive tool errors'],
      ],
      [
        {
          reason: 'turn_cap',
          stepsUsed: 12,
          summary: 'Model turn limit reached',
        },
        ['达到轮次上限', '12 步', 'Model turn limit reached'],
      ],
      [
        {
          reason: 'spend_cap',
          stepsUsed: 3,
          spendCapUsd: 1.5,
          summary: 'Resumed session spend cap reached',
        },
        ['达到费用上限', '3 步', '$1.50'],
      ],
    ])(
      'formats budget-stop reason and metrics for %j',
      (budgetStop, expectedSubstrings) => {
        const wrapper = mount(RunTraceCard, {
          props: {
            toolCalls: [],
            runTrace: { budgetStop },
          },
        });

        const banner = wrapper.get('[data-testid="run-trace-budget-stop"]');
        for (const text of expectedSubstrings) {
          expect(banner.text()).toContain(text);
        }
        if (budgetStop.estimatedCostUsd === undefined) {
          expect(banner.text()).not.toContain('估算费用');
        }

        wrapper.unmount();
      },
    );
  });

  describe('Read-only Run Budget pills in ProfileDrawer and RoutinesDrawer', () => {
    it('renders read-only 步数上限 and 费用上限 pills in ProfileDrawer when configured and omits them when null/unset', async () => {
      const configuredBot: BotDto = {
        ...PRIME_BOT,
        maxSteps: 30,
        maxSpendUsd: 2.5,
      };
      const state = createTestClientState({
        user: USER,
        bots: [configuredBot],
        selectedSessionId: configuredBot.id,
      });

      const shell = mount(AppShell, { props: { state }, attachTo: document.body });
      await shell.get('[data-testid="open-profile-drawer-btn"]').trigger('click');
      await flushPromises();

      const caps = shell.get('[data-testid="profile-drawer-capabilities"]');
      expect(caps.get('[data-testid="capability-max-steps"]').text()).toBe(
        '步数上限：30 步',
      );
      expect(caps.get('[data-testid="capability-max-spend"]').text()).toBe(
        '费用上限：$2.50',
      );
      expect(
        shell.get('[data-testid="profile-drawer"]').findAll('input, select, textarea'),
      ).toHaveLength(0);
      shell.unmount();

      const defaultDrawer = mount(ProfileDrawer, {
        props: {
          bot: { ...PRIME_BOT, maxSteps: null, maxSpendUsd: null },
          open: true,
          executionTargetStatus: {
            kind: 'cloud_sandbox',
            label: 'Cloud Sandbox',
            status: 'ready',
          },
        },
      });
      expect(defaultDrawer.find('[data-testid="capability-max-steps"]').exists()).toBe(false);
      expect(defaultDrawer.find('[data-testid="capability-max-spend"]').exists()).toBe(false);
      expect(defaultDrawer.findAll('input, select, textarea')).toHaveLength(0);
      defaultDrawer.unmount();
    });

    it('renders read-only 步数上限 and 费用上限 pills in RoutinesDrawer when configured and omits them when unset', async () => {
      const configuredRoutine = makeRoutine({
        id: 'rt-caps',
        maxSteps: 15,
        maxSpendUsd: 0.75,
      });
      const inheritedRoutine = makeRoutine({
        id: 'rt-inherit',
        maxSteps: null,
        maxSpendUsd: null,
      });

      const state = createTestClientState({
        user: USER,
        bots: [PRIME_BOT],
        selectedSessionId: PRIME_BOT.id,
        routines: [configuredRoutine, inheritedRoutine],
      });

      const shell = mount(AppShell, { props: { state }, attachTo: document.body });
      await shell.get('[data-testid="open-routines-drawer-btn"]').trigger('click');
      await flushPromises();

      const drawer = shell.get('[data-testid="routines-drawer"]');
      expect(drawer.get('[data-testid="routine-max-steps-rt-caps"]').text()).toBe(
        '步数上限：15 步',
      );
      expect(drawer.get('[data-testid="routine-max-spend-rt-caps"]').text()).toBe(
        '费用上限：$0.75',
      );
      expect(drawer.find('[data-testid="routine-max-steps-rt-inherit"]').exists()).toBe(false);
      expect(drawer.find('[data-testid="routine-max-spend-rt-inherit"]').exists()).toBe(false);
      expect(drawer.findAll('input, select, textarea')).toHaveLength(0);
      shell.unmount();

      // Single cap configured (only maxSteps)
      const partialDrawer = mount(RoutinesDrawer, {
        props: {
          open: true,
          routines: [makeRoutine({ id: 'rt-steps-only', maxSteps: 10, maxSpendUsd: null })],
          bots: [PRIME_BOT],
        },
      });
      expect(partialDrawer.get('[data-testid="routine-max-steps-rt-steps-only"]').text()).toBe(
        '步数上限：10 步',
      );
      expect(partialDrawer.find('[data-testid="routine-max-spend-rt-steps-only"]').exists()).toBe(
        false,
      );
      expect(partialDrawer.findAll('input, select, textarea')).toHaveLength(0);
      partialDrawer.unmount();
    });
  });

  describe('budget_stopped in Activity Feed, Routine Digest, and RoutinesDrawer', () => {
    it('renders 预算熔断 badge with Jump-to-Session and Retry actions in Activity Feed and Routine Digest', async () => {
      const activityItem: ActivityItem = {
        id: 'act-budget-1',
        routineId: 'rt-budget-1',
        routineName: 'Nightly Audit',
        triggerKind: 'schedule',
        status: 'budget_stopped',
        chatRunId: 'run-budget-1',
        targetType: 'bot',
        targetId: PRIME_BOT.id,
        summary: null,
        errorMessage: 'Spend cap reached ($1.00)',
        triggeredAt: NOW_ISO,
        finishedAt: NOW_ISO,
        durationMs: 2500,
      };

      const routineDigest: RoutineDigestDto = {
        windowStart: '2026-12-25T12:00:00.000Z',
        windowEnd: NOW_ISO,
        windowHours: 24,
        generatedAt: NOW_ISO,
        counts: {
          total: 1,
          succeeded: 0,
          failed: 0,
          skippedBusy: 0,
          rateLimited: 0,
          missed: 0,
          aborted: 0,
          targetMissing: 0,
          budgetStopped: 1,
          running: 0,
          openAttention: 0,
        },
        highlights: [],
        failures: [
          {
            runId: 'run-budget-1',
            routineId: 'rt-budget-1',
            routineName: 'Nightly Audit',
            status: 'budget_stopped',
            targetType: 'bot',
            targetId: PRIME_BOT.id,
            chatRunId: 'chat-run-budget-1',
            errorMessage: 'Spend cap reached ($1.00)',
            triggeredAt: NOW_ISO,
          },
        ],
        truncated: false,
      };

      const state = createTestClientState({
        user: USER,
        bots: [PRIME_BOT],
        selectedSessionId: PRIME_BOT.id,
        activityItems: [activityItem],
        routineDigest,
      });

      const shell = mount(AppShell, {
        props: {
          state,
          digestUi: { windowHours: 24, loading: false, error: null },
        },
        attachTo: document.body,
      });

      await shell.get('[data-testid="topbar-activity-btn"]').trigger('click');
      await nextTick();

      // Activity Feed
      const statusBadge = shell.get('[data-testid="activity-status-act-budget-1"]');
      expect(statusBadge.text()).toBe('预算熔断');
      expect(
        shell.get('[data-testid="activity-message-act-budget-1"]').text(),
      ).toContain('Spend cap reached ($1.00)');

      await shell.get('[data-testid="activity-retry-act-budget-1"]').trigger('click');
      expect(shell.emitted('runRoutineNow')).toEqual([['rt-budget-1']]);

      // Switch to Routine Digest tab
      await shell.get('[data-testid="activity-tab-digest"]').trigger('click');
      await nextTick();

      expect(shell.get('[data-testid="digest-pill-other"]').text()).toContain('1');
      expect(
        shell.get('[data-testid="digest-failure-status-run-budget-1"]').text(),
      ).toBe('预算熔断');
      expect(
        shell.get('[data-testid="digest-failure-error-run-budget-1"]').text(),
      ).toContain('Spend cap reached ($1.00)');

      await shell.get('[data-testid="digest-failure-retry-run-budget-1"]').trigger('click');
      expect(shell.emitted('runRoutineNow')).toEqual([
        ['rt-budget-1'],
        ['rt-budget-1'],
      ]);

      await shell.get('[data-testid="digest-failure-jump-run-budget-1"]').trigger('click');
      await nextTick();
      expect(shell.emitted('selectSession')).toEqual([[PRIME_BOT.id]]);

      // Re-open drawer and verify Activity Feed Jump-to-Session too
      await shell.get('[data-testid="topbar-activity-btn"]').trigger('click');
      await nextTick();
      await shell.get('[data-testid="activity-tab-feed"]').trigger('click');
      await nextTick();
      await shell.get('[data-testid="activity-jump-act-budget-1"]').trigger('click');
      await nextTick();
      expect(shell.emitted('selectSession')).toEqual([[PRIME_BOT.id], [PRIME_BOT.id]]);

      shell.unmount();
    });

    it('renders 预算熔断 status badge in RoutinesDrawer when lastRunStatus is budget_stopped', () => {
      const wrapper = mount(RoutinesDrawer, {
        props: {
          open: true,
          routines: [
            makeRoutine({
              id: 'rt-stopped',
              lastRunStatus: 'budget_stopped',
            }),
          ],
          bots: [PRIME_BOT],
        },
      });

      expect(wrapper.get('[data-testid="routine-status-rt-stopped"]').text()).toBe(
        '预算熔断',
      );
      wrapper.unmount();
    });
  });
});
