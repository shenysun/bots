import { createHash } from 'node:crypto';
import type {
  ChannelBindingDto,
  ChatMessageDto,
  WsEventFrame,
} from '@bots/protocol';
import type { FastifyBaseLogger } from 'fastify';
import {
  PairingCodeInvalidError,
  decryptChannelCredentials,
} from '../repositories/channel-types.js';
import {
  SessionBusyError,
  SessionNotFoundError,
  type SessionOrchestrator,
} from '../orchestrator/session-orchestrator.js';
import type { BotsRepository } from '../repositories/types.js';
import type { WsConnectionRegistry } from '../ws/connection.js';
import { broadcastUserChannels } from './channel-broadcast.js';
import {
  parseTelegramUpdate,
  type TelegramBotInfo,
  type TelegramCallbackQueryUpdate,
  type TelegramClient,
  type TelegramMessageUpdate,
} from './telegram-client.js';

export interface ChannelApprovalHook {
  handleEvent?(userId: string, frame: WsEventFrame): void;
  handleCallbackQuery?(ctx: {
    channelId: string;
    userId: string;
    botToken: string;
    update: TelegramCallbackQueryUpdate;
  }): Promise<void>;
  onBindingsRemoved?(
    removedBindings: readonly ChannelBindingDto[],
    options?: { readonly botToken?: string },
  ): Promise<void> | void;
  onChannelDisabled?(
    channelId: string,
    options?: { readonly botToken?: string },
  ): Promise<void> | void;
}

export interface ChannelBridgeOptions {
  readonly repository: BotsRepository;
  readonly registry: WsConnectionRegistry;
  readonly orchestrator: SessionOrchestrator;
  readonly encryptionKey: Buffer;
  readonly telegramClient: TelegramClient;
  readonly publicBaseUrl?: string;
  readonly logger?: FastifyBaseLogger;
  readonly approvalHook?: ChannelApprovalHook;
}

type RunOrigin =
  | { readonly kind: 'im'; readonly bindingId: string; readonly sessionId?: string }
  | { readonly kind: 'routine'; readonly sessionId?: string }
  | { readonly kind: 'client'; readonly sessionId?: string };

export interface UpdateHandlingResult {
  readonly advanceCursor: boolean;
}

const PAIR_COMMAND_RE = /^(?:@([A-Za-z0-9_]+)\s+)?\/pair(?:@([A-Za-z0-9_]+))?\s+([A-Za-z0-9]+)\s*$/i;
const EMPTY_TEXT_FALLBACK =
  'Completed with non-text output (tools or Artifacts). Open Bots Web or Desktop to view the full result.';

export function computeChannelClientMessageId(
  channelId: string,
  externalChatId: string,
  externalMessageId: string,
): string {
  const digest = createHash('sha256')
    .update(`${channelId}\0${externalChatId}\0${externalMessageId}`, 'utf8')
    .digest('hex')
    .slice(0, 32);
  return `ch:${digest}`;
}

