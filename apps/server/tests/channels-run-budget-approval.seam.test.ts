import { randomUUID } from 'node:crypto';
import type {
  ChannelPairingCodeDto,
  ExternalChannelDto,
} from '@bots/protocol';
import { afterEach, describe, expect, it } from 'vitest';
import { encodeApprovalCallbackData } from '../src/channels/channel-approvals.js';
import { waitFor } from './support/async.js';
import { startChatRig, type ChatRig } from './support/chat-rig.js';
import { FakeTelegramServer, RawWsSession } from './support/fake-telegram.js';

function inlineButtonsOf(replyMarkup: unknown): Array<{
  text: string;
  callback_data: string;
}> {
  const rows = (
    replyMarkup as {
      inline_keyboard?: Array<Array<{ text: string; callback_data: string }>>;
    }
  )?.inline_keyboard;
  if (!Array.isArray(rows)) return [];
  return rows.flat();
}

describe('Ticket #212: Telegram run_budget approval cards seam', () => {
  const closers: Array<() => Promise<void>> = [];

  afterEach(async () => {
    while (closers.length > 0) {
      await closers.pop()?.();
    }
  });

  async function setupRigWithTwoPairedChats() {
    const telegram = new FakeTelegramServer();
    const rig = await startChatRig({
      channelFetchFn: telegram.fetchFn,
      disableChannelStartup: true,
    });
    const session = await RawWsSession.open(rig);
    closers.push(async () => {
      session.close();
      await rig.close();
    });

    const { channel } = await session.request<{ channel: ExternalChannelDto }>(
      'channels.create',
      {
        provider: 'telegram',
        name: 'Budget Approval Bot',
        botToken: telegram.validToken,
        enabled: true,
      },
    );

    const pairChat = async (
      chat: {
        chatId: string;
        chatType: 'private' | 'group';
        senderId: string;
        title?: string;
      },
      updateId: number,
    ) => {
      const { pairing } = await session.request<{
        pairing: ChannelPairingCodeDto;
      }>('channels.pairing.create', {
        channelId: channel.id,
        targetType: 'bot',
        targetId: rig.botId,
        notifyProactive: false,
      });
      await rig.server.channelBridge.handleTelegramUpdate(
        channel.id,
        telegram.validToken,
        {
          update_id: updateId,
          message: {
            message_id: updateId,
            from: { id: Number(chat.senderId), is_bot: false },
            chat: {
              id: Number(chat.chatId),
              type: chat.chatType,
              ...(chat.title ? { title: chat.title } : {}),
            },
            text: `/pair ${pairing.code}`,
          },
        },
      );
      await waitFor(
        async () =>
          (await rig.server.repository.channels.findBindingByChannelChat(
            channel.id,
            chat.chatId,
          )) !== null,
      );
    };

    await pairChat(
      { chatId: '1001', chatType: 'private', senderId: '9001' },
      1,
    );
    await pairChat(
      { chatId: '-2002', chatType: 'group', senderId: '9001', title: 'Ops' },
      2,
    );

    telegram.sentMessages = [];
    telegram.editedMessages = [];
    telegram.callbackAnswers = [];

    return { rig, telegram, channel };
  }

  function emitRunBudgetApproval(
    rig: ChatRig,
    params: {
      machineLabel: string;
      args: Record<string, unknown>;
    },
  ) {
    const runId = `run-${randomUUID()}`;
    let approvalId = '';
    const approvalPromise = rig.server.approvalCoordinator.requestApproval({
      userId: rig.userId,
      sessionId: rig.sessionId,
      runId,
      machineId: `bot:${rig.botId}`,
      machineLabel: params.machineLabel,
      tool: 'run_budget',
      category: 'run_budget',
      args: params.args,
      onRequested: (notice) => {
        approvalId = notice.approvalId;
        rig.server.registry.broadcastToUser(
          rig.userId,
          'chat.tool.approval.requested',
          {
            sessionId: rig.sessionId,
            runId,
            toolCallId: `tc-${randomUUID()}`,
            approvalId: notice.approvalId,
            category: notice.category,
            machineId: notice.machineId,
            machineLabel: notice.machineLabel,
            toolName: notice.tool,
            summary: notice.summary,
            expiresAt: notice.expiresAt,
          },
        );
      },
      onResolved: (notice) => {
        rig.server.registry.broadcastToUser(
          rig.userId,
          'chat.tool.approval.resolved',
          {
            sessionId: rig.sessionId,
            runId,
            toolCallId: `tc-${notice.approvalId}`,
            approvalId: notice.approvalId,
            outcome: notice.outcome,
          },
        );
      },
    });
    return { approvalPromise, approvalId };
  }

  it('renders Continue and Stop run buttons without Allow for thread and resolves through ApprovalCoordinator', async () => {
    const { rig, telegram, channel } = await setupRigWithTwoPairedChats();

    // 1. Continue (ap:1:<id>) resolves ApprovalCoordinator
    const continueReq = emitRunBudgetApproval(rig, {
      machineLabel: 'Routine: Nightly Sync',
      args: {
        reason: 'step_cap',
        toolName: 'shell',
        stepsUsed: 20,
        stepCap: 20,
        stepGrant: 20,
        summary: 'Run budget: step cap reached (20/20)',
      },
    });
    await waitFor(() => telegram.sentMessages.length === 2);

    const dmCard = telegram.sentMessages.find((m) => m.chatId === '1001')!;
    expect(dmCard.text).toContain('Run Budget Pause');
    expect(dmCard.text).not.toContain('Execution Approval Required');
    expect(dmCard.text).toContain('Run budget: step cap reached (20/20)');

    const buttons = inlineButtonsOf(dmCard.replyMarkup);
    expect(buttons).toEqual([
      { text: 'Continue', callback_data: `ap:1:${continueReq.approvalId}` },
      { text: 'Stop run', callback_data: `ap:d:${continueReq.approvalId}` },
    ]);
    expect(buttons.some((b) => b.text === 'Allow for thread')).toBe(false);

    // Stale ap:s: callback must be rejected and leave approval active
    await rig.server.channelBridge.handleTelegramUpdate(
      channel.id,
      telegram.validToken,
      {
        update_id: 200,
        callback_query: {
          id: 'cb-budget-stale-session',
          from: { id: 9001, is_bot: false },
          data: encodeApprovalCallbackData(
            continueReq.approvalId,
            'allow_for_session',
          ),
          message: { message_id: 20, chat: { id: 1001, type: 'private' } },
        },
      },
    );
    expect(telegram.callbackAnswers.at(-1)).toEqual({
      callbackQueryId: 'cb-budget-stale-session',
      text: 'Session-wide approval is not supported for this action.',
      showAlert: true,
    });
    expect(telegram.editedMessages).toHaveLength(0);
    expect(rig.server.approvalCoordinator.pendingCount).toBe(1);

    // Owner clicks Continue -> resolves allow_once and updates both cards
    await rig.server.channelBridge.handleTelegramUpdate(
      channel.id,
      telegram.validToken,
      {
        update_id: 201,
        callback_query: {
          id: 'cb-budget-continue',
          from: { id: 9001, is_bot: false },
          data: buttons[0]!.callback_data,
          message: { message_id: 20, chat: { id: 1001, type: 'private' } },
        },
      },
    );
    await expect(continueReq.approvalPromise).resolves.toBeUndefined();
    await waitFor(() => telegram.editedMessages.length === 2);
    for (const edited of telegram.editedMessages) {
      expect(edited.text).toContain('Run Budget Pause — Approved once');
      expect(edited.replyMarkup).toEqual({ inline_keyboard: [] });
    }

    // 2. Stop run (ap:d:<id>) rejects ApprovalCoordinator with deny
    telegram.sentMessages = [];
    telegram.editedMessages = [];
    telegram.callbackAnswers = [];

    const stopReq = emitRunBudgetApproval(rig, {
      machineLabel: 'Work Bot',
      args: {
        reason: 'loop_identical_call',
        toolName: 'shell',
        consecutiveCount: 3,
        summary: 'Loop detected: repeated shell call',
      },
    });
    await waitFor(() => telegram.sentMessages.length === 2);
    const stopButtons = inlineButtonsOf(
      telegram.sentMessages.find((m) => m.chatId === '-2002')!.replyMarkup,
    );
    expect(stopButtons.map((b) => b.text)).toEqual(['Continue', 'Stop run']);

    const stopRejected = expect(stopReq.approvalPromise).rejects.toThrow(/denied/i);
    await rig.server.channelBridge.handleTelegramUpdate(
      channel.id,
      telegram.validToken,
      {
        update_id: 202,
        callback_query: {
          id: 'cb-budget-stop',
          from: { id: 9001, is_bot: false },
          data: stopButtons[1]!.callback_data,
          message: { message_id: 21, chat: { id: -2002, type: 'group' } },
        },
      },
    );
    await stopRejected;
    await waitFor(() => telegram.editedMessages.length === 2);
    for (const edited of telegram.editedMessages) {
      expect(edited.text).toContain('Run Budget Pause — Denied');
      expect(edited.replyMarkup).toEqual({ inline_keyboard: [] });
    }
  });
});
