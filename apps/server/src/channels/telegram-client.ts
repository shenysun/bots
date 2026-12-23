import type { ChannelExternalChatType } from '@bots/protocol';

export const TELEGRAM_API_BASE_URL = 'https://api.telegram.org';
export const TELEGRAM_MAX_MESSAGE_LENGTH = 4000;

export interface TelegramBotInfo {
  readonly id: number;
  readonly username?: string;
  readonly firstName: string;
}

export interface TelegramMessageEntity {
  readonly type: string;
  readonly offset: number;
  readonly length: number;
}

export interface TelegramMessageUpdate {
  readonly kind: 'message';
  readonly updateId: number;
  readonly chatId: string;
  readonly chatType: ChannelExternalChatType;
  readonly chatTitle: string | null;
  readonly senderId: string;
  readonly senderUsername?: string;
  readonly messageId: string;
  readonly text: string;
  readonly replyToBotId?: number;
  readonly entities: readonly TelegramMessageEntity[];
}

export interface TelegramCallbackQueryUpdate {
  readonly kind: 'callback_query';
  readonly updateId: number;
  readonly callbackQueryId: string;
  readonly chatId: string;
  readonly chatType: ChannelExternalChatType;
  readonly messageId: string;
  readonly senderId: string;
  readonly data: string;
}

export interface TelegramIgnoredUpdate {
  readonly kind: 'ignored';
  readonly updateId: number;
}

export type TelegramParsedUpdate =
  | TelegramMessageUpdate
  | TelegramCallbackQueryUpdate
  | TelegramIgnoredUpdate;

export class TelegramApiError extends Error {
  readonly status: number;
  readonly errorCode?: number;
  readonly description: string;
  readonly retryAfterSec?: number;
  readonly isConflict: boolean;
  readonly isUnauthorized: boolean;

  constructor(params: {
    status: number;
    errorCode?: number;
    description: string;
    retryAfterSec?: number;
  }) {
    super(
      params.errorCode !== undefined
        ? `Telegram API error ${params.errorCode}: ${params.description}`
        : `Telegram API HTTP ${params.status}: ${params.description}`,
    );
    this.name = 'TelegramApiError';
    this.status = params.status;
    this.errorCode = params.errorCode;
    this.description = params.description;
    this.retryAfterSec = params.retryAfterSec;
    this.isConflict = params.status === 409 || params.errorCode === 409;
    this.isUnauthorized = params.status === 401 || params.errorCode === 401;
  }
}

export function computeTelegramBackoffMs(
  attempt: number,
  baseMs = 1_000,
  maxMs = 30_000,
  retryAfterSec?: number,
): number {
  if (typeof retryAfterSec === 'number' && Number.isFinite(retryAfterSec) && retryAfterSec > 0) {
    return Math.ceil(retryAfterSec * 1_000);
  }
  const safeAttempt = Math.max(0, Math.floor(attempt));
  return Math.min(maxMs, baseMs * 2 ** safeAttempt);
}

/**
 * Splits text into chunks strictly <= `maxLen` UTF-16 code units without
 * slicing inside a surrogate pair (keeping multi-byte emojis intact).
 */
