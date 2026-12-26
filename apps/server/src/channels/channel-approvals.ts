import {
  ExecutionApprovalCategorySchema,
  isSessionExemptibleApprovalCategory,
  type ChannelBindingDto,
  type ExecutionApprovalCategory,
  type ExecutionApprovalDecision,
  type ExecutionApprovalOutcome,
  type ExternalChannelDto,
  type WsEventFrame,
} from '@bots/protocol';
import type { FastifyBaseLogger } from 'fastify';
import {
  sanitizeApprovalSummaryText,
  type ApprovalCoordinator,
} from '../execution/approval-coordinator.js';
import { decryptChannelCredentials } from '../repositories/channel-types.js';
import type { BotsRepository } from '../repositories/types.js';
import type {
  ChannelApprovalHook,
  ChannelBridge,
} from './channel-bridge.js';
import type {
  TelegramCallbackQueryUpdate,
  TelegramClient,
} from './telegram-client.js';

const MAX_ACTIVE_APPROVALS = 1_000;
const MAX_SETTLED_OUTCOMES = 2_000;
const MAX_SEEN_CALLBACK_IDS = 2_000;
const CALLBACK_DATA_RE = /^ap:(1|s|d):(.+)$/;
const EMPTY_INLINE_KEYBOARD = { inline_keyboard: [] };

const DECISION_TO_CODE: Record<ExecutionApprovalDecision, '1' | 's' | 'd'> = {
  allow_once: '1',
  allow_for_session: 's',
  deny: 'd',
};

const CODE_TO_DECISION: Record<'1' | 's' | 'd', ExecutionApprovalDecision> = {
  '1': 'allow_once',
  s: 'allow_for_session',
  d: 'deny',
};

const OUTCOME_LABEL: Record<ExecutionApprovalOutcome, string> = {
  allow_once: 'Approved once',
  allow_for_session: 'Approved for thread',
  deny: 'Denied',
  timed_out: 'Timed out',
  cancelled: 'Cancelled',
};

const ALREADY_SETTLED_LABEL: Record<ExecutionApprovalOutcome, string> = {
  allow_once: 'Already approved',
  allow_for_session: 'Already approved',
  deny: 'Already denied',
  timed_out: 'Approval timed out',
  cancelled: 'Approval cancelled',
};

export interface ApprovalCardDelivery {
  readonly bindingId: string;
  readonly channelId: string;
  readonly externalChatId: string;
  readonly externalMessageId: string;
  readonly ownerExternalUserId: string;
}

export interface TrackedApproval {
  readonly approvalId: string;
  readonly userId: string;
  readonly sessionId: string;
  readonly runId: string;
  readonly category: ExecutionApprovalCategory;
  readonly toolName: string;
  readonly machineLabel: string;
  readonly summary: string;
  readonly expiresAt: string;
  readonly deliveries: Map<string, ApprovalCardDelivery>;
}

export interface ChannelApprovalsOptions {
  readonly repository: BotsRepository;
  readonly bridge: ChannelBridge;
  readonly approvalCoordinator: ApprovalCoordinator;
  readonly encryptionKey: Buffer;
  readonly telegramClient: TelegramClient;
  readonly logger?: FastifyBaseLogger;
  readonly now?: () => number;
}

export function encodeApprovalCallbackData(
  approvalId: string,
  decision: ExecutionApprovalDecision,
): string {
  const payload = `ap:${DECISION_TO_CODE[decision]}:${approvalId}`;
  if (Buffer.byteLength(payload, 'utf8') > 64) {
    throw new Error(`Approval callback_data exceeds Telegram 64-byte limit: ${payload.length}`);
  }
  return payload;
}

export function parseApprovalCallbackData(
  data: string,
): { decision: ExecutionApprovalDecision; approvalId: string } | null {
  const match = CALLBACK_DATA_RE.exec(data);
  if (!match?.[2]) return null;
  return { decision: CODE_TO_DECISION[match[1] as '1' | 's' | 'd'], approvalId: match[2] };
}

