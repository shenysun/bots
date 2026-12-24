import type { WsEventFrame, WsResFrame } from '@bots/protocol';
import { WebSocket } from 'ws';
import { waitFor } from './async.js';
import type { ChatRig } from './chat-rig.js';

export function jsonResponse(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { 'content-type': 'application/json' },
  });
}

export interface SentTelegramMessage {
  chatId: string;
  text: string;
  replyToMessageId?: number;
  replyMarkup?: unknown;
}

export interface EditedTelegramMessage {
  chatId: string;
  messageId: string;
  text: string;
  replyMarkup?: unknown;
}

export interface AnsweredCallbackQuery {
  callbackQueryId: string;
  text?: string;
  showAlert?: boolean;
}

export class FakeTelegramServer {
  botId = 777001;
  botUsername = 'bots_test_bot';
  botFirstName = 'Bots Test';
  validToken = '123456:valid-token';
  sentMessages: SentTelegramMessage[] = [];
  editedMessages: EditedTelegramMessage[] = [];
  callbackAnswers: AnsweredCallbackQuery[] = [];
  nextMessageId = 1;
  updatesQueue: unknown[] = [];
  inFlightPolls = 0;
  maxConcurrentPolls = 0;
  abortedPolls = 0;
  pollCalls = 0;
  nextPollError: { status: number; code: number; description: string } | null =
    null;

  readonly fetchFn: typeof globalThis.fetch = async (input, init) => {
    const url = String(input);
    const match = /\/bot([^/]+)\/([^/?]+)/.exec(url);
    const token = match?.[1] ?? '';
    const method = match?.[2] ?? '';
    const body = (init?.body ? JSON.parse(String(init.body)) : {}) as Record<
      string,
      unknown
    >;

    if (token !== this.validToken) {
      return jsonResponse(
        { ok: false, error_code: 401, description: 'Unauthorized' },
        401,
      );
    }

    if (method === 'getMe') {
      return jsonResponse({
        ok: true,
        result: {
          id: this.botId,
          is_bot: true,
          first_name: this.botFirstName,
          username: this.botUsername,
        },
      });
    }

    if (method === 'getUpdates') {
      this.pollCalls += 1;
      this.inFlightPolls += 1;
      this.maxConcurrentPolls = Math.max(
        this.maxConcurrentPolls,
        this.inFlightPolls,
      );
      try {
        if (this.nextPollError) {
          const err = this.nextPollError;
          this.nextPollError = null;
          return jsonResponse(
            { ok: false, error_code: err.code, description: err.description },
            err.status,
          );
        }
        if (this.updatesQueue.length > 0) {
          return jsonResponse({
            ok: true,
            result: this.updatesQueue.splice(0, this.updatesQueue.length),
          });
        }
        const signal = init?.signal;
        if (signal?.aborted) {
          this.abortedPolls += 1;
          throw new DOMException('Aborted', 'AbortError');
        }
        await new Promise<void>((resolve, reject) => {
          const timer = setTimeout(resolve, 60);
          timer.unref?.();
          signal?.addEventListener(
            'abort',
            () => {
              clearTimeout(timer);
              this.abortedPolls += 1;
              reject(new DOMException('Aborted', 'AbortError'));
            },
            { once: true },
          );
        });
        return jsonResponse({
          ok: true,
          result: this.updatesQueue.splice(0, this.updatesQueue.length),
        });
      } finally {
        this.inFlightPolls -= 1;
      }
    }

    if (method === 'sendMessage') {
      this.sentMessages.push({
        chatId: String(body['chat_id']),
        text: String(body['text'] ?? ''),
        ...(body['reply_to_message_id'] !== undefined
          ? { replyToMessageId: Number(body['reply_to_message_id']) }
          : {}),
        ...(body['reply_markup'] !== undefined
          ? { replyMarkup: body['reply_markup'] }
          : {}),
      });
      return jsonResponse({
        ok: true,
        result: { message_id: this.nextMessageId++ },
      });
    }

    if (method === 'editMessageText') {
      this.editedMessages.push({
        chatId: String(body['chat_id']),
        messageId: String(body['message_id']),
        text: String(body['text'] ?? ''),
        ...(body['reply_markup'] !== undefined
          ? { replyMarkup: body['reply_markup'] }
          : {}),
      });
      return jsonResponse({ ok: true, result: true });
    }

    if (method === 'answerCallbackQuery') {
      this.callbackAnswers.push({
        callbackQueryId: String(body['callback_query_id']),
        ...(typeof body['text'] === 'string' ? { text: body['text'] } : {}),
        ...(typeof body['show_alert'] === 'boolean'
          ? { showAlert: body['show_alert'] }
          : {}),
      });
      return jsonResponse({ ok: true, result: true });
    }

    return jsonResponse({ ok: true, result: true });
  };
}

export class RawWsSession {
  readonly events: WsEventFrame[] = [];
  private seq = 0;
  private readonly pending = new Map<
    string,
    { resolve(data: unknown): void; reject(err: Error): void }
  >();

  private constructor(private readonly ws: WebSocket) {
    ws.on('message', (raw) => {
      const frame = JSON.parse(raw.toString('utf8')) as
        | WsResFrame
        | WsEventFrame;
      if (frame.type === 'event') {
        this.events.push(frame);
        return;
      }
      const p = this.pending.get(frame.id);
      if (!p) return;
      this.pending.delete(frame.id);
      if (frame.ok) {
        p.resolve(frame.data);
      } else {
        p.reject(new Error(frame.error?.message ?? 'WS request failed'));
      }
    });
  }

  static async open(rig: ChatRig): Promise<RawWsSession> {
    const addr = rig.server.app.server.address();
    if (!addr || typeof addr === 'string') {
      throw new Error('Server is not listening');
    }
    const baseUrl = `http://127.0.0.1:${addr.port}`;
    const loginRes = await fetch(`${baseUrl}/api/auth/login`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify(rig.credentials),
    });
    const setCookie = loginRes.headers.get('set-cookie') ?? '';
    const ticketRes = await fetch(`${baseUrl}/api/auth/ws-ticket`, {
      method: 'POST',
      headers: { cookie: setCookie },
    });
    const { ticket } = (await ticketRes.json()) as { ticket: string };
    const ws = new WebSocket(`ws://127.0.0.1:${addr.port}/ws?ticket=${ticket}`);
    const session = new RawWsSession(ws);
    await new Promise<void>((resolve, reject) => {
      ws.once('open', () => resolve());
      ws.once('error', reject);
    });
    await waitFor(() =>
      session.events.some((e) => e.event === 'connection.ready'),
    );
    return session;
  }

  request<T>(method: string, params?: Record<string, unknown>): Promise<T> {
    const id = `req-${++this.seq}`;
    return new Promise<T>((resolve, reject) => {
      this.pending.set(id, {
        resolve: (d) => resolve(d as T),
        reject,
      });
      this.ws.send(JSON.stringify({ type: 'req', id, method, params }));
    });
  }

  close(): void {
    this.ws.close();
  }
}