function escapeRegExp(value: string): string {
  return value.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

function hasBotMention(text: string, botUsername?: string): boolean {
  if (!botUsername) return false;
  const re = new RegExp(`(^|\\s)@${escapeRegExp(botUsername)}(?=\\b|\\s|$)`, 'i');
  return re.test(text);
}

function stripBotMention(text: string, botUsername?: string): string {
  if (!botUsername) return text.trim();
  const re = new RegExp(`(^|\\s)@${escapeRegExp(botUsername)}(?=\\b|\\s|$)`, 'ig');
  return text.replace(re, ' ').replace(/\s+/g, ' ').trim();
}

function extractPairingCode(text: string, botUsername?: string): string | null {
  const match = PAIR_COMMAND_RE.exec(text.trim());
  if (!match?.[3]) return null;
  const target = botUsername?.toLowerCase();
  if (target && match[1] && match[1].toLowerCase() !== target) return null;
  if (target && match[2] && match[2].toLowerCase() !== target) return null;
  return match[3].toUpperCase();
}

function extractMessageText(message: ChatMessageDto): string {
  if (typeof message.content === 'string') {
    return message.content.trim();
  }
  return '';
}

function buildEmptyTextFallback(publicBaseUrl?: string): string {
  const base = publicBaseUrl?.trim().replace(/\/+$/, '');
  return base ? `${EMPTY_TEXT_FALLBACK}\n${base}` : EMPTY_TEXT_FALLBACK;
}

export class ChannelBridge {
  private readonly runOrigins = new Map<string, RunOrigin>();
  private readonly botInfoByChannel = new Map<string, TelegramBotInfo>();
  private readonly sendQueues = new Map<string, Promise<void>>();
  private approvalHook?: ChannelApprovalHook;

  constructor(private readonly options: ChannelBridgeOptions) {
    this.approvalHook = options.approvalHook;
  }

  setApprovalHook(hook: ChannelApprovalHook): void {
    this.approvalHook = hook;
  }

  getApprovalHook(): ChannelApprovalHook | undefined {
    return this.approvalHook;
  }

  setBotInfo(channelId: string, info: TelegramBotInfo): void {
    this.botInfoByChannel.set(channelId, info);
  }

  getBotInfo(channelId: string): TelegramBotInfo | undefined {
    return this.botInfoByChannel.get(channelId);
  }

  removeChannel(channelId: string): void {
    this.botInfoByChannel.delete(channelId);
  }

  attach(): () => void {
    return this.options.registry.subscribeUserEvents((userId, frame) => {
      this.handleWsEvent(userId, frame);
    });
  }

  enqueueSend(
    channelId: string,
    chatId: string,
    task: () => Promise<void>,
  ): Promise<void> {
    const key = `${channelId}\0${chatId}`;
    const prev = this.sendQueues.get(key) ?? Promise.resolve();
    const next = prev
      .catch(() => undefined)
      .then(async () => {
        try {
          await task();
        } catch (err) {
          this.options.logger?.warn(
            { err, channelId, chatId },
            'Channel outbound send failed',
          );
        }
      });
    this.sendQueues.set(key, next);
    void next.finally(() => {
      if (this.sendQueues.get(key) === next) {
        this.sendQueues.delete(key);
      }
    });
    return next;
  }

  sendText(
    channelId: string,
    chatId: string,
    text: string,
    options?: { botToken?: string; replyToMessageId?: string },
  ): Promise<void> {
    return this.enqueueSend(channelId, chatId, async () => {
      const token = options?.botToken ?? (await this.resolveBotToken(channelId));
      if (!token) return;
      await this.options.telegramClient.sendMessage(token, {
        chatId,
        text,
        replyToMessageId: options?.replyToMessageId,
      });
    });
  }

  async handleTelegramUpdate(
    channelId: string,
    botToken: string,
    rawUpdate: unknown,
    botInfoOverride?: TelegramBotInfo,
  ): Promise<UpdateHandlingResult> {
    const parsed = parseTelegramUpdate(rawUpdate);
    if (!parsed || parsed.kind === 'ignored') {
      return { advanceCursor: true };
    }
    const botInfo = botInfoOverride ?? this.botInfoByChannel.get(channelId);

    if (parsed.kind === 'callback_query') {
      await this.handleCallbackQuery(channelId, botToken, parsed);
      return { advanceCursor: true };
    }

    return this.handleMessageUpdate(channelId, botToken, parsed, botInfo);
  }

  private async handleCallbackQuery(
    channelId: string,
    botToken: string,
    update: TelegramCallbackQueryUpdate,
  ): Promise<void> {
    const record = await this.options.repository.channels.findChannelById(channelId);
    if (!record) return;
    if (this.approvalHook?.handleCallbackQuery) {
      await this.approvalHook.handleCallbackQuery({
        channelId,
        userId: record.userId,
        botToken,
        update,
      });
      return;
    }
    await this.options.telegramClient
      .answerCallbackQuery(botToken, {
        callbackQueryId: update.callbackQueryId,
      })
      .catch(() => undefined);
  }

  private async handleMessageUpdate(
    channelId: string,
    botToken: string,
    update: TelegramMessageUpdate,
    botInfo?: TelegramBotInfo,
  ): Promise<UpdateHandlingResult> {
    const pairingCode = extractPairingCode(update.text, botInfo?.username);
    if (pairingCode) {
      await this.handlePairingCommand(channelId, botToken, update, pairingCode);
      return { advanceCursor: true };
    }

    const binding =
      await this.options.repository.channels.findBindingByChannelChat(
        channelId,
        update.chatId,
      );
    if (!binding) {
      if (update.chatType === 'group') {
        const mentioned = hasBotMention(update.text, botInfo?.username);
        const repliedToBot =
          botInfo?.id !== undefined && update.replyToBotId === botInfo.id;
        if (!mentioned && !repliedToBot) {
          return { advanceCursor: true };
        }
      }
      void this.sendText(
        channelId,
        update.chatId,
        'This chat is not paired yet. Generate a pairing code in Bots Settings -> Channels and send /pair <code>.',
        { botToken, replyToMessageId: update.messageId },
      );
      return { advanceCursor: true };
    }

    let content = update.text.trim();
    if (update.chatType === 'group') {
      const mentioned = hasBotMention(update.text, botInfo?.username);
      const repliedToBot =
        botInfo?.id !== undefined && update.replyToBotId === botInfo.id;
      if (!mentioned && !repliedToBot) {
        return { advanceCursor: true };
      }
      if (update.senderId !== binding.ownerExternalUserId) {
        void this.sendText(
          channelId,
          update.chatId,
          'Only the paired owner can trigger this Bot in this group.',
          { botToken, replyToMessageId: update.messageId },
        );
        return { advanceCursor: true };
      }
      content = stripBotMention(update.text, botInfo?.username);
    } else if (update.senderId !== binding.ownerExternalUserId) {
      return { advanceCursor: true };
    }

    if (!content) {
      return { advanceCursor: true };
    }

    const clientMessageId = computeChannelClientMessageId(
      channelId,
      update.chatId,
      update.messageId,
    );

    try {
      const result = await this.options.orchestrator.startChatTurn({
        userId: binding.userId,
        sessionId: binding.targetId,
        content,
        clientMessageId,
        rejectIfPending: true,
        onRunClaimed: (runId) => {
          this.runOrigins.set(runId, {
            kind: 'im',
            bindingId: binding.id,
            sessionId: binding.targetId,
          });
        },
      });
      if (result.queued) {
        void this.sendText(
          channelId,
          update.chatId,
          'Queued — I will respond as soon as the current turn finishes.',
          { botToken, replyToMessageId: update.messageId },
        );
      }
      return { advanceCursor: true };
    } catch (err) {
      if (err instanceof SessionBusyError) {
        void this.sendText(
          channelId,
          update.chatId,
          'Still busy with an earlier message and a queued turn. Please wait and resend shortly.',
          { botToken, replyToMessageId: update.messageId },
        );
        return { advanceCursor: true };
      }
      if (err instanceof SessionNotFoundError) {
        void this.sendText(
          channelId,
          update.chatId,
          'The paired Bot or Group is no longer available. Please re-pair this chat.',
          { botToken, replyToMessageId: update.messageId },
        );
        return { advanceCursor: true };
      }
      this.options.logger?.error(
        { err, channelId, chatId: update.chatId, updateId: update.updateId },
        'Unexpected error dispatching inbound channel message',
      );
      return { advanceCursor: false };
    }
  }

  private async handlePairingCommand(
    channelId: string,
    botToken: string,
    update: TelegramMessageUpdate,
    code: string,
  ): Promise<void> {
    try {
      const binding =
        await this.options.repository.channels.consumePairingCodeAndUpsertBinding({
          channelId,
          code,
          externalChatId: update.chatId,
          externalChatType: update.chatType,
          externalChatTitle: update.chatTitle,
          senderId: update.senderId,
        });
      await broadcastUserChannels(
        this.options.repository,
        this.options.registry,
        binding.userId,
      );
      const targetLabel =
        binding.targetType === 'group' ? 'Group' : 'Bot';
      void this.sendText(
        channelId,
        update.chatId,
        `Paired this chat with your ${targetLabel}. You can now send messages here.`,
        { botToken, replyToMessageId: update.messageId },
      );
    } catch (err) {
      const message =
        err instanceof PairingCodeInvalidError
          ? `Pairing failed: ${err.message}`
          : 'Pairing failed due to an unexpected error. Please generate a new code and try again.';
      void this.sendText(channelId, update.chatId, message, {
        botToken,
        replyToMessageId: update.messageId,
      });
    }
  }

  handleWsEvent(userId: string, frame: WsEventFrame): void {
    try {
      this.approvalHook?.handleEvent?.(userId, frame);
    } catch (err) {
      this.options.logger?.warn({ err, userId }, 'Channel approval hook failed');
    }

    const payload = frame.payload as Record<string, unknown> | null;
    if (!payload || typeof payload !== 'object') return;

    switch (frame.event) {
      case 'chat.run.started': {
        const runId = typeof payload['runId'] === 'string' ? payload['runId'] : null;
        const sessionId =
          typeof payload['sessionId'] === 'string' ? payload['sessionId'] : undefined;
        if (!runId) return;
        const existing = this.runOrigins.get(runId);
        if (existing) {
          this.runOrigins.set(runId, { ...existing, sessionId });
          return;
        }
        const userMessage = payload['userMessage'] as Partial<ChatMessageDto> | undefined;
        const isRoutine = Boolean(userMessage?.routineMeta);
        this.runOrigins.set(runId, {
          kind: isRoutine ? 'routine' : 'client',
          sessionId,
        });
        return;
      }

      case 'chat.relay.step': {
        const runId = typeof payload['runId'] === 'string' ? payload['runId'] : null;
        const sessionId =
          typeof payload['sessionId'] === 'string' ? payload['sessionId'] : null;
        const completedMessage = payload['completedMessage'] as ChatMessageDto | undefined;
        if (!runId || !sessionId || !completedMessage) return;
        void this.deliverRunMessage(userId, sessionId, runId, completedMessage, {
          isRelayStep: true,
        });
        return;
      }

      case 'chat.run.completed': {
        const runId = typeof payload['runId'] === 'string' ? payload['runId'] : null;
        const sessionId =
          typeof payload['sessionId'] === 'string' ? payload['sessionId'] : null;
        const message = payload['message'] as ChatMessageDto | undefined;
        if (!runId || !sessionId || !message) return;
        const origin = this.runOrigins.get(runId);
        this.runOrigins.delete(runId);
        void this.deliverRunMessage(userId, sessionId, runId, message, {
          origin,
          isRelayStep: false,
        });
        return;
      }

      case 'chat.run.cancelled': {
        const runId = typeof payload['runId'] === 'string' ? payload['runId'] : null;
        const sessionId =
          typeof payload['sessionId'] === 'string' ? payload['sessionId'] : null;
        const message = payload['message'] as ChatMessageDto | undefined;
        if (!runId || !sessionId) return;
        const origin = this.runOrigins.get(runId);
        this.runOrigins.delete(runId);
        const partial = message ? extractMessageText(message) : '';
        const text = partial ? `${partial}\n\n[Stopped]` : '[Stopped]';
        void this.deliverText(userId, sessionId, text, origin);
        return;
      }

      case 'chat.run.failed': {
        const runId = typeof payload['runId'] === 'string' ? payload['runId'] : null;
        const sessionId =
          typeof payload['sessionId'] === 'string' ? payload['sessionId'] : null;
        const errObj = payload['error'] as { message?: unknown } | undefined;
        if (!runId || !sessionId) return;
        const origin = this.runOrigins.get(runId);
        this.runOrigins.delete(runId);
        const errMsg =
          typeof errObj?.message === 'string' && errObj.message.trim().length > 0
            ? errObj.message.trim()
            : 'Run failed.';
        void this.deliverText(userId, sessionId, `Error: ${errMsg}`, origin);
        return;
      }

      case 'routines.notice.posted': {
        const sessionId =
          typeof payload['sessionId'] === 'string' ? payload['sessionId'] : null;
        const message = payload['message'] as ChatMessageDto | undefined;
        if (!sessionId || !message) return;
        const text =
          extractMessageText(message) ||
          buildEmptyTextFallback(this.options.publicBaseUrl);
        void this.deliverText(userId, sessionId, text, { kind: 'routine' });
        return;
      }

      default:
        return;
    }
  }

  private async deliverRunMessage(
    userId: string,
    sessionId: string,
    runId: string,
    message: ChatMessageDto,
    opts: { origin?: RunOrigin; isRelayStep: boolean },
  ): Promise<void> {
    const origin = opts.origin ?? this.runOrigins.get(runId);
    const body =
      extractMessageText(message) ||
      buildEmptyTextFallback(this.options.publicBaseUrl);
    let text = body;
    if (opts.isRelayStep && message.senderBotId) {
      const bot = await this.options.repository.findBotByIdForUser(
        message.senderBotId,
        userId,
      );
      const label = bot?.name ?? message.senderBotId;
      text = `[${label}]\n${body}`;
    } else if (message.senderBotId) {
      const group = await this.options.repository.findGroupByIdForUser(
        sessionId,
        userId,
      );
      if (group) {
        const bot = await this.options.repository.findBotByIdForUser(
          message.senderBotId,
          userId,
        );
        const label = bot?.name ?? message.senderBotId;
        text = `[${label}]\n${body}`;
      }
    }
    await this.deliverText(userId, sessionId, text, origin);
  }

  private async deliverText(
    userId: string,
    sessionId: string,
    text: string,
    origin?: RunOrigin,
  ): Promise<void> {
    const bindings = await this.resolveEligibleBindings(
      userId,
      sessionId,
      origin,
    );
    for (const binding of bindings) {
      void this.sendText(binding.channelId, binding.externalChatId, text);
    }
  }

  private async resolveEligibleBindings(
    userId: string,
    sessionId: string,
    origin?: RunOrigin,
  ): Promise<ChannelBindingDto[]> {
    const allBindings =
      await this.options.repository.channels.listBindingsByUserId(userId);
    const targeting = allBindings.filter((b) => b.targetId === sessionId);
    if (targeting.length === 0) return [];
    if (origin?.kind === 'im') {
      return targeting.filter((b) => b.id === origin.bindingId);
    }
    if (origin?.kind === 'routine') {
      return targeting;
    }
    return targeting.filter((b) => b.notifyProactive);
  }

  private async resolveBotToken(channelId: string): Promise<string | null> {
    const record = await this.options.repository.channels.findChannelById(channelId);
    if (!record || !record.enabled || record.deletedAt !== null) return null;
    const creds = decryptChannelCredentials(
      record.encryptedCredentials,
      this.options.encryptionKey,
    );
    return creds?.botToken ?? null;
  }
}