function buildApprovalKeyboard(
  approvalId: string,
  category: ExecutionApprovalCategory,
) {
  const isRunBudget = category === 'run_budget';
  const allowOnce = {
    text: isRunBudget ? 'Continue' : 'Allow once',
    callback_data: encodeApprovalCallbackData(approvalId, 'allow_once'),
  };
  const allowRow = isSessionExemptibleApprovalCategory(category)
    ? [
        allowOnce,
        {
          text: 'Allow for thread',
          callback_data: encodeApprovalCallbackData(approvalId, 'allow_for_session'),
        },
      ]
    : [allowOnce];
  return {
    inline_keyboard: [
      allowRow,
      [{ text: isRunBudget ? 'Stop run' : 'Deny', callback_data: encodeApprovalCallbackData(approvalId, 'deny') }],
    ],
  };
}

function formatExpiry(expiresAt: string): string {
  const ms = Date.parse(expiresAt);
  return Number.isFinite(ms)
    ? new Date(ms).toISOString().replace('T', ' ').replace(/\.\d+Z$/, ' UTC')
    : expiresAt;
}

function formatApprovalCardText(
  tracked: Pick<TrackedApproval, 'category' | 'machineLabel' | 'toolName' | 'summary' | 'expiresAt'>,
  statusLine?: string,
): string {
  const header =
    tracked.category === 'run_budget'
      ? statusLine
        ? `Run Budget Pause — ${statusLine}`
        : 'Run Budget Pause'
      : statusLine
        ? `Execution Approval — ${statusLine}`
        : 'Execution Approval Required';
  const lines = [
    header,
    `Machine: ${tracked.machineLabel}`,
    `Tool: ${tracked.toolName}`,
    `Action: ${tracked.summary}`,
  ];
  if (!statusLine) lines.push(`Expires: ${formatExpiry(tracked.expiresAt)}`);
  return lines.join('\n');
}

function boundedSet<K, V>(map: Map<K, V>, key: K, value: V, max: number): void {
  map.delete(key);
  map.set(key, value);
  while (map.size > max) {
    const oldest = map.keys().next().value;
    if (oldest === undefined) break;
    map.delete(oldest);
  }
}

export class ChannelApprovals implements ChannelApprovalHook {
  private readonly activeApprovals = new Map<string, TrackedApproval>();
  private readonly settledOutcomes = new Map<string, ExecutionApprovalOutcome>();
  private readonly seenCallbackIds = new Set<string>();
  private readonly now: () => number;

  constructor(private readonly options: ChannelApprovalsOptions) {
    this.now = options.now ?? (() => Date.now());
  }

  get activeCount(): number {
    return this.activeApprovals.size;
  }

  getTracked(approvalId: string): TrackedApproval | undefined {
    return this.activeApprovals.get(approvalId);
  }

  handleEvent(userId: string, frame: WsEventFrame): void {
    const payload = frame.payload as Record<string, unknown> | null;
    if (!payload || typeof payload !== 'object') return;

    if (frame.event === 'chat.tool.approval.requested') {
      this.onApprovalRequested(userId, payload);
      return;
    }
    if (frame.event === 'chat.tool.approval.resolved') {
      this.onApprovalResolved(payload);
      return;
    }
    if (frame.event === 'channels.updated') {
      const channels = payload['channels'];
      if (Array.isArray(channels)) {
        void this.reconcileActiveChannels(
          userId,
          channels as ExternalChannelDto[],
        );
      }
    }
  }

