import { mount } from '@vue/test-utils';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { nextTick } from 'vue';
import type { ActiveSessionRun, ClientState } from '@bots/client-core';
import type {
  BotDto,
  ChatMessageDto,
  ToolCallProjection,
  UserDto,
} from '@bots/protocol';
import AppShell from '../src/components/AppShell.vue';
import {
  formatExecutionTargetLabel,
  formatToolDisplayName,
  formatToolErrorSummary,
} from '../src/utils/runTraceFormat.js';
import { createTestClientState } from './support/test-client-state.js';

const NOW_ISO = '2026-12-25T10:00:00.000Z';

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
  skillIds: [],
  secretIds: [],
  isDefault: true,
  createdAt: NOW_ISO,
  updatedAt: NOW_ISO,
};

function buildState(
  messages: ChatMessageDto[],
  activeRun?: ActiveSessionRun,
): ClientState {
  return createTestClientState({
    user: USER,
    bots: [PRIME_BOT],
    selectedSessionId: PRIME_BOT.id,
    messagesBySessionId: { [PRIME_BOT.id]: messages },
    activeRunBySessionId: activeRun ? { [PRIME_BOT.id]: activeRun } : {},
  });
}

describe('Run Trace formatting helpers', () => {
  it('strips MCP prefixes for readable tool display names without touching built-in names', () => {
    expect(formatToolDisplayName('mcp__computer__shell')).toBe('shell');
    expect(formatToolDisplayName('mcp__self_config__update_bot')).toBe('update_bot');
    expect(formatToolDisplayName('mcp__artifacts__create_artifact')).toBe('create_artifact');
    expect(formatToolDisplayName('mcp__linear__list_issues')).toBe('list_issues');
    expect(formatToolDisplayName('WebSearch')).toBe('WebSearch');
  });

  it('formats canonical Cloud Sandbox and Desktop Host target labels', () => {
    expect(
      formatExecutionTargetLabel({ kind: 'cloud_sandbox', label: 'Cloud Sandbox' }),
    ).toBe('Cloud Sandbox');
    expect(
      formatExecutionTargetLabel({
        kind: 'desktop_host',
        label: 'MacBook Pro',
        machineId: 'm-mac',
      }),
    ).toBe('Desktop Host · MacBook Pro');
    expect(
      formatExecutionTargetLabel({
        kind: 'desktop_host',
        label: 'Desktop Host',
        machineId: 'm-mac',
      }),
    ).toBe('Desktop Host');
  });

  it('extracts JSON envelope and plain-text errors while hiding cancelled or stopped-by-user outputs', () => {
    expect(
      formatToolErrorSummary({
        status: 'error',
        isError: true,
        output: JSON.stringify({
          ok: false,
          code: 'NOT_FOUND',
          message: 'File not found: /tmp/missing.txt',
        }),
      }),
    ).toBe('File not found: /tmp/missing.txt');

    expect(
      formatToolErrorSummary({
        status: 'error',
        isError: true,
        output: { ok: false, code: 'EXECUTION_ERROR', message: 'Command exited 1' },
      }),
    ).toBe('Command exited 1');

    const longPlain = `Error: ${'x'.repeat(200)}`;
    const truncated = formatToolErrorSummary({
      status: 'error',
      isError: true,
      output: longPlain,
    });
    expect(truncated).not.toBeNull();
    expect(truncated!.length).toBeLessThanOrEqual(140);
    expect(truncated!.endsWith('…')).toBe(true);

    expect(
      formatToolErrorSummary({
        status: 'cancelled',
        isError: true,
        output: '[Stopped by user]',
      }),
    ).toBeNull();

    expect(
      formatToolErrorSummary({
        status: 'error',
        isError: true,
        output: JSON.stringify({
          ok: false,
          code: 'NETWORK_BLOCKED',
          message:
            'Network egress to "169.254.169.254" is blocked by cloud_sandbox policy (matched 169.254.0.0/16).',
        }),
      }),
    ).toBe(
      'Network egress to "169.254.169.254" is blocked by cloud_sandbox policy (matched 169.254.0.0/16).',
    );

    expect(
      formatToolErrorSummary({
        status: 'error',
        isError: true,
        output: { ok: false, code: 'NETWORK_BLOCKED' },
      }),
    ).toBe('NETWORK_BLOCKED');

    expect(
      formatToolErrorSummary({
        status: 'error',
        isError: true,
        output: '[Stopped by user]',
      }),
    ).toBeNull();
  });
});

