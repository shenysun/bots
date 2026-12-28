import {
  WS_READY_STATE,
  type PlatformBridge,
  type WebSocketCloseEventLike,
  type WebSocketLike,
  type WebSocketMessageEventLike,
} from '@bots/client-core';
import type {
  AttachmentDto,
  BotDto,
  ChatMessageDto,
  GroupDto,
  UserDto,
  WsReqFrame,
} from '@bots/protocol';

export interface Deferred<T> {
  promise: Promise<T>;
  resolve: (value: T) => void;
  reject: (err: unknown) => void;
}

export function createDeferred<T>(): Deferred<T> {
  let resolve!: (value: T) => void;
  let reject!: (err: unknown) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

export interface AttachmentHarnessOptions {
  readonly bearerToken?: string;
  readonly deferUploads?: boolean;
}

export function createAttachmentUiHarness(
  options: AttachmentHarnessOptions = {},
) {
  const now = '2026-04-01T10:00:00.000Z';
  const user: UserDto = {
    id: 'user-1',
    email: 'attach@bots.local',
    displayName: 'Attachment Tester',
    createdAt: now,
  };
  const bots: BotDto[] = [
    {
      id: 'bot-prime',
      userId: user.id,
      name: 'Prime',
      description: 'Default assistant',
      avatar: 'sparkles',
      systemPrompt: 'You are Prime.',
      memoryNotes: '',
      executionEnabled: false,
      webSearchEnabled: false,
      targetPreference: 'auto',
      skillIds: [],
      secretIds: [],
      isDefault: true,
      createdAt: now,
      updatedAt: now,
    },
    {
      id: 'bot-coder',
      userId: user.id,
      name: 'Coder',
      description: 'Engineer',
      avatar: 'code',
      systemPrompt: 'You are Coder.',
      memoryNotes: '',
      executionEnabled: false,
      webSearchEnabled: false,
      targetPreference: 'auto',
      skillIds: [],
      secretIds: [],
      isDefault: false,
      createdAt: now,
      updatedAt: now,
    },
  ];
  const groups: GroupDto[] = [
    {
      id: 'group-design',
      userId: user.id,
      name: 'Design Squad',
      description: 'Review screenshots & specs',
      memberBotIds: ['bot-prime', 'bot-coder'],
      createdAt: now,
      updatedAt: now,
    },
  ];

  const messagesBySession: Record<string, ChatMessageDto[]> = {
    'bot-prime': [],
    'bot-coder': [],
    'group-design': [],
  };
  const attachmentsById = new Map<string, AttachmentDto>();
  const attachmentBlobsById = new Map<
    string,
    { bytes: Uint8Array<ArrayBuffer>; mimeType: string }
  >();
  const sentPayloads: Array<{
    sessionId: string;
    content: string;
    attachmentIds?: string[];
    mentionBotIds?: string[];
    mentionAll?: boolean;
  }> = [];
  const uploadRequests: Array<{
    filename: string;
    mimeType: string;
    size: number;
    authHeader: string | null;
    deferred: Deferred<Response>;
  }> = [];
  const fetchBlobRequests: Array<{
    url: string;
    authHeader: string | null;
  }> = [];

  let uploadSeq = 0;
  let failNextUpload: {
    status: number;
    code: string;
    message: string;
  } | null = null;
  let activeSocket: InMemoryWs | null = null;
  let wsSeq = 1;

  class InMemoryWs implements WebSocketLike {
    readyState: number = WS_READY_STATE.CONNECTING;
    onopen: ((event: unknown) => void) | null = null;
    onmessage: ((event: WebSocketMessageEventLike) => void) | null = null;
    onclose: ((event: WebSocketCloseEventLike) => void) | null = null;
    onerror: ((event: unknown) => void) | null = null;

    constructor() {
      queueMicrotask(() => {
        this.readyState = WS_READY_STATE.OPEN;
        this.onopen?.({});
        this.emitEvent('connection.ready', {
          user,
          connectionId: 'conn-attach-ui',
        });
      });
    }

    emitEvent(event: string, payload: unknown, withSeq = false): void {
      this.onmessage?.({
        data: JSON.stringify({
          type: 'event',
          event,
          payload,
          ...(withSeq ? { seq: wsSeq++ } : {}),
        }),
      });
    }

    send(data: string): void {
      const req = JSON.parse(data) as WsReqFrame;
      if (req.method === 'bots.list') {
        this.reply(req.id, { bots });
      } else if (req.method === 'groups.list') {
        this.reply(req.id, { groups });
      } else if (req.method === 'machines.list') {
        this.reply(req.id, { machines: [] });
      } else if (req.method === 'connectors.list') {
        this.reply(req.id, { connectors: [] });
      } else if (req.method === 'routines.list') {
        this.reply(req.id, { routines: [] });
      } else if (req.method === 'memories.list') {
        this.reply(req.id, { memories: [] });
      } else if (req.method === 'chat.messages.list') {
        const sessionId = (req.params as { sessionId: string }).sessionId;
        this.reply(req.id, {
          sessionId,
          messages: messagesBySession[sessionId] ?? [],
        });
      } else if (req.method === 'chat.subscribe') {
        const sessionId = (req.params as { sessionId: string }).sessionId;
        this.reply(req.id, {
          mode: 'snapshot',
          sessionId,
          runId: null,
          status: null,
        });
      } else if (req.method === 'chat.send') {
        const params = req.params as {
          sessionId: string;
          content: string;
          attachmentIds?: string[];
          mentionBotIds?: string[];
          mentionAll?: boolean;
        };
        sentPayloads.push(params);
        const runId = `run-${sentPayloads.length}`;
        const resolvedAttachments = (params.attachmentIds ?? [])
          .map((id) => attachmentsById.get(id))
          .filter((a): a is AttachmentDto => a !== undefined);
        const userMsg: ChatMessageDto = {
          id: `u-${sentPayloads.length}`,
          role: 'user',
          content: params.content,
          ...(resolvedAttachments.length > 0
            ? { attachments: resolvedAttachments }
            : {}),
          createdAt: now,
        };
        const assistantMsg: ChatMessageDto = {
          id: `a-${sentPayloads.length}`,
          role: 'assistant',
          ...(params.sessionId.startsWith('group-')
            ? { senderBotId: 'bot-prime' }
            : {}),
          content: '收到附件。',
          createdAt: now,
        };
        this.emitEvent(
          'chat.run.started',
          {
            runId,
            sessionId: params.sessionId,
            botId: 'bot-prime',
            userMessage: userMsg,
          },
          true,
        );
        this.reply(req.id, {
          runId,
          sessionId: params.sessionId,
          deduplicated: false,
        });
        messagesBySession[params.sessionId] = [
          ...(messagesBySession[params.sessionId] ?? []),
          userMsg,
          assistantMsg,
        ];
        this.emitEvent(
          'chat.run.completed',
          {
            runId,
            sessionId: params.sessionId,
            message: assistantMsg,
          },
          true,
        );
      }
    }

    reply(id: string, data: unknown): void {
      this.onmessage?.({
        data: JSON.stringify({ type: 'res', id, ok: true, data }),
      });
    }

    close(code = 1000, reason = ''): void {
      this.readyState = WS_READY_STATE.CLOSED;
      this.onclose?.({ code, reason });
    }
  }

  function makeAttachmentResponse(file: File): Response {
    uploadSeq += 1;
    const id = `att-${uploadSeq}`;
    const mimeType = file.type || 'application/octet-stream';
    const isImage = [
      'image/png',
      'image/jpeg',
      'image/webp',
      'image/gif',
    ].includes(mimeType);
    const dto: AttachmentDto = {
      id,
      filename: file.name || 'attachment',
      mimeType,
      kind: isImage ? 'image' : 'file',
      sizeBytes: file.size,
      url: `/api/attachments/${id}`,
      createdAt: now,
    };
    attachmentsById.set(id, dto);
    attachmentBlobsById.set(id, {
      bytes: new Uint8Array([137, 80, 78, 71, 13, 10, 26, 10]),
      mimeType,
    });
    return new Response(JSON.stringify(dto), {
      status: 201,
      headers: { 'content-type': 'application/json' },
    });
  }

  const fakeFetch: typeof globalThis.fetch = async (input, init) => {
    const url = String(input);
    const method = (init?.method ?? 'GET').toUpperCase();
    const headers = new Headers(init?.headers);
    const authHeader = headers.get('authorization');

    if (url.endsWith('/healthz')) {
      return new Response(
        JSON.stringify({
          ok: true,
          service: 'bots-server',
          devLoginEnabled: true,
        }),
        { status: 200, headers: { 'content-type': 'application/json' } },
      );
    }
    if (url.endsWith('/api/auth/me')) {
      return new Response(JSON.stringify({ user }), {
        status: 200,
        headers: { 'content-type': 'application/json' },
      });
    }
    if (url.endsWith('/api/auth/ws-ticket')) {
      return new Response(
        JSON.stringify({
          ticket: 'ticket-attach',
          expiresAt: new Date(Date.now() + 60_000).toISOString(),
        }),
        { status: 200, headers: { 'content-type': 'application/json' } },
      );
    }
    if (url.endsWith('/api/attachments') && method === 'POST') {
      const form = init?.body as FormData;
      const entry = form.get('file');
      const file = entry as File;
      const deferred = createDeferred<Response>();
      uploadRequests.push({
        filename: file.name,
        mimeType: file.type,
        size: file.size,
        authHeader,
        deferred,
      });

      if (failNextUpload) {
        const failure = failNextUpload;
        failNextUpload = null;
        const errRes = new Response(
          JSON.stringify({
            error: { code: failure.code, message: failure.message },
          }),
          {
            status: failure.status,
            headers: { 'content-type': 'application/json' },
          },
        );
        if (options.deferUploads) {
          return deferred.promise;
        }
        return errRes;
      }

      if (options.deferUploads) {
        return deferred.promise;
      }
      return makeAttachmentResponse(file);
    }

    const getMatch = url.match(/\/api\/attachments\/([^/?#]+)$/);
    if (getMatch && method === 'GET') {
      fetchBlobRequests.push({ url, authHeader });
      const id = decodeURIComponent(getMatch[1]!);
      const stored = attachmentBlobsById.get(id);
      if (!stored) {
        return new Response(
          JSON.stringify({
            error: { code: 'NOT_FOUND', message: 'Not found' },
          }),
          { status: 404, headers: { 'content-type': 'application/json' } },
        );
      }
      return new Response(stored.bytes, {
        status: 200,
        headers: { 'content-type': stored.mimeType },
      });
    }

    throw new Error(`Unexpected fetch: ${method} ${url}`);
  };

  let tokenValue: string | null = options.bearerToken ?? null;
  const bridge: PlatformBridge = {
    fetch: fakeFetch,
    createWebSocket: () => {
      activeSocket = new InMemoryWs();
      return activeSocket;
    },
    storage: {
      getItem: () => null,
      setItem: () => {},
      removeItem: () => {},
    },
    randomUUID: () => `uuid-${Math.random().toString(16).slice(2)}`,
    ...(options.bearerToken
      ? {
          sessionToken: {
            get: async () => tokenValue,
            set: async (next: string) => {
              tokenValue = next;
            },
            clear: async () => {
              tokenValue = null;
            },
          },
        }
      : {}),
  };

  return {
    bridge,
    sentPayloads,
    uploadRequests,
    fetchBlobRequests,
    attachmentsById,
    attachmentBlobsById,
    makeAttachmentResponse,
    getSocket: () => activeSocket,
    setNextUploadFailure: (status: number, code: string, message: string) => {
      failNextUpload = { status, code, message };
    },
  };
}
