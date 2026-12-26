import { randomUUID } from 'node:crypto';
import type {
  ChannelPairingCodeDto,
  ExternalChannelDto,
  TaintSource,
} from '@bots/protocol';
import { afterEach, describe, expect, it } from 'vitest';
import {
  encodeApprovalCallbackData,
  parseApprovalCallbackData,
} from '../src/channels/channel-approvals.js';
import { waitFor } from './support/async.js';
import { startChatRig, type ChatRig } from './support/chat-rig.js';
import {
  FakeTelegramServer,
  RawWsSession,
} from './support/fake-telegram.js';

const rawSessions = new WeakMap<ChatRig, Promise<RawWsSession>>();

async function wsSession(rig: ChatRig): Promise<RawWsSession> {
  let p = rawSessions.get(rig);
  if (!p) {
    p = RawWsSession.open(rig);
    rawSessions.set(rig, p);
  }
  return p;
}

async function closeRig(rig: ChatRig): Promise<void> {
  const sessionPromise = rawSessions.get(rig);
  if (sessionPromise) {
    rawSessions.delete(rig);
    const session = await sessionPromise.catch(() => null);
    session?.close();
  }
  await rig.close();
}

async function wsRequest<T>(
  rig: ChatRig,
  method: string,
  params?: Record<string, unknown>,
): Promise<T> {
  const session = await wsSession(rig);
  return session.request<T>(method, params ?? {});
}