describe('RunTraceCard & ChatStage UI Seam', () => {
  afterEach(() => {
    vi.useRealTimers();
    document.body.innerHTML = '';
  });

  it('renders persisted RunTraceCard collapsed by default above assistant reply and expands ordered steps without raw JSON previews', async () => {
    const toolCalls: ToolCallProjection[] = [
      {
        id: 'tc-1',
        name: 'mcp__computer__shell',
        status: 'completed',
        summary: 'mcp__computer__shell: echo hello',
        input: { command: 'echo hello', secret_token: 'DO_NOT_RENDER_INPUT' },
        output: { ok: true, data: { stdout: 'DO_NOT_RENDER_RAW_OUTPUT' } },
        startedAt: '2026-12-25T10:00:00.000Z',
        completedAt: '2026-12-25T10:00:00.420Z',
        durationMs: 420,
        executionTarget: { kind: 'cloud_sandbox', label: 'Cloud Sandbox' },
      },
      {
        id: 'tc-2',
        name: 'mcp__computer__read_file',
        status: 'error',
        summary: 'mcp__computer__read_file: /missing.txt',
        input: { path: '/missing.txt' },
        output: JSON.stringify({
          ok: false,
          code: 'NOT_FOUND',
          message: 'File not found: /missing.txt',
        }),
        isError: true,
        startedAt: '2026-12-25T10:00:00.500Z',
        completedAt: '2026-12-25T10:00:01.700Z',
        durationMs: 1200,
        executionTarget: { kind: 'cloud_sandbox', label: 'Cloud Sandbox' },
      },
    ];

    const messages: ChatMessageDto[] = [
      {
        id: 'msg-a-1',
        role: 'assistant',
        content: 'Checked the workspace and found one missing file.',
        toolCalls,
        runTrace: {
          executionTarget: { kind: 'cloud_sandbox', label: 'Cloud Sandbox' },
          startedAt: '2026-12-25T10:00:00.000Z',
          completedAt: '2026-12-25T10:00:01.700Z',
          durationMs: 1700,
        },
        createdAt: '2026-12-25T10:00:02.000Z',
      },
    ];

    const wrapper = mount(AppShell, {
      props: { state: buildState(messages) },
      attachTo: document.body,
    });

    const assistantEl = wrapper.get('[data-testid="assistant-message"]');
    const card = assistantEl.get('[data-testid="run-trace-card"]');
    const replyText = assistantEl.get('[data-testid="assistant-message-text"]');

    // RunTraceCard appears BEFORE assistant MarkdownContent in DOM order
    expect(
      Boolean(
        card.element.compareDocumentPosition(replyText.element) &
          Node.DOCUMENT_POSITION_FOLLOWING,
      ),
    ).toBe(true);

    // Collapsed by default
    const toggle = card.get('[data-testid="run-trace-toggle"]');
    expect(toggle.attributes('aria-expanded')).toBe('false');
    expect(card.find('[data-testid="run-trace-list"]').exists()).toBe(false);

    // Header badges
    expect(card.text()).toContain('2 次工具调用');
    expect(card.text()).toContain('1 失败');
    expect(card.get('[data-testid="run-trace-target"]').text()).toBe('Cloud Sandbox');
    expect(card.get('[data-testid="run-trace-duration"]').text()).toBe('1.7s');

    // Expand
    await toggle.trigger('click');
    await nextTick();
    expect(toggle.attributes('aria-expanded')).toBe('true');

    const list = card.get('[data-testid="run-trace-list"]');
    const steps = list.findAll('[data-testid="run-trace-step"]');
    expect(steps).toHaveLength(2);

    // Step 1
    expect(steps[0]!.text()).toContain('1');
    expect(steps[0]!.text()).toContain('shell');
    expect(steps[0]!.text()).toContain('echo hello');
    expect(steps[0]!.text()).toContain('已完成');
    expect(steps[0]!.text()).toContain('420ms');
    expect(steps[0]!.find('[data-testid="run-trace-step-target"]').exists()).toBe(false);
    expect(steps[0]!.find('[data-testid="run-trace-error"]').exists()).toBe(false);

    // Step 2
    expect(steps[1]!.text()).toContain('2');
    expect(steps[1]!.text()).toContain('read_file');
    expect(steps[1]!.text()).toContain('/missing.txt');
    expect(steps[1]!.text()).toContain('失败');
    expect(steps[1]!.text()).toContain('1.2s');
    expect(steps[1]!.get('[data-testid="run-trace-error"]').text()).toBe(
      'File not found: /missing.txt',
    );

    // Never renders raw input or full output JSON previews
    expect(card.text()).not.toContain('DO_NOT_RENDER_INPUT');
    expect(card.text()).not.toContain('DO_NOT_RENDER_RAW_OUTPUT');

    // Collapse again
    await toggle.trigger('click');
    await nextTick();
    expect(toggle.attributes('aria-expanded')).toBe('false');
    expect(card.find('[data-testid="run-trace-list"]').exists()).toBe(false);

    wrapper.unmount();
  });

  it('renders Desktop Host target label on single-target Desktop Host turns', () => {
    const messages: ChatMessageDto[] = [
      {
        id: 'msg-desktop-1',
        role: 'assistant',
        content: 'Updated local file.',
        toolCalls: [
          {
            id: 'tc-d-1',
            name: 'mcp__computer__write_file',
            status: 'completed',
            summary: 'mcp__computer__write_file: README.md',
            durationMs: 250,
            executionTarget: {
              kind: 'desktop_host',
              label: 'MacBook Pro',
              machineId: 'm-mac-1',
            },
          },
        ],
        runTrace: {
          executionTarget: {
            kind: 'desktop_host',
            label: 'MacBook Pro',
            machineId: 'm-mac-1',
          },
          durationMs: 250,
        },
        createdAt: NOW_ISO,
      },
    ];

    const wrapper = mount(AppShell, {
      props: { state: buildState(messages) },
      attachTo: document.body,
    });

    const card = wrapper.get('[data-testid="run-trace-card"]');
    expect(card.get('[data-testid="run-trace-target"]').text()).toBe(
      'Desktop Host · MacBook Pro',
    );
    expect(card.get('[data-testid="run-trace-duration"]').text()).toBe('250ms');

    wrapper.unmount();
  });

  it('omits header target and shows per-step target pills only when targets are mixed across steps', async () => {
    const messages: ChatMessageDto[] = [
      {
        id: 'msg-mixed-1',
        role: 'assistant',
        content: 'Ran checks on both environments.',
        toolCalls: [
          {
            id: 'tc-m-1',
            name: 'mcp__computer__shell',
            status: 'completed',
            summary: 'mcp__computer__shell: uname -a',
            durationMs: 180,
            executionTarget: { kind: 'cloud_sandbox', label: 'Cloud Sandbox' },
          },
          {
            id: 'tc-m-2',
            name: 'mcp__self_config__update_bot',
            status: 'completed',
            summary: 'mcp__self_config__update_bot',
            durationMs: 90,
          },
          {
            id: 'tc-m-3',
            name: 'mcp__computer__read_file',
            status: 'completed',
            summary: 'mcp__computer__read_file: ~/notes.md',
            durationMs: 310,
            executionTarget: {
              kind: 'desktop_host',
              label: 'Work Laptop',
              machineId: 'm-work',
            },
          },
        ],
        runTrace: {
          durationMs: 900,
        },
        createdAt: NOW_ISO,
      },
    ];

    const wrapper = mount(AppShell, {
      props: { state: buildState(messages) },
      attachTo: document.body,
    });

    const card = wrapper.get('[data-testid="run-trace-card"]');
    expect(card.find('[data-testid="run-trace-target"]').exists()).toBe(false);

    await card.get('[data-testid="run-trace-toggle"]').trigger('click');
    await nextTick();

    const steps = card.findAll('[data-testid="run-trace-step"]');
    expect(steps).toHaveLength(3);
    expect(steps[0]!.get('[data-testid="run-trace-step-target"]').text()).toBe(
      'Cloud Sandbox',
    );
    expect(
      steps[1]!.find('[data-testid="run-trace-step-target"]').exists(),
    ).toBe(false);
    expect(steps[1]!.text()).toContain('update_bot');
    expect(steps[2]!.get('[data-testid="run-trace-step-target"]').text()).toBe(
      'Desktop Host · Work Laptop',
    );

    wrapper.unmount();
  });

  it('shows per-step target pills when a turn mixes an execution-target tool with a non-target tool', async () => {
    const messages: ChatMessageDto[] = [
      {
        id: 'msg-mixed-nontarget-1',
        role: 'assistant',
        content: 'Ran a shell check and updated Bot settings.',
        toolCalls: [
          {
            id: 'tc-mn-1',
            name: 'mcp__computer__shell',
            status: 'completed',
            summary: 'mcp__computer__shell: uname -a',
            durationMs: 210,
            executionTarget: { kind: 'cloud_sandbox', label: 'Cloud Sandbox' },
          },
          {
            id: 'tc-mn-2',
            name: 'mcp__self_config__update_bot',
            status: 'completed',
            summary: 'mcp__self_config__update_bot',
            durationMs: 80,
          },
        ],
        runTrace: {
          executionTarget: { kind: 'cloud_sandbox', label: 'Cloud Sandbox' },
          durationMs: 290,
        },
        createdAt: NOW_ISO,
      },
    ];

    const wrapper = mount(AppShell, {
      props: { state: buildState(messages) },
      attachTo: document.body,
    });

    const card = wrapper.get('[data-testid="run-trace-card"]');
    expect(card.get('[data-testid="run-trace-target"]').text()).toBe(
      'Cloud Sandbox',
    );

    await card.get('[data-testid="run-trace-toggle"]').trigger('click');
    await nextTick();

    const steps = card.findAll('[data-testid="run-trace-step"]');
    expect(steps).toHaveLength(2);
    expect(steps[0]!.get('[data-testid="run-trace-step-target"]').text()).toBe(
      'Cloud Sandbox',
    );
    expect(
      steps[1]!.find('[data-testid="run-trace-step-target"]').exists(),
    ).toBe(false);
    expect(steps[1]!.text()).toContain('update_bot');

    wrapper.unmount();
  });

  it('renders tool-only cancelled assistant turns visibly with stopped badge and no misleading error dump', async () => {
    const messages: ChatMessageDto[] = [
      {
        id: 'msg-cancel-1',
        role: 'assistant',
        content: '',
        toolCalls: [
          {
            id: 'tc-c-1',
            name: 'mcp__computer__shell',
            status: 'cancelled',
            summary: 'mcp__computer__shell: sleep 60',
            output: '[Stopped by user]',
            isError: true,
            durationMs: 3200,
            executionTarget: { kind: 'cloud_sandbox', label: 'Cloud Sandbox' },
          },
        ],
        runTrace: {
          executionTarget: { kind: 'cloud_sandbox', label: 'Cloud Sandbox' },
          durationMs: 3200,
        },
        createdAt: NOW_ISO,
      },
    ];

    const wrapper = mount(AppShell, {
      props: { state: buildState(messages) },
      attachTo: document.body,
    });

    const assistantMsg = wrapper.get('[data-testid="assistant-message"]');
    const card = assistantMsg.get('[data-testid="run-trace-card"]');
    expect(card.text()).toContain('1 次工具调用');
    expect(card.text()).toContain('1 已停止');
    expect(card.get('[data-testid="run-trace-duration"]').text()).toBe('3.2s');

    await card.get('[data-testid="run-trace-toggle"]').trigger('click');
    await nextTick();

    const step = card.get('[data-testid="run-trace-step"]');
    expect(step.attributes('data-status')).toBe('cancelled');
    expect(step.text()).toContain('已停止');
    expect(step.find('[data-testid="run-trace-error"]').exists()).toBe(false);
    expect(step.text()).not.toContain('[Stopped by user]');

    wrapper.unmount();
  });

  it('renders streaming RunTraceCard collapsed by default below ExecutionApprovalCard and above streaming text with a cleaned-up 1s timer', async () => {
    vi.useFakeTimers();
    const baseMs = Date.parse('2026-12-25T10:00:10.000Z');
    vi.setSystemTime(baseMs);

    const activeRun: ActiveSessionRun = {
      runId: 'run-live-1',
      botId: PRIME_BOT.id,
      prompt: {
        id: 'msg-u-live-1',
        role: 'user',
        content: 'Run tests',
        createdAt: NOW_ISO,
      },
      status: 'streaming',
      content: 'Working on your request...',
      thinking: '',
      lastSeq: 1,
      toolCalls: [
        {
          id: 'tc-live-1',
          name: 'mcp__computer__shell',
          status: 'awaiting_approval',
          summary: 'mcp__computer__shell: npm test',
          startedAt: '2026-12-25T10:00:08.000Z',
          executionTarget: {
            kind: 'desktop_host',
            label: 'Mac Studio',
            machineId: 'm-studio',
          },
          approval: {
            approvalId: 'appr-live-1',
            category: 'shell',
            machineId: 'm-studio',
            machineLabel: 'Mac Studio',
            toolName: 'shell',
            summary: 'npm test',
            expiresAt: '2026-12-25T10:05:00.000Z',
          },
        },
      ],
      subagents: [],
    };

    const wrapper = mount(AppShell, {
      props: { state: buildState([], activeRun) },
      attachTo: document.body,
    });

    const streamingTurn = wrapper.get('[data-testid="streaming-turn"]');
    const approvalCard = streamingTurn.get('[data-testid="execution-approval-card"]');
    const traceCard = streamingTurn.get('[data-testid="run-trace-card"]');
    const streamingText = streamingTurn.get('[data-testid="streaming-text"]');

    // DOM order: ExecutionApprovalCard -> RunTraceCard -> streaming MarkdownContent
    expect(
      Boolean(
        approvalCard.element.compareDocumentPosition(traceCard.element) &
          Node.DOCUMENT_POSITION_FOLLOWING,
      ),
    ).toBe(true);
    expect(
      Boolean(
        traceCard.element.compareDocumentPosition(streamingText.element) &
          Node.DOCUMENT_POSITION_FOLLOWING,
      ),
    ).toBe(true);

    // Collapsed by default even during streaming
    expect(
      traceCard.get('[data-testid="run-trace-toggle"]').attributes('aria-expanded'),
    ).toBe('false');
    expect(traceCard.find('[data-testid="run-trace-list"]').exists()).toBe(false);
    expect(traceCard.text()).toContain('shell: npm test');
    expect(traceCard.get('[data-testid="run-trace-target"]').text()).toBe(
      'Desktop Host · Mac Studio',
    );
    expect(traceCard.get('[data-testid="run-trace-duration"]').text()).toBe('2s');

    // Advances live elapsed timer every 1s
    vi.advanceTimersByTime(3000);
    await nextTick();
    expect(traceCard.get('[data-testid="run-trace-duration"]').text()).toBe('5s');

    // Unmount cleans up interval timer
    wrapper.unmount();
    expect(vi.getTimerCount()).toBe(0);
  });

  it('omits RunTraceCard on text-only replies and renders legacy messages missing runTrace, executionTarget, and durationMs gracefully', async () => {
    const messages: ChatMessageDto[] = [
      {
        id: 'msg-text-only-1',
        role: 'assistant',
        content: 'Plain text reply without tools.',
        createdAt: NOW_ISO,
      },
      {
        id: 'msg-legacy-1',
        role: 'assistant',
        content: 'Legacy response with tool call.',
        toolCalls: [
          {
            id: 'tc-leg-1',
            name: 'WebSearch',
            status: 'completed',
            summary: 'WebSearch: vitest fake timers',
          },
        ],
        createdAt: NOW_ISO,
      },
    ];

    const wrapper = mount(AppShell, {
      props: { state: buildState(messages) },
      attachTo: document.body,
    });

    const assistantMsgs = wrapper.findAll('[data-testid="assistant-message"]');
    expect(assistantMsgs).toHaveLength(2);
    expect(assistantMsgs[0]!.find('[data-testid="run-trace-card"]').exists()).toBe(false);

    const card = assistantMsgs[1]!.get('[data-testid="run-trace-card"]');
    expect(card.text()).toContain('1 次工具调用');
    expect(card.find('[data-testid="run-trace-target"]').exists()).toBe(false);
    expect(card.find('[data-testid="run-trace-duration"]').exists()).toBe(false);

    await card.get('[data-testid="run-trace-toggle"]').trigger('click');
    await nextTick();

    const step = card.get('[data-testid="run-trace-step"]');
    expect(step.text()).toContain('WebSearch');
    expect(step.text()).toContain('vitest fake timers');
    expect(step.text()).toContain('已完成');
    expect(step.find('[data-testid="run-trace-step-target"]').exists()).toBe(false);

    wrapper.unmount();
  });
});
