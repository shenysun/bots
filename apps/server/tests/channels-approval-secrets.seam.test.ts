import { randomUUID } from 'node:crypto';
import type {
  ChannelPairingCodeDto,
  ExternalChannelDto,
} from '@bots/protocol';
import { afterEach, describe, expect, it } from 'vitest';
import {
  buildApprovalKeyboard,
  encodeApprovalCallbackData,
  formatApprovalCardText,
} from '../src/channels/channel-approval-format.js';
import { waitFor } from './support/async.js';
import { startChatRig, type ChatRig } from './support/chat-rig.js';
import {
  FakeTelegramServer,
  RawWsSession,
} from './support/fake-telegram.js';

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

describe('Telegram Execution Approval secretNames enforcement', () => {
  const rigs: Array<{ rig: ChatRig; ws?: RawWsSession }> = [];

  afterEach(async () => {
    while (rigs.length > 0) {
      const entry = rigs.pop()!;
      entry.ws?.close();
      await entry.rig.close();
    }
  });

  it('formats secretNames on Telegram approval card text and omits Allow for thread from inline keyboard', () => {
    const id = randomUUID();
    const secretKeyboard = buildApprovalKeyboard(id, 'shell', undefined, [
      'API_TOKEN',
      'DB_PASS',
    ]);
    expect(inlineButtonsOf(secretKeyboard).map((b) => b.text)).toEqual([
      'Allow once',
      'Deny',
    ]);
    expect(
      inlineButtonsOf(secretKeyboard).some((b) =>
        b.callback_data.startsWith('ap:s:'),
      ),
    ).toBe(false);

    const plainKeyboard = buildApprovalKeyboard(id, 'shell', undefined, []);
    expect(inlineButtonsOf(plainKeyboard).map((b) => b.text)).toEqual([
      'Allow once',
      'Allow for thread',
      'Deny',
    ]);

    const cardText = formatApprovalCardText({
      machineLabel: 'Cloud Sandbox',
      toolName: 'shell',
      summary: '[secrets: API_TOKEN, DB_PASS] curl https://api.example.com',
      expiresAt: '2026-12-26T10:00:00.000Z',
      taintSource: 'web',
      secretNames: ['API_TOKEN', 'DB_PASS'],
    });
    expect(cardText).toContain(
      'Secrets: API_TOKEN, DB_PASS (single-use approval only)',
    );
    expect(cardText).toContain(
      'Reason: External content read (Web search/fetch) — session auto-approval paused',
    );
  });

  it('delivers secret-bearing Telegram approval cards without allow_for_session, rejects spoofed ap:s: callbacks, and settles cleanly on allow_once', async () => {
    const telegram = new FakeTelegramServer();
    const rig = await startChatRig({
      channelFetchFn: telegram.fetchFn,
      disableChannelStartup: true,
    });
    const ws = await RawWsSession.open(rig);
    rigs.push({ rig, ws });

    const { channel } = await ws.request<{ channel: ExternalChannelDto }>(
      'channels.create',
      {
        provider: 'telegram',
        name: 'Secret Approval Bot',
        botToken: telegram.validToken,
        enabled: true,
      },
    );
    const { pairing } = await ws.request<{ pairing: ChannelPairingCodeDto }>(
      'channels.pairing.create',
      {
        channelId: channel.id,
        targetType: 'bot',
        targetId: rig.botId,
        notifyProactive: false,
      },
    );
    const pairRes = await rig.server.channelBridge.handleTelegramUpdate(
      channel.id,
      telegram.validToken,
      {
        update_id: 1,
        message: {
          message_id: 1,
          from: { id: 9001, is_bot: false },
          chat: { id: 1001, type: 'private' },
          text: `/pair ${pairing.code}`,
        },
      },
    );
    expect(pairRes.advanceCursor).toBe(true);
    await waitFor(
      async () =>
        (await rig.server.repository.channels.findBindingByChannelChat(
          channel.id,
          '1001',
        )) !== null,
    );

    telegram.sentMessages = [];
    telegram.editedMessages = [];
    telegram.callbackAnswers = [];

    const runId = `run-${randomUUID()}`;
    let approvalId = '';
    const approvalPromise = rig.server.approvalCoordinator.requestApproval({
      userId: rig.userId,
      sessionId: rig.sessionId,
      runId,
      machineId: 'mac-1',
      machineLabel: 'Work MacBook',
      tool: 'shell',
      category: 'shell',
      secretNames: ['API_TOKEN', 'DB_PASS'],
      args: {
        command: 'curl -H "Authorization: Bearer $API_TOKEN" https://api.example.com',
        secrets: ['API_TOKEN', 'DB_PASS'],
      },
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
            ...(notice.secretNames ? { secretNames: [...notice.secretNames] } : {}),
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

    await waitFor(() => telegram.sentMessages.length === 1);
    const card = telegram.sentMessages[0]!;
    expect(card.text).toContain(
      'Secrets: API_TOKEN, DB_PASS (single-use approval only)',
    );
    const buttons = inlineButtonsOf(card.replyMarkup);
    expect(buttons.map((b) => b.text)).toEqual(['Allow once', 'Deny']);
    expect(buttons.some((b) => b.callback_data.startsWith('ap:s:'))).toBe(false);

    // Spoofed allow_for_session callback must be rejected without expiring the card
    await rig.server.channelBridge.handleTelegramUpdate(
      channel.id,
      telegram.validToken,
      {
        update_id: 2,
        callback_query: {
          id: 'cb-secret-spoof-session',
          from: { id: 9001, is_bot: false },
          data: encodeApprovalCallbackData(approvalId, 'allow_for_session'),
          message: { message_id: 1, chat: { id: 1001, type: 'private' } },
        },
      },
    );
    expect(telegram.callbackAnswers.at(-1)).toMatchObject({
      callbackQueryId: 'cb-secret-spoof-session',
      showAlert: true,
    });
    expect(telegram.callbackAnswers.at(-1)?.text).toMatch(/secret/i);
    expect(telegram.editedMessages).toHaveLength(0);
    expect(rig.server.approvalCoordinator.pendingCount).toBe(1);

    // Single-use allow_once resolves cleanly and preserves Secrets line on edited card
    await rig.server.channelBridge.handleTelegramUpdate(
      channel.id,
      telegram.validToken,
      {
        update_id: 3,
        callback_query: {
          id: 'cb-secret-allow-once',
          from: { id: 9001, is_bot: false },
          data: buttons[0]!.callback_data,
          message: { message_id: 1, chat: { id: 1001, type: 'private' } },
        },
      },
    );
    await expect(approvalPromise).resolves.toBeUndefined();
    await waitFor(() => telegram.editedMessages.length === 1);
    expect(telegram.editedMessages[0]!.text).toContain('Approved once');
    expect(telegram.editedMessages[0]!.text).toContain(
      'Secrets: API_TOKEN, DB_PASS (single-use approval only)',
    );
    expect(telegram.editedMessages[0]!.replyMarkup).toEqual({
      inline_keyboard: [],
    });
  });
});