  private onApprovalRequested(
    userId: string,
    payload: Record<string, unknown>,
  ): void {
    const approvalId =
      typeof payload['approvalId'] === 'string' ? payload['approvalId'] : null;
    const sessionId =
      typeof payload['sessionId'] === 'string' ? payload['sessionId'] : null;
    const runId =
      typeof payload['runId'] === 'string' ? payload['runId'] : null;
    if (!approvalId || !sessionId || !runId) return;

    const parsedCat = ExecutionApprovalCategorySchema.safeParse(payload['category']);
    const category: ExecutionApprovalCategory = parsedCat.success ? parsedCat.data : 'shell';
    const toolName = typeof payload['toolName'] === 'string' ? payload['toolName'] : 'tool';
    const machineLabel =
      typeof payload['machineLabel'] === 'string' ? payload['machineLabel'] : 'Execution Target';
    const rawSummary = typeof payload['summary'] === 'string' ? payload['summary'] : toolName;
    const summary = sanitizeApprovalSummaryText(rawSummary);
    const expiresAt =
      typeof payload['expiresAt'] === 'string'
        ? payload['expiresAt']
        : new Date(this.now() + 5 * 60_000).toISOString();

    const tracked: TrackedApproval = {
      approvalId,
      userId,
      sessionId,
      runId,
      category,
      toolName,
      machineLabel,
      summary,
      expiresAt,
      deliveries: new Map(),
    };
    boundedSet(this.activeApprovals, approvalId, tracked, MAX_ACTIVE_APPROVALS);
    void this.deliverApprovalCards(tracked);
  }

  private async deliverApprovalCards(tracked: TrackedApproval): Promise<void> {
    const channels = await this.options.repository.channels.listChannelsByUserId(
      tracked.userId,
    );
    const targets: ChannelBindingDto[] = [];
    for (const channel of channels) {
      if (!channel.enabled) continue;
      for (const binding of channel.bindings) {
        if (binding.targetId === tracked.sessionId) {
          targets.push(binding);
        }
      }
    }
    if (targets.length === 0) return;

    const text = formatApprovalCardText(tracked);
    const replyMarkup = buildApprovalKeyboard(
      tracked.approvalId,
      tracked.category,
    );

    for (const binding of targets) {
      void this.options.bridge.enqueueSend(
        binding.channelId,
        binding.externalChatId,
        async () => {
          const token = await this.resolveBotToken(binding.channelId, true);
          if (!token) return;
          const sent = await this.options.telegramClient.sendMessage(token, {
            chatId: binding.externalChatId,
            text,
            replyMarkup,
          });
          const messageId = sent[sent.length - 1]?.messageId;
          if (!messageId) return;

          if (this.activeApprovals.get(tracked.approvalId) !== tracked) {
            const outcome = this.settledOutcomes.get(tracked.approvalId);
            const label = outcome ? OUTCOME_LABEL[outcome] : 'No longer active';
            await this.editCardSilently(
              token,
              binding.externalChatId,
              messageId,
              formatApprovalCardText(tracked, label),
            );
            return;
          }

          tracked.deliveries.set(binding.id, {
            bindingId: binding.id,
            channelId: binding.channelId,
            externalChatId: binding.externalChatId,
            externalMessageId: messageId,
            ownerExternalUserId: binding.ownerExternalUserId,
          });
        },
      );
    }
  }

  private onApprovalResolved(payload: Record<string, unknown>): void {
    const approvalId =
      typeof payload['approvalId'] === 'string' ? payload['approvalId'] : null;
    const outcome = payload['outcome'] as ExecutionApprovalOutcome | undefined;
    if (!approvalId || !outcome || !(outcome in OUTCOME_LABEL)) return;

    boundedSet(this.settledOutcomes, approvalId, outcome, MAX_SETTLED_OUTCOMES);
    const tracked = this.activeApprovals.get(approvalId);
    if (!tracked) return;
    this.activeApprovals.delete(approvalId);

    const statusText = formatApprovalCardText(tracked, OUTCOME_LABEL[outcome]);
    for (const delivery of tracked.deliveries.values()) {
      void this.options.bridge.enqueueSend(
        delivery.channelId,
        delivery.externalChatId,
        async () => {
          const token = await this.resolveBotToken(delivery.channelId, false);
          if (!token) return;
          await this.editCardSilently(
            token,
            delivery.externalChatId,
            delivery.externalMessageId,
            statusText,
          );
        },
      );
    }
  }