export function splitTelegramText(
  text: string,
  maxLen = TELEGRAM_MAX_MESSAGE_LENGTH,
): string[] {
  if (!text) return [];
  const limit = Math.max(2, Math.floor(maxLen));
  if (text.length <= limit) return [text];

  const chunks: string[] = [];
  let offset = 0;
  while (offset < text.length) {
    if (offset + limit >= text.length) {
      chunks.push(text.slice(offset));
      break;
    }
    let end = offset + limit;
    const minBreak = offset + Math.floor(limit * 0.5);
    const slice = text.slice(offset, end);
    const doubleNl = slice.lastIndexOf('\n\n');
    const singleNl = slice.lastIndexOf('\n');
    const space = slice.lastIndexOf(' ');
    if (offset + doubleNl + 2 > minBreak && doubleNl >= 0) {
      end = offset + doubleNl + 2;
    } else if (offset + singleNl + 1 > minBreak && singleNl >= 0) {
      end = offset + singleNl + 1;
    } else if (offset + space + 1 > minBreak && space >= 0) {
      end = offset + space + 1;
    } else {
      // Avoid splitting a UTF-16 surrogate pair across chunk boundaries.
      const prev = text.charCodeAt(end - 1);
      const curr = text.charCodeAt(end);
      if (prev >= 0xd800 && prev <= 0xdbff && curr >= 0xdc00 && curr <= 0xdfff) {
        end -= 1;
      }
    }
    if (end <= offset) {
      end = Math.min(text.length, offset + limit);
    }
    chunks.push(text.slice(offset, end));
    offset = end;
  }
  return chunks;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function mapChatType(rawType: unknown): ChannelExternalChatType | null {
  if (rawType === 'private') return 'dm';
  if (rawType === 'group' || rawType === 'supergroup') return 'group';
  return null;
}

function parseFiniteId(value: unknown): string | null {
  if (typeof value === 'number' && Number.isFinite(value)) return String(value);
  if (typeof value === 'string' && value.trim().length > 0) return value.trim();
  return null;
}

export function extractTelegramUpdateId(raw: unknown): number | null {
  if (!isRecord(raw)) return null;
  const updateId = raw['update_id'];
  if (typeof updateId !== 'number' || !Number.isInteger(updateId)) {
    return null;
  }
  return updateId;
}

export function parseTelegramUpdate(raw: unknown): TelegramParsedUpdate | null {
  const updateId = extractTelegramUpdateId(raw);
  if (updateId === null || !isRecord(raw)) return null;

  const callbackRaw = raw['callback_query'];
  if (isRecord(callbackRaw)) {
    const callbackQueryId = parseFiniteId(callbackRaw['id']);
    const fromRaw = isRecord(callbackRaw['from']) ? callbackRaw['from'] : null;
    const senderId = fromRaw ? parseFiniteId(fromRaw['id']) : null;
    const data = typeof callbackRaw['data'] === 'string' ? callbackRaw['data'] : null;
    const msgRaw = isRecord(callbackRaw['message']) ? callbackRaw['message'] : null;
    const chatRaw = msgRaw && isRecord(msgRaw['chat']) ? msgRaw['chat'] : null;
    const chatId = chatRaw ? parseFiniteId(chatRaw['id']) : null;
    const chatType = chatRaw ? mapChatType(chatRaw['type']) : null;
    const messageId = msgRaw ? parseFiniteId(msgRaw['message_id']) : null;
    if (callbackQueryId && senderId && data !== null && chatId && chatType && messageId) {
      return {
        kind: 'callback_query',
        updateId,
        callbackQueryId,
        chatId,
        chatType,
        messageId,
        senderId,
        data,
      };
    }
    return { kind: 'ignored', updateId };
  }

  const msgRaw = raw['message'];
  if (isRecord(msgRaw)) {
    const chatRaw = isRecord(msgRaw['chat']) ? msgRaw['chat'] : null;
    const fromRaw = isRecord(msgRaw['from']) ? msgRaw['from'] : null;
    const chatId = chatRaw ? parseFiniteId(chatRaw['id']) : null;
    const chatType = chatRaw ? mapChatType(chatRaw['type']) : null;
    const senderId = fromRaw ? parseFiniteId(fromRaw['id']) : null;
    const messageId = parseFiniteId(msgRaw['message_id']);
    const text = typeof msgRaw['text'] === 'string' ? msgRaw['text'] : null;
    if (!chatId || !chatType || !senderId || !messageId || text === null) {
      return { kind: 'ignored', updateId };
    }
    const chatTitle =
      chatRaw && typeof chatRaw['title'] === 'string' && chatRaw['title'].trim().length > 0
        ? chatRaw['title'].trim()
        : null;
    const senderUsername =
      fromRaw && typeof fromRaw['username'] === 'string' && fromRaw['username'].trim().length > 0
        ? fromRaw['username'].trim()
        : undefined;
    const replyRaw = isRecord(msgRaw['reply_to_message']) ? msgRaw['reply_to_message'] : null;
    const replyFrom = replyRaw && isRecord(replyRaw['from']) ? replyRaw['from'] : null;
    const replyToBotId =
      replyFrom && replyFrom['is_bot'] === true && typeof replyFrom['id'] === 'number'
        ? replyFrom['id']
        : undefined;
    const entitiesRaw = Array.isArray(msgRaw['entities']) ? msgRaw['entities'] : [];
    const entities: TelegramMessageEntity[] = [];
    for (const ent of entitiesRaw) {
      if (
        isRecord(ent) &&
        typeof ent['type'] === 'string' &&
        typeof ent['offset'] === 'number' &&
        typeof ent['length'] === 'number'
      ) {
        entities.push({
          type: ent['type'],
          offset: ent['offset'],
          length: ent['length'],
        });
      }
    }
    return {
      kind: 'message',
      updateId,
      chatId,
      chatType,
      chatTitle,
      senderId,
      ...(senderUsername ? { senderUsername } : {}),
      messageId,
      text,
      ...(replyToBotId !== undefined ? { replyToBotId } : {}),
      entities,
    };
  }

  return { kind: 'ignored', updateId };
}

export interface TelegramClientOptions {
  readonly fetchFn?: typeof globalThis.fetch;
  readonly apiBaseUrl?: string;
}

export interface GetUpdatesParams {
  readonly offset?: number;
  readonly timeoutSec?: number;
  readonly allowedUpdates?: readonly string[];
}

export interface SendMessageParams {
  readonly chatId: string;
  readonly text: string;
  readonly replyToMessageId?: string;
  readonly replyMarkup?: unknown;
}

export interface EditMessageTextParams {
  readonly chatId: string;
  readonly messageId: string;
  readonly text: string;
  readonly replyMarkup?: unknown;
}

export interface AnswerCallbackQueryParams {
  readonly callbackQueryId: string;
  readonly text?: string;
  readonly showAlert?: boolean;
}

export class TelegramClient {
  private readonly fetchFn: typeof globalThis.fetch;
  private readonly apiBaseUrl: string;

  constructor(options: TelegramClientOptions = {}) {
    this.fetchFn = options.fetchFn ?? globalThis.fetch;
    this.apiBaseUrl = (options.apiBaseUrl ?? TELEGRAM_API_BASE_URL).replace(/\/+$/, '');
  }

  async getMe(token: string, signal?: AbortSignal): Promise<TelegramBotInfo> {
    const result = await this.request<Record<string, unknown>>(token, 'getMe', {}, signal);
    const id = typeof result['id'] === 'number' ? result['id'] : null;
    const firstName =
      typeof result['first_name'] === 'string' && result['first_name'].trim().length > 0
        ? result['first_name'].trim()
        : 'Telegram Bot';
    if (id === null) {
      throw new TelegramApiError({
        status: 502,
        description: 'Invalid getMe response: missing bot id',
      });
    }
    const username =
      typeof result['username'] === 'string' && result['username'].trim().length > 0
        ? result['username'].trim()
        : undefined;
    return { id, firstName, ...(username ? { username } : {}) };
  }

  async getUpdates(
    token: string,
    params: GetUpdatesParams,
    signal?: AbortSignal,
  ): Promise<unknown[]> {
    const body: Record<string, unknown> = {
      timeout: params.timeoutSec ?? 25,
      allowed_updates: params.allowedUpdates ?? ['message', 'callback_query'],
    };
    if (params.offset !== undefined) {
      body['offset'] = params.offset;
    }
    const result = await this.request<unknown>(token, 'getUpdates', body, signal);
    if (!Array.isArray(result)) {
      return [];
    }
    return result;
  }

  async sendMessage(
    token: string,
    params: SendMessageParams,
    signal?: AbortSignal,
  ): Promise<Array<{ messageId: string }>> {
    const chunks = splitTelegramText(params.text, TELEGRAM_MAX_MESSAGE_LENGTH);
    if (chunks.length === 0) return [];

    const sent: Array<{ messageId: string }> = [];
    const parsedReplyId =
      params.replyToMessageId !== undefined && /^\d+$/.test(params.replyToMessageId)
        ? Number(params.replyToMessageId)
        : undefined;

    for (let i = 0; i < chunks.length; i++) {
      const isFirst = i === 0;
      const isLast = i === chunks.length - 1;
      const body: Record<string, unknown> = {
        chat_id: params.chatId,
        text: chunks[i],
      };
      if (isFirst && parsedReplyId !== undefined) {
        body['reply_to_message_id'] = parsedReplyId;
      }
      if (isLast && params.replyMarkup !== undefined) {
        body['reply_markup'] = params.replyMarkup;
      }
      const res = await this.request<Record<string, unknown>>(
        token,
        'sendMessage',
        body,
        signal,
      );
      const messageId = parseFiniteId(res?.['message_id']) ?? '';
      sent.push({ messageId });
    }
    return sent;
  }

  async editMessageText(
    token: string,
    params: EditMessageTextParams,
    signal?: AbortSignal,
  ): Promise<void> {
    const parsedMessageId = /^\d+$/.test(params.messageId)
      ? Number(params.messageId)
      : params.messageId;
    const body: Record<string, unknown> = {
      chat_id: params.chatId,
      message_id: parsedMessageId,
      text: params.text.slice(0, TELEGRAM_MAX_MESSAGE_LENGTH),
    };
    if (params.replyMarkup !== undefined) {
      body['reply_markup'] = params.replyMarkup;
    }
    await this.request<unknown>(token, 'editMessageText', body, signal);
  }

  async answerCallbackQuery(
    token: string,
    params: AnswerCallbackQueryParams,
    signal?: AbortSignal,
  ): Promise<void> {
    const body: Record<string, unknown> = {
      callback_query_id: params.callbackQueryId,
    };
    if (params.text !== undefined) {
      body['text'] = params.text.slice(0, 200);
    }
    if (params.showAlert !== undefined) {
      body['show_alert'] = params.showAlert;
    }
    await this.request<unknown>(token, 'answerCallbackQuery', body, signal);
  }

  private async request<T>(
    token: string,
    method: string,
    body: Record<string, unknown>,
    signal?: AbortSignal,
  ): Promise<T> {
    const url = `${this.apiBaseUrl}/bot${token}/${method}`;
    const response = await this.fetchFn(url, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify(body),
      signal,
    });
    const text = await response.text();
    let payload: unknown = null;
    try {
      payload = text ? JSON.parse(text) : null;
    } catch {
      throw new TelegramApiError({
        status: response.status,
        description: text.slice(0, 200) || `HTTP ${response.status}`,
      });
    }
    if (!response.ok || !isRecord(payload) || payload['ok'] !== true) {
      const errorCode =
        isRecord(payload) && typeof payload['error_code'] === 'number'
          ? payload['error_code']
          : undefined;
      const description =
        isRecord(payload) && typeof payload['description'] === 'string'
          ? payload['description']
          : `HTTP ${response.status}`;
      const params =
        isRecord(payload) && isRecord(payload['parameters'])
          ? payload['parameters']
          : undefined;
      const retryAfterSec =
        params && typeof params['retry_after'] === 'number'
          ? params['retry_after']
          : undefined;
      throw new TelegramApiError({
        status: response.status,
        errorCode,
        description,
        retryAfterSec,
      });
    }
    return payload['result'] as T;
  }
}
