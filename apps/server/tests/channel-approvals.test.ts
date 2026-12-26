import { randomUUID } from 'node:crypto';
import { EventEmitter } from 'node:events';
import type {
  ChannelPairingCodeDto,
  DestructiveActionPreview,
  ExternalChannelDto,
} from '@bots/protocol';
import { afterEach, describe, expect, it } from 'vitest';
import type { WebSocket } from 'ws';
import { encodeApprovalCallbackData } from '../src/channels/channel-approvals.js';
import { attachMachineSocket } from '../src/ws/machine-gateway.js';
import { waitFor } from './support/async.js';
import { startChatRig, type ChatRig } from './support/chat-rig.js';
import { startedTurn } from './support/controlled-inference-runner.js';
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

describe('ChannelApprovals file_delete & delete_path end-to-end flow', () => {
  const cleanups: Array<() => Promise<void>> = [];

  afterEach(async () => {
    while (cleanups.length > 0) {
      await cleanups.pop()!();
    }
  });

  async function setupPairedTelegramRig() {
    const telegram = new FakeTelegramServer();
    const rig = await startChatRig({
      channelFetchFn: telegram.fetchFn,
      disableChannelStartup: true,
    });
    const session = await RawWsSession.open(rig);
    cleanups.push(async () => {
      session.close();
      await rig.close();
    });

    const { channel } = await session.request<{ channel: ExternalChannelDto }>(
      'channels.create',
      {
        provider: 'telegram',
        name: 'Delete Approval Bot',
        botToken: telegram.validToken,
        enabled: true,
      },
    );

    const pairChat = async (
      chat: { chatId: string; chatType: 'private' | 'group'; title?: string },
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
            from: { id: 9001, is_bot: false },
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

    await pairChat({ chatId: '1001', chatType: 'private' }, 1);
    await pairChat({ chatId: '-2002', chatType: 'group', title: 'Ops' }, 2);
    telegram.sentMessages = [];
    telegram.editedMessages = [];
    telegram.callbackAnswers = [];

    return { rig, telegram, channel };
  }

  function emitFileDeleteApproval(
    rig: ChatRig,
    preview: DestructiveActionPreview,
  ) {
    const sessionId = rig.sessionId;
    const runId = `run-${randomUUID()}`;
    let approvalId = '';
    const approvalPromise = rig.server.approvalCoordinator.requestApproval({
      userId: rig.userId,
      sessionId,
      runId,
      machineId: 'mac-1',
      machineLabel: 'Work MacBook',
      tool: 'delete_path',
      category: 'file_delete',
      args: {
        paths: preview.targets.map((t) => t.path),
        permanent: preview.mode === 'permanent',
      },
      destructivePreview: preview,
      onRequested: (notice) => {
        approvalId = notice.approvalId;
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
            expiresAt: notice.expiresAt,
            ...(notice.destructivePreview
              ? { destructivePreview: notice.destructivePreview }
              : {}),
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
    return { approvalPromise, approvalId };
  }

  it('renders enriched file_delete summary in Telegram, hides Allow for thread, rejects spoofed allow_for_session, and never emits samplePaths', async () => {
    const { rig, telegram, channel } = await setupPairedTelegramRig();

    const cases: Array<{
      preview: DestructiveActionPreview;
      expectedSummaryParts: string[];
      leakedToken: string;
    }> = [
      {
        preview: {
          mode: 'trash',
          targets: [{ path: '/Users/alice/cleanup', kind: 'dir' }],
          fileCount: 12,
          dirCount: 2,
          symlinkCount: 0,
          totalBytes: 2048,
          samplePaths: ['/Users/alice/cleanup/secret-tax-2026.pdf'],
          missingPaths: [],
          truncated: true,
        },
        expectedSummaryParts: [
          'Trash',
          '12+ files',
          '2+ dirs',
          '2.0 KB+',
          'truncated',
        ],
        leakedToken: 'secret-tax-2026.pdf',
      },
      {
        preview: {
          mode: 'permanent',
          targets: [{ path: '/Users/alice/archive/report.pdf', kind: 'file' }],
          fileCount: 3,
          dirCount: 0,
          symlinkCount: 0,
          totalBytes: 1536,
          samplePaths: ['/Users/alice/archive/private-key.pem'],
          missingPaths: [],
          truncated: false,
        },
        expectedSummaryParts: ['PERMANENT DELETE', '3 files', '1.5 KB'],
        leakedToken: 'private-key.pem',
      },
    ];

    for (const [idx, testCase] of cases.entries()) {
      telegram.sentMessages = [];
      telegram.editedMessages = [];
      telegram.callbackAnswers = [];

      const req = emitFileDeleteApproval(rig, testCase.preview);

      await waitFor(() => telegram.sentMessages.length === 2);
      for (const card of telegram.sentMessages) {
        for (const part of testCase.expectedSummaryParts) {
          expect(card.text).toContain(part);
        }
        expect(card.text).not.toContain(testCase.leakedToken);
        for (const sample of testCase.preview.samplePaths) {
          expect(card.text).not.toContain(sample);
        }
        const buttons = inlineButtonsOf(card.replyMarkup);
        expect(buttons.map((b) => b.text)).toEqual(['Allow once', 'Deny']);
        expect(buttons.some((b) => b.callback_data.startsWith('ap:s:'))).toBe(
          false,
        );
      }

      // Reject spoofed allow_for_session callback without expiring the card
      await rig.server.channelBridge.handleTelegramUpdate(
        channel.id,
        telegram.validToken,
        {
          update_id: 300 + idx * 10,
          callback_query: {
            id: `cb-file-delete-spoof-${idx}`,
            from: { id: 9001, is_bot: false },
            data: encodeApprovalCallbackData(
              req.approvalId,
              'allow_for_session',
            ),
            message: {
              message_id: 30 + idx,
              chat: { id: 1001, type: 'private' },
            },
          },
        },
      );
      expect(telegram.callbackAnswers.at(-1)).toEqual({
        callbackQueryId: `cb-file-delete-spoof-${idx}`,
        text: 'Session-wide approval is not supported for this action.',
        showAlert: true,
      });
      expect(telegram.editedMessages).toHaveLength(0);
      expect(rig.server.approvalCoordinator.pendingCount).toBe(1);

      // Owner Allow once resolves cleanly
      const dmCard = telegram.sentMessages.find((m) => m.chatId === '1001')!;
      const allowOnceBtn = inlineButtonsOf(dmCard.replyMarkup)[0]!;
      await rig.server.channelBridge.handleTelegramUpdate(
        channel.id,
        telegram.validToken,
        {
          update_id: 301 + idx * 10,
          callback_query: {
            id: `cb-file-delete-allow-${idx}`,
            from: { id: 9001, is_bot: false },
            data: allowOnceBtn.callback_data,
            message: {
              message_id: 30 + idx,
              chat: { id: 1001, type: 'private' },
            },
          },
        },
      );
      await expect(req.approvalPromise).resolves.toBeUndefined();
      await waitFor(() => telegram.editedMessages.length === 2);
      expect(telegram.editedMessages[0]!.text).toContain('Approved once');
    }
  });

  it('flows end-to-end from computerTools.invoke("delete_path") through ApprovalCoordinator, RunBuffer projection, and Telegram ChannelApprovals', async () => {
    const { rig, telegram, channel } = await setupPairedTelegramRig();

    await rig.repository.updateBot(rig.botId, rig.userId, {
      executionEnabled: true,
      targetPreference: 'prefer_desktop',
    });

    class FakeDesktopSocket extends EventEmitter {
      readonly OPEN = 1;
      readonly CLOSED = 3;
      readyState = 1;
      readonly calls: Array<{
        callId: string;
        tool: string;
        args: Record<string, unknown>;
      }> = [];

      send(raw: string): void {
        const frame = JSON.parse(raw) as {
          type: string;
          callId?: string;
          generation?: number;
          tool?: string;
          args?: Record<string, unknown>;
        };
        if (
          frame.type !== 'machine.call' ||
          !frame.callId ||
          !frame.tool ||
          typeof frame.generation !== 'number'
        ) {
          return;
        }
        this.calls.push({
          callId: frame.callId,
          tool: frame.tool,
          args: frame.args ?? {},
        });
        const result =
          frame.tool === 'preview_delete'
            ? {
                mode: 'trash',
                resolvedTargets: [{ path: '/Users/alice/cleanup', kind: 'dir' }],
                missingPaths: [],
                allMissing: false,
                destructivePreview: {
                  mode: 'trash',
                  targets: [{ path: '/Users/alice/cleanup', kind: 'dir' }],
                  fileCount: 7,
                  dirCount: 1,
                  symlinkCount: 0,
                  totalBytes: 3072,
                  samplePaths: ['/Users/alice/cleanup/private-ledger.csv'],
                  missingPaths: [],
                  truncated: true,
                },
              }
            : {
                mode: 'trash',
                deleted: [{ path: '/Users/alice/cleanup', kind: 'dir' }],
                missing: [],
                failed: [],
              };
        queueMicrotask(() => {
          this.emit(
            'message',
            Buffer.from(
              JSON.stringify({
                type: 'machine.call.result',
                callId: frame.callId,
                generation: frame.generation,
                ok: true,
                result,
              }),
            ),
          );
        });
      }

      close(): void {
        this.readyState = this.CLOSED;
        this.emit('close');
      }
    }

    const desktopSocket = new FakeDesktopSocket();
    attachMachineSocket(
      desktopSocket as unknown as WebSocket,
      {
        connectionId: 'conn-e2e-delete',
        userId: rig.userId,
        sessionId: 'sess-e2e-delete',
        socket: desktopSocket as unknown as WebSocket,
      },
      {
        repository: rig.repository,
        registry: rig.server.registry,
        machineRegistry: rig.server.machineRegistry,
        machineCallCoordinator: rig.server.machineCallCoordinator,
        config: { helloTimeoutMs: 0, heartbeatIntervalMs: 0, readTimeoutMs: 0 },
      },
    );
    desktopSocket.emit(
      'message',
      Buffer.from(
        JSON.stringify({
          type: 'machine.hello',
          machineId: 'mac-e2e-del',
          label: 'Studio Mac',
          platform: 'darwin',
          arch: 'arm64',
          appVersion: '0.2.0',
          defaultCwd: '/Users/alice',
          capabilities: ['delete_path'],
        }),
      ),
    );
    await waitFor(
      () =>
        rig.server.machineRegistry.getConnection(rig.userId, 'mac-e2e-del') !==
        undefined,
    );
    await rig.repository.updateDesktopHostRemoteUse(
      rig.userId,
      'mac-e2e-del',
      true,
    );

    await rig.first.client.sendMessage(rig.sessionId, 'Clean up the folder');
    const turn = await startedTurn(rig.runner, 0);
    expect(turn.request.systemPrompt).toContain('`delete_path`');
    expect(turn.request.systemPrompt).toMatch(/OS Trash/i);

    turn.emit({
      type: 'tool_started',
      toolCallId: 'tc-e2e-del-1',
      name: 'mcp__computer__delete_path',
      summary: 'delete_path',
      input: { paths: ['cleanup'] },
    });

    const invokePromise = turn.request.computerTools.invoke('delete_path', {
      paths: ['cleanup'],
    });

    // 1. Telegram cards carry enriched summary, hide Allow for thread, and leak zero samplePaths
    await waitFor(() => telegram.sentMessages.length === 2);
    const dmCard = telegram.sentMessages.find((m) => m.chatId === '1001')!;
    expect(dmCard.text).toContain('Studio Mac');
    expect(dmCard.text).toContain('Trash');
    expect(dmCard.text).toContain('7+ files');
    expect(dmCard.text).toContain('1+ dir');
    expect(dmCard.text).toContain('3.0 KB+');
    expect(dmCard.text).toContain('truncated');
    expect(dmCard.text).not.toContain('private-ledger.csv');
    const dmButtons = inlineButtonsOf(dmCard.replyMarkup);
    expect(dmButtons.map((b) => b.text)).toEqual(['Allow once', 'Deny']);

    // 2. RunBuffer / WS / client-core active run projection carries full destructivePreview
    await waitFor(() => {
      const activeRun =
        rig.first.client.getState().activeRunBySessionId[rig.sessionId];
      return Boolean(
        activeRun?.toolCalls[0]?.approval?.destructivePreview?.samplePaths
          .length,
      );
    });
    const clientTool =
      rig.first.client.getState().activeRunBySessionId[rig.sessionId]
        ?.toolCalls[0];
    expect(clientTool?.approval?.category).toBe('file_delete');
    expect(clientTool?.approval?.destructivePreview).toEqual({
      mode: 'trash',
      targets: [{ path: '/Users/alice/cleanup', kind: 'dir' }],
      fileCount: 7,
      dirCount: 1,
      symlinkCount: 0,
      totalBytes: 3072,
      samplePaths: ['/Users/alice/cleanup/private-ledger.csv'],
      missingPaths: [],
      truncated: true,
    });

    // 3. Approve in Telegram -> server dispatches delete_path with expectedTargets -> computerTools resolves
    await rig.server.channelBridge.handleTelegramUpdate(
      channel.id,
      telegram.validToken,
      {
        update_id: 401,
        callback_query: {
          id: 'cb-e2e-allow-once',
          from: { id: 9001, is_bot: false },
          data: dmButtons[0]!.callback_data,
          message: { message_id: 1, chat: { id: 1001, type: 'private' } },
        },
      },
    );

    const toolResult = await invokePromise;
    expect(toolResult).toMatchObject({
      ok: true,
      code: 'PATHS_TRASHED',
      data: {
        mode: 'trash',
        deleted: [{ path: '/Users/alice/cleanup', kind: 'dir' }],
        missing: [],
        failed: [],
      },
    });
    expect(desktopSocket.calls.map((c) => c.tool)).toEqual([
      'preview_delete',
      'delete_path',
    ]);
    expect(desktopSocket.calls[1]?.args).toMatchObject({
      paths: ['cleanup'],
      expectedTargets: [{ path: '/Users/alice/cleanup', kind: 'dir' }],
    });

    await waitFor(() => telegram.editedMessages.length === 2);
    expect(telegram.editedMessages[0]!.text).toContain('Approved once');

    turn.text('Moved cleanup to Trash.');
    turn.complete();
    await turn.finished;
    desktopSocket.close();
  });
});