  async handleCallbackQuery(ctx: {
    channelId: string;
    userId: string;
    botToken: string;
    update: TelegramCallbackQueryUpdate;
  }): Promise<void> {
    const { channelId, botToken, update } = ctx;
    const parsed = parseApprovalCallbackData(update.data);
    if (!parsed) {
      await this.answerSilently(botToken, update.callbackQueryId, 'Unsupported action');
      return;
    }

    if (this.seenCallbackIds.has(update.callbackQueryId)) {
      await this.answerSilently(botToken, update.callbackQueryId, 'Duplicate callback — already handled');
      if (!this.activeApprovals.has(parsed.approvalId)) {
        const outcome = this.settledOutcomes.get(parsed.approvalId);
        await this.editCardSilently(
          botToken,
          update.chatId,
          update.messageId,
          `Execution Approval — ${outcome ? OUTCOME_LABEL[outcome] : 'Expired'}`,
        );
      }
      return;
    }
    this.recordSeenCallbackId(update.callbackQueryId);

    const tracked = this.activeApprovals.get(parsed.approvalId);
    if (!tracked) {
      const outcome = this.settledOutcomes.get(parsed.approvalId);
      await this.answerSilently(
        botToken,
        update.callbackQueryId,
        outcome ? ALREADY_SETTLED_LABEL[outcome] : 'Approval expired',
      );
      await this.editCardSilently(
        botToken,
        update.chatId,
        update.messageId,
        `Execution Approval — ${outcome ? OUTCOME_LABEL[outcome] : 'Expired'}`,
      );
      return;
    }

    const delivery = [...tracked.deliveries.values()].find(
      (candidate) => candidate.channelId === channelId && candidate.externalChatId === update.chatId,
    );
    if (!delivery) {
      await this.answerSilently(botToken, update.callbackQueryId, 'Approval is no longer active for this chat');
      await this.editCardSilently(botToken, update.chatId, update.messageId, formatApprovalCardText(tracked, 'Unavailable'));
      return;
    }

    if (update.senderId !== delivery.ownerExternalUserId) {
      await this.answerSilently(botToken, update.callbackQueryId, 'Only the paired owner can approve or deny this action.', true);
      return;
    }

    if (this.now() >= Date.parse(tracked.expiresAt)) {
      await this.answerSilently(botToken, update.callbackQueryId, 'Approval timed out');
      await this.editCardSilently(botToken, update.chatId, update.messageId, formatApprovalCardText(tracked, 'Timed out'));
      return;
    }

    if (!isSessionExemptibleApprovalCategory(tracked.category) && parsed.decision === 'allow_for_session') {
      await this.answerSilently(botToken, update.callbackQueryId, 'Session-wide approval is not supported for this action.', true);
      return;
    }

    const result = this.options.approvalCoordinator.resolveApproval({
      userId: tracked.userId,
      sessionId: tracked.sessionId,
      runId: tracked.runId,
      approvalId: parsed.approvalId,
      decision: parsed.decision,
    });

    if (result.resolved) {
      const outcomeLabel = result.outcome
        ? OUTCOME_LABEL[result.outcome]
        : 'Recorded';
      await this.answerSilently(botToken, update.callbackQueryId, outcomeLabel);
      return;
    }

    const answerText = result.outcome
      ? ALREADY_SETTLED_LABEL[result.outcome]
      : 'Approval expired';
    const cardLabel = result.outcome ? OUTCOME_LABEL[result.outcome] : 'Expired';
    await this.answerSilently(botToken, update.callbackQueryId, answerText);
    await this.editCardSilently(
      botToken,
      update.chatId,
      update.messageId,
      formatApprovalCardText(tracked, cardLabel),
    );
  }

  async onBindingsRemoved(
    removedBindings: readonly ChannelBindingDto[],
    options?: { readonly botToken?: string },
  ): Promise<void> {
    if (removedBindings.length === 0) return;
    const bindingIds = new Set(removedBindings.map((b) => b.id));
    await this.stripDeliveries(
      (delivery) => bindingIds.has(delivery.bindingId),
      'Unavailable',
      options?.botToken,
    );
  }