async function createAndPairChat(
  rig: ChatRig,
  telegram: FakeTelegramServer,
  channelId: string,
  target: { type: 'bot' | 'group'; id: string },
  chat: {
    chatId: string;
    chatType: 'private' | 'group';
    senderId: string;
    title?: string;
    notifyProactive?: boolean;
  },
  updateId: number,
): Promise<string> {
  const { pairing } = await wsRequest<{ pairing: ChannelPairingCodeDto }>(
    rig,
    'channels.pairing.create',
    {
      channelId,
      targetType: target.type,
      targetId: target.id,
      notifyProactive: chat.notifyProactive ?? false,
    },
  );
  const res = await rig.server.channelBridge.handleTelegramUpdate(
    channelId,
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
  expect(res.advanceCursor).toBe(true);
  await waitFor(
    async () =>
      (await rig.server.repository.channels.findBindingByChannelChat(
        channelId,
        chat.chatId,
      )) !== null,
  );
  const binding = await rig.server.repository.channels.findBindingByChannelChat(
    channelId,
    chat.chatId,
  );
  return binding!.id;
}

function inlineButtonsOf(replyMarkup: unknown): Array<{
  text: string;
  callback_data: string;
}> {
  const rows = (replyMarkup as { inline_keyboard?: Array<Array<{ text: string; callback_data: string }>> })
    ?.inline_keyboard;
  if (!Array.isArray(rows)) return [];
  return rows.flat();
}

describe('Cross-device multi-chat Telegram Execution Approval seam', () => {
  const rigs: ChatRig[] = [];

  afterEach(async () => {
    while (rigs.length > 0) {
      await closeRig(rigs.pop()!);
    }
  });

  async function setupRigWithTwoPairedChats() {
    const telegram = new FakeTelegramServer();
    const rig = await startChatRig({
      channelFetchFn: telegram.fetchFn,
      disableChannelStartup: true,
    });
    rigs.push(rig);

    const { channel } = await wsRequest<{ channel: ExternalChannelDto }>(
      rig,
      'channels.create',
      {
        provider: 'telegram',
        name: 'Approval Bot',
        botToken: telegram.validToken,
        enabled: true,
      },
    );
    const dmBindingId = await createAndPairChat(
      rig,
      telegram,
      channel.id,
      { type: 'bot', id: rig.botId },
      { chatId: '1001', chatType: 'private', senderId: '9001', notifyProactive: false },
      1,
    );
    const groupBindingId = await createAndPairChat(
      rig,
      telegram,
      channel.id,
      { type: 'bot', id: rig.botId },
      {
        chatId: '-2002',
        chatType: 'group',
        senderId: '9001',
        title: 'Ops Group',
        notifyProactive: false,
      },
      2,
    );
    telegram.sentMessages = [];
    telegram.editedMessages = [];
    telegram.callbackAnswers = [];

    return { rig, telegram, channel, dmBindingId, groupBindingId };
  }

  function emitApprovalRequested(
    rig: ChatRig,
    params: {
      sessionId?: string;
      runId?: string;
      toolName?: string;
      machineLabel?: string;
      category?:
        | 'shell'
        | 'file_write'
        | 'browser_action'
        | 'external_mcp'
        | 'human_handoff'
        | 'routine_write';
      args?: Record<string, unknown>;
      expiresAtOverride?: string;
      taintSource?: TaintSource;
    } = {},
  ) {
    const sessionId = params.sessionId ?? rig.sessionId;
    const runId = params.runId ?? `run-${randomUUID()}`;
    let capturedApprovalId = '';
    const approvalPromise = rig.server.approvalCoordinator.requestApproval({
      userId: rig.userId,
      sessionId,
      runId,
      machineId: 'mac-1',
      machineLabel: params.machineLabel ?? 'Work MacBook',
      tool: params.toolName ?? 'shell',
      category: params.category ?? 'shell',
      args: params.args ?? { command: 'rm -rf ./dist && pnpm build' },
      ...(params.taintSource ? { taintSource: params.taintSource } : {}),
      onRequested: (notice) => {
        capturedApprovalId = notice.approvalId;
        rig.server.registry.broadcastToUser(
          rig.userId,
          'chat.tool.approval.requested',
          {
            sessionId,
            runId,
            toolCallId: `tc-${randomUUID()}`,
            approvalId: notice.approvalId,
            category: notice.category,
            machineId: notice.machineId,
            machineLabel: notice.machineLabel,
            toolName: notice.tool,
            summary: notice.summary,
            expiresAt: params.expiresAtOverride ?? notice.expiresAt,
            ...(notice.taintSource ? { taintSource: notice.taintSource } : {}),
          },
        );
      },
      onResolved: (notice) => {
        rig.server.registry.broadcastToUser(
          rig.userId,
          'chat.tool.approval.resolved',
          {
            sessionId,
            runId,
            toolCallId: `tc-${notice.approvalId}`,
            approvalId: notice.approvalId,
            outcome: notice.outcome,
          },
        );
      },
    });
    return { approvalPromise, approvalId: capturedApprovalId, runId, sessionId };
  }

  it('encodes compact callback_data <= 41 bytes and round-trips decisions', () => {
    const id = randomUUID();
    for (const decision of ['allow_once', 'allow_for_session', 'deny'] as const) {
      const encoded = encodeApprovalCallbackData(id, decision);
      expect(Buffer.byteLength(encoded, 'utf8')).toBeLessThanOrEqual(41);
      expect(Buffer.byteLength(encoded, 'utf8')).toBeLessThanOrEqual(64);
      expect(parseApprovalCallbackData(encoded)).toEqual({
        decision,
        approvalId: id,
      });
    }
    expect(parseApprovalCallbackData('invalid')).toBeNull();
    expect(() =>
      encodeApprovalCallbackData('x'.repeat(70), 'allow_once'),
    ).toThrow(/64-byte/);
  });

  it('delivers Desktop Host and external MCP approval cards to both chats, rejects stranger, and owner approval settles both cards', async () => {
    const { rig, telegram, channel } = await setupRigWithTwoPairedChats();

    const first = emitApprovalRequested(rig, {
      toolName: 'shell',
      machineLabel: 'Work MacBook',
      category: 'shell',
      args: { command: 'ls -la /tmp' },
    });

    await waitFor(() => telegram.sentMessages.length === 2);
    const dmCard = telegram.sentMessages.find((m) => m.chatId === '1001')!;
    const groupCard = telegram.sentMessages.find((m) => m.chatId === '-2002')!;
    expect(dmCard.text).toContain('Work MacBook');
    expect(dmCard.text).toContain('shell');
    expect(dmCard.text).toContain('ls -la /tmp');
    expect(groupCard.text).toContain('Work MacBook');

    const groupButtons = inlineButtonsOf(groupCard.replyMarkup);
    expect(groupButtons.map((b) => b.text)).toEqual([
      'Allow once',
      'Allow for thread',
      'Deny',
    ]);
    for (const btn of groupButtons) {
      expect(Buffer.byteLength(btn.callback_data, 'utf8')).toBeLessThanOrEqual(64);
    }

    // Stranger callback in group must be rejected without resolving or stripping buttons.
    await rig.server.channelBridge.handleTelegramUpdate(
      channel.id,
      telegram.validToken,
      {
        update_id: 10,
        callback_query: {
          id: 'cb-stranger',
          from: { id: 8888, is_bot: false },
          data: groupButtons[0]!.callback_data,
          message: {
            message_id: 2,
            chat: { id: -2002, type: 'group' },
          },
        },
      },
    );
    expect(telegram.callbackAnswers.at(-1)).toMatchObject({
      callbackQueryId: 'cb-stranger',
      showAlert: true,
    });
    expect(telegram.callbackAnswers.at(-1)?.text).toMatch(/owner/i);
    expect(telegram.editedMessages).toHaveLength(0);
    expect(rig.server.approvalCoordinator.pendingCount).toBe(1);

    // Owner callback in group resolves approval and edits BOTH cards.
    await rig.server.channelBridge.handleTelegramUpdate(
      channel.id,
      telegram.validToken,
      {
        update_id: 11,
        callback_query: {
          id: 'cb-owner',
          from: { id: 9001, is_bot: false },
          data: groupButtons[0]!.callback_data,
          message: {
            message_id: 2,
            chat: { id: -2002, type: 'group' },
          },
        },
      },
    );

    await expect(first.approvalPromise).resolves.toBeUndefined();
    expect(telegram.callbackAnswers.at(-1)).toMatchObject({
      callbackQueryId: 'cb-owner',
      text: 'Approved once',
    });

    await waitFor(() => telegram.editedMessages.length === 2);
    for (const edited of telegram.editedMessages) {
      expect(edited.text).toContain('Approved once');
      expect(edited.replyMarkup).toEqual({ inline_keyboard: [] });
    }
    expect(telegram.editedMessages.map((e) => e.chatId).sort()).toEqual([
      '-2002',
      '1001',
    ]);

    // External MCP write tool approval also delivers to both chats.
    telegram.sentMessages = [];
    telegram.editedMessages = [];
    const mcp = emitApprovalRequested(rig, {
      toolName: 'mcp__github__create_issue',
      machineLabel: 'GitHub MCP',
      category: 'external_mcp',
      args: { title: 'Bug report' },
    });
    await waitFor(() => telegram.sentMessages.length === 2);
    expect(telegram.sentMessages[0]!.text).toContain('mcp__github__create_issue');
    expect(telegram.sentMessages[0]!.text).toContain('GitHub MCP');

    // Web/Desktop chat.approval.resolve edits ALL delivered Telegram cards.
    const mcpRejected = expect(mcp.approvalPromise).rejects.toThrow(/denied/i);
    const resolveRes = await wsRequest<{ resolved: boolean; outcome: string }>(
      rig,
      'chat.approval.resolve',
      {
        sessionId: mcp.sessionId,
        runId: mcp.runId,
        approvalId: mcp.approvalId,
        decision: 'deny',
      },
    );
    expect(resolveRes.resolved).toBe(true);
    await mcpRejected;

    await waitFor(() => telegram.editedMessages.length === 2);
    for (const edited of telegram.editedMessages) {
      expect(edited.text).toContain('Denied');
      expect(edited.replyMarkup).toEqual({ inline_keyboard: [] });
    }
  });

  it('returns explicit non-success answers and strips stale buttons for duplicate, already-settled, and expired callbacks', async () => {
    const { rig, telegram, channel } = await setupRigWithTwoPairedChats();

    const active = emitApprovalRequested(rig, {
      toolName: 'write_file',
      category: 'file_write',
      args: { path: '/tmp/a.txt' },
    });
    await waitFor(() => telegram.sentMessages.length === 2);
    const dmBtn = inlineButtonsOf(
      telegram.sentMessages.find((m) => m.chatId === '1001')!.replyMarkup,
    )[0]!;
    const groupBtn = inlineButtonsOf(
      telegram.sentMessages.find((m) => m.chatId === '-2002')!.replyMarkup,
    )[2]!;

    // Settle via owner allow_once.
    await rig.server.channelBridge.handleTelegramUpdate(
      channel.id,
      telegram.validToken,
      {
        update_id: 20,
        callback_query: {
          id: 'cb-first',
          from: { id: 9001, is_bot: false },
          data: dmBtn.callback_data,
          message: { message_id: 1, chat: { id: 1001, type: 'private' } },
        },
      },
    );
    await active.approvalPromise;
    await waitFor(() => telegram.editedMessages.length === 2);

    // Duplicate callback_query.id returns non-success and strips stale buttons.
    telegram.editedMessages = [];
    await rig.server.channelBridge.handleTelegramUpdate(
      channel.id,
      telegram.validToken,
      {
        update_id: 21,
        callback_query: {
          id: 'cb-first',
          from: { id: 9001, is_bot: false },
          data: dmBtn.callback_data,
          message: { message_id: 1, chat: { id: 1001, type: 'private' } },
        },
      },
    );
    expect(telegram.callbackAnswers.at(-1)?.text).toMatch(/duplicate/i);
    expect(telegram.editedMessages).toHaveLength(1);
    expect(telegram.editedMessages[0]!.replyMarkup).toEqual({
      inline_keyboard: [],
    });

    // Different callback_query.id against already-settled approval.
    telegram.editedMessages = [];
    await rig.server.channelBridge.handleTelegramUpdate(
      channel.id,
      telegram.validToken,
      {
        update_id: 22,
        callback_query: {
          id: 'cb-late',
          from: { id: 9001, is_bot: false },
          data: groupBtn.callback_data,
          message: { message_id: 2, chat: { id: -2002, type: 'group' } },
        },
      },
    );
    expect(telegram.callbackAnswers.at(-1)?.text).toBe('Already approved');
    expect(telegram.editedMessages).toHaveLength(1);
    expect(telegram.editedMessages[0]!.replyMarkup).toEqual({
      inline_keyboard: [],
    });

    // Expired approval callback returns "Approval timed out" and strips buttons.
    telegram.sentMessages = [];
    telegram.editedMessages = [];
    const expired = emitApprovalRequested(rig, {
      toolName: 'shell',
      args: { command: 'echo hi' },
      expiresAtOverride: new Date(Date.now() - 5_000).toISOString(),
    });
    await waitFor(() => telegram.sentMessages.length === 2);
    const expiredBtn = inlineButtonsOf(
      telegram.sentMessages.find((m) => m.chatId === '1001')!.replyMarkup,
    )[0]!;
    await rig.server.channelBridge.handleTelegramUpdate(
      channel.id,
      telegram.validToken,
      {
        update_id: 23,
        callback_query: {
          id: 'cb-expired',
          from: { id: 9001, is_bot: false },
          data: expiredBtn.callback_data,
          message: { message_id: 3, chat: { id: 1001, type: 'private' } },
        },
      },
    );
    expect(telegram.callbackAnswers.at(-1)?.text).toBe('Approval timed out');
    expect(telegram.editedMessages).toHaveLength(1);
    expect(telegram.editedMessages[0]!.replyMarkup).toEqual({
      inline_keyboard: [],
    });
    // Clean up pending approval on coordinator.
    const expiredRejected = expect(expired.approvalPromise).rejects.toThrow();
    rig.server.approvalCoordinator.invalidateSession(
      rig.userId,
      expired.sessionId,
      'test cleanup',
    );
    await expiredRejected;
  });

  it('delivers Routine-triggered approvals unconditionally even when notifyProactive is false', async () => {
    const { rig, telegram } = await setupRigWithTwoPairedChats();
    const runId = `routine-run-${randomUUID()}`;
    rig.server.registry.broadcastToUser(rig.userId, 'chat.run.started', {
      sessionId: rig.sessionId,
      runId,
      botId: rig.botId,
      userMessage: {
        id: `msg-${randomUUID()}`,
        role: 'user',
        content: 'Run nightly cleanup',
        createdAt: new Date().toISOString(),
        routineMeta: {
          routineId: 'rt-1',
          routineName: 'Nightly Cleanup',
          triggerKind: 'schedule',
        },
      },
    });
    const req = emitApprovalRequested(rig, {
      runId,
      toolName: 'shell',
      args: { command: 'rm -rf tmp/' },
    });
    await waitFor(() => telegram.sentMessages.length === 2);
    expect(telegram.sentMessages.map((m) => m.chatId).sort()).toEqual([
      '-2002',
      '1001',
    ]);
    const reqRejected = expect(req.approvalPromise).rejects.toThrow();
    rig.server.approvalCoordinator.invalidateSession(
      rig.userId,
      req.sessionId,
      'test cleanup',
    );
    await reqRejected;
  });

  it('strips buttons and removes deliveries on unbind, target group deletion, channel disable, and channel delete', async () => {
    const { rig, telegram, channel, dmBindingId } =
      await setupRigWithTwoPairedChats();

    // 1. Unbind DM chat -> DM card stripped, Group card stays active.
    const req1 = emitApprovalRequested(rig, { args: { command: 'cmd-1' } });
    await waitFor(() => telegram.sentMessages.length === 2);
    await wsRequest(rig, 'channels.bindings.delete', {
      bindingId: dmBindingId,
    });
    await waitFor(() => telegram.editedMessages.length === 1);
    expect(telegram.editedMessages[0]!.chatId).toBe('1001');
    expect(telegram.editedMessages[0]!.replyMarkup).toEqual({
      inline_keyboard: [],
    });

    // 2. Disable channel -> remaining Group card stripped.
    telegram.editedMessages = [];
    await wsRequest(rig, 'channels.update', {
      channelId: channel.id,
      enabled: false,
    });
    await waitFor(() => telegram.editedMessages.length === 1);
    expect(telegram.editedMessages[0]!.chatId).toBe('-2002');
    expect(telegram.editedMessages[0]!.replyMarkup).toEqual({
      inline_keyboard: [],
    });

    const req1Rejected = expect(req1.approvalPromise).rejects.toThrow();
    rig.server.approvalCoordinator.invalidateSession(
      rig.userId,
      req1.sessionId,
      'cleanup',
    );
    await req1Rejected;

    // 3. Re-enable channel, create a group, pair, trigger approval, delete group -> card stripped.
    await wsRequest(rig, 'channels.update', {
      channelId: channel.id,
      enabled: true,
    });
    const { group } = await wsRequest<{ group: { id: string } }>(
      rig,
      'groups.create',
      { name: 'Temp Group', memberBotIds: [rig.botId] },
    );
    await createAndPairChat(
      rig,
      telegram,
      channel.id,
      { type: 'group', id: group.id },
      { chatId: '-3003', chatType: 'group', senderId: '9001', title: 'Temp' },
      30,
    );
    telegram.sentMessages = [];
    telegram.editedMessages = [];
    const req2 = emitApprovalRequested(rig, {
      sessionId: group.id,
      args: { command: 'cmd-2' },
    });
    await waitFor(() => telegram.sentMessages.length === 1);
    await wsRequest(rig, 'groups.delete', { groupId: group.id });
    await waitFor(() => telegram.editedMessages.length === 1);
    expect(telegram.editedMessages[0]!.chatId).toBe('-3003');
    expect(telegram.editedMessages[0]!.replyMarkup).toEqual({
      inline_keyboard: [],
    });
    const req2Rejected = expect(req2.approvalPromise).rejects.toThrow();
    rig.server.approvalCoordinator.invalidateSession(
      rig.userId,
      req2.sessionId,
      'cleanup',
    );
    await req2Rejected;

    // 4. Delete channel -> active card stripped even after soft-delete.
    telegram.sentMessages = [];
    telegram.editedMessages = [];
    const req3 = emitApprovalRequested(rig, { args: { command: 'cmd-3' } });
    await waitFor(() => telegram.sentMessages.length === 1);
    expect(telegram.sentMessages[0]!.chatId).toBe('-2002');
    await wsRequest(rig, 'channels.delete', { channelId: channel.id });
    await waitFor(() => telegram.editedMessages.length === 1);
    expect(telegram.editedMessages[0]!.chatId).toBe('-2002');
    expect(telegram.editedMessages[0]!.replyMarkup).toEqual({
      inline_keyboard: [],
    });
    const req3Rejected = expect(req3.approvalPromise).rejects.toThrow();
    rig.server.approvalCoordinator.invalidateSession(
      rig.userId,
      req3.sessionId,
      'cleanup',
    );
    await req3Rejected;
  });

  it('omits Allow for thread for routine_write and human_handoff cards and preserves active card on stale ap:s: callbacks', async () => {
    const { rig, telegram, channel } = await setupRigWithTwoPairedChats();

    for (const [idx, category] of (['routine_write', 'human_handoff'] as const).entries()) {
      telegram.sentMessages = [];
      telegram.editedMessages = [];
      telegram.callbackAnswers = [];

      const req = emitApprovalRequested(rig, {
        toolName: category === 'routine_write' ? 'memory_save' : 'browser_request_handoff',
        machineLabel: category === 'routine_write' ? 'Routine: Nightly Sync' : 'Cloud Sandbox',
        category,
        args:
          category === 'routine_write'
            ? { scope: 'user', content: 'Update user memory' }
            : { reason: '2FA required' },
      });

      await waitFor(() => telegram.sentMessages.length === 2);
      const dmCard = telegram.sentMessages.find((m) => m.chatId === '1001')!;
      const buttons = inlineButtonsOf(dmCard.replyMarkup);
      expect(buttons.map((b) => b.text)).toEqual(['Allow once', 'Deny']);
      expect(
        buttons.some((b) => b.callback_data.startsWith('ap:s:')),
      ).toBe(false);

      // Simulate stale ap:s: callback from paired owner
      const staleSessionCallback = encodeApprovalCallbackData(
        req.approvalId,
        'allow_for_session',
      );
      await rig.server.channelBridge.handleTelegramUpdate(
        channel.id,
        telegram.validToken,
        {
          update_id: 100 + idx * 10,
          callback_query: {
            id: `cb-stale-session-${idx}`,
            from: { id: 9001, is_bot: false },
            data: staleSessionCallback,
            message: { message_id: 10 + idx, chat: { id: 1001, type: 'private' } },
          },
        },
      );

      expect(telegram.callbackAnswers.at(-1)).toEqual({
        callbackQueryId: `cb-stale-session-${idx}`,
        text: 'Session-wide approval is not supported for this action.',
        showAlert: true,
      });
      // Active card must NOT be edited to Expired!
      expect(telegram.editedMessages).toHaveLength(0);
      expect(rig.server.approvalCoordinator.pendingCount).toBe(1);

      // Owner can still resolve with Allow once
      await rig.server.channelBridge.handleTelegramUpdate(
        channel.id,
        telegram.validToken,
        {
          update_id: 101 + idx * 10,
          callback_query: {
            id: `cb-allow-once-${idx}`,
            from: { id: 9001, is_bot: false },
            data: buttons[0]!.callback_data,
            message: { message_id: 10 + idx, chat: { id: 1001, type: 'private' } },
          },
        },
      );
      await expect(req.approvalPromise).resolves.toBeUndefined();
      await waitFor(() => telegram.editedMessages.length === 2);
    }
  });

  it('renders English taint reason, omits Allow for thread, and rejects spoofed ap:s: callbacks on tainted approvals', async () => {
    const { rig, telegram, channel } = await setupRigWithTwoPairedChats();
    const req = emitApprovalRequested(rig, {
      toolName: 'shell',
      machineLabel: 'Work MacBook',
      category: 'shell',
      args: { command: 'echo tainted' },
      taintSource: 'browser',
    });
    await waitFor(() => telegram.sentMessages.length === 2);
    const dmCard = telegram.sentMessages.find((m) => m.chatId === '1001')!;
    expect(dmCard.text).toContain(
      'Reason: External content read (Browser page) — session auto-approval paused',
    );
    const buttons = inlineButtonsOf(dmCard.replyMarkup);
    expect(buttons.map((b) => b.text)).toEqual(['Allow once', 'Deny']);
    expect(buttons.some((b) => b.callback_data.startsWith('ap:s:'))).toBe(false);

    // Spoofed ap:s: callback from paired owner must be rejected without expiring the card
    await rig.server.channelBridge.handleTelegramUpdate(
      channel.id,
      telegram.validToken,
      {
        update_id: 201,
        callback_query: {
          id: 'cb-tainted-spoof-session',
          from: { id: 9001, is_bot: false },
          data: encodeApprovalCallbackData(req.approvalId, 'allow_for_session'),
          message: { message_id: 1, chat: { id: 1001, type: 'private' } },
        },
      },
    );
    expect(telegram.callbackAnswers.at(-1)).toMatchObject({
      callbackQueryId: 'cb-tainted-spoof-session',
      showAlert: true,
    });
    expect(telegram.callbackAnswers.at(-1)?.text).toMatch(/session-wide approval/i);
    expect(telegram.editedMessages).toHaveLength(0);
    expect(rig.server.approvalCoordinator.pendingCount).toBe(1);

    // Single-shot Allow once still succeeds and edits both cards (keeping reason line)
    await rig.server.channelBridge.handleTelegramUpdate(
      channel.id,
      telegram.validToken,
      {
        update_id: 202,
        callback_query: {
          id: 'cb-tainted-allow-once',
          from: { id: 9001, is_bot: false },
          data: buttons[0]!.callback_data,
          message: { message_id: 1, chat: { id: 1001, type: 'private' } },
        },
      },
    );
    await expect(req.approvalPromise).resolves.toBeUndefined();
    await waitFor(() => telegram.editedMessages.length === 2);
    expect(telegram.editedMessages[0]!.text).toContain('Approved once');
    expect(telegram.editedMessages[0]!.text).toContain(
      'Reason: External content read (Browser page) — session auto-approval paused',
    );
  });
});