  async onChannelDisabled(
    channelId: string,
    options?: { readonly botToken?: string },
  ): Promise<void> {
    await this.stripDeliveries(
      (delivery) => delivery.channelId === channelId,
      'Channel disabled',
      options?.botToken,
    );
  }

  private async reconcileActiveChannels(
    userId: string,
    channels: readonly ExternalChannelDto[],
  ): Promise<void> {
    const activeBindingIds = new Set<string>();
    for (const channel of channels) {
      if (!channel.enabled) continue;
      for (const binding of channel.bindings) {
        activeBindingIds.add(binding.id);
      }
    }
    await this.stripDeliveries(
      (delivery, tracked) =>
        tracked.userId === userId && !activeBindingIds.has(delivery.bindingId),
      'Unavailable',
    );
  }

  private async stripDeliveries(
    predicate: (delivery: ApprovalCardDelivery, tracked: TrackedApproval) => boolean,
    reasonLabel: string,
    botTokenOverride?: string,
  ): Promise<void> {
    const toStrip: Array<{
      tracked: TrackedApproval;
      delivery: ApprovalCardDelivery;
    }> = [];
    for (const tracked of this.activeApprovals.values()) {
      for (const delivery of [...tracked.deliveries.values()]) {
        if (predicate(delivery, tracked)) {
          tracked.deliveries.delete(delivery.bindingId);
          toStrip.push({ tracked, delivery });
        }
      }
    }
    if (toStrip.length === 0) return;

    await Promise.all(
      toStrip.map(({ tracked, delivery }) =>
        this.options.bridge.enqueueSend(
          delivery.channelId,
          delivery.externalChatId,
          async () => {
            const token =
              botTokenOverride ??
              (await this.resolveBotToken(delivery.channelId, false));
            if (!token) return;
            await this.editCardSilently(
              token,
              delivery.externalChatId,
              delivery.externalMessageId,
              formatApprovalCardText(tracked, reasonLabel),
            );
          },
        ),
      ),
    );
  }

  private recordSeenCallbackId(id: string): void {
    this.seenCallbackIds.add(id);
    while (this.seenCallbackIds.size > MAX_SEEN_CALLBACK_IDS) {
      const oldest = this.seenCallbackIds.values().next().value;
      if (oldest === undefined) break;
      this.seenCallbackIds.delete(oldest);
    }
  }

  private async resolveBotToken(
    channelId: string,
    requireEnabled: boolean,
  ): Promise<string | null> {
    const record = await this.options.repository.channels.findChannelById(channelId);
    if (!record || record.deletedAt !== null) return null;
    if (requireEnabled && !record.enabled) return null;
    const creds = decryptChannelCredentials(
      record.encryptedCredentials,
      this.options.encryptionKey,
    );
    return creds?.botToken ?? null;
  }

  private async answerSilently(
    botToken: string,
    callbackQueryId: string,
    text: string,
    showAlert = false,
  ): Promise<void> {
    try {
      await this.options.telegramClient.answerCallbackQuery(botToken, {
        callbackQueryId,
        text,
        ...(showAlert ? { showAlert: true } : {}),
      });
    } catch (err) {
      this.options.logger?.warn(
        { err, callbackQueryId },
        'Failed to answer Telegram callback query',
      );
    }
  }

  private async editCardSilently(
    botToken: string,
    chatId: string,
    messageId: string,
    text: string,
  ): Promise<void> {
    try {
      await this.options.telegramClient.editMessageText(botToken, {
        chatId,
        messageId,
        text,
        replyMarkup: EMPTY_INLINE_KEYBOARD,
      });
    } catch (err) {
      this.options.logger?.warn(
        { err, chatId, messageId },
        'Failed to edit Telegram approval card',
      );
    }
  }
}
