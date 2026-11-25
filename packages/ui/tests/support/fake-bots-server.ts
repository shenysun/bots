import type { PlatformBridge } from '@bots/client-core';
import type {
  BotDto,
  ChatRunEventName,
  ChatRunSnapshot,
  ErrorCode,
  ThreadDto,
  ThreadMessageDto,
  ToolCallProjection,
  WsEventFrame,
  WsMethodMap,
  WsReqFrame,
} from '@bots/protocol';
import { createFakeChannel, DEV_USER, type FakeSocket } from './fake-channel.js';

type ChatSendParams = WsMethodMap['chat.send']['params'];
type ChatStopParams = WsMethodMap['chat.stop']['params'];
type CreateThreadParams = WsMethodMap['threads.create']['params'];
type SubscribeParams = WsMethodMap['threads.subscribe']['params'];

/** A run event as it was published, numbered as the run's `seq` goes. */
interface RunEvent {
  readonly seq: number;
  readonly event: ChatRunEventName;
  readonly payload: unknown;
}

/** A turn from its first event on, whether or not it has ended. */
interface Turn {
  readonly runId: string;
  readonly userMessage: ThreadMessageDto;
  readonly status: 'running' | 'completed' | 'cancelled';
  readonly thinking: string;
  readonly content: string;
  readonly toolCalls: readonly ToolCallProjection[];
  readonly events: readonly RunEvent[];
}

interface ServerState {
  /** Every Thread there is. */
  readonly threads: readonly ThreadDto[];
  /** What each Thread stores, which only an ended turn is part of. */
  readonly messages: Readonly<Record<string, readonly ThreadMessageDto[]>>;
  /** The last turn of each Thread. */
  readonly turns: Readonly<Record<string, Turn>>;
  /** The run each `clientMessageId` started. */
  readonly runsByMessageId: Readonly<Record<string, string>>;
}

const BOT_ID = 'bot-prime';
const THREAD_TITLE = 'Welcome to Bots';
const TOOL_NAME = 'sandbox_exec';
const NOW = '2026-01-01T00:00:00.000Z';

/**
 * A stand-in for the real server at the seam a client meets it over: the same
 * WebSocket methods, events and orderings, with the model's inference left for
 * a test to drive by hand. Its state outlives any one connection, so a device
 * that drops and returns, or several at once, see what the real one shows them.
 */
export class FakeBotsServer {
  private readonly bot: BotDto = {
    id: BOT_ID,
    userId: DEV_USER.id,
    name: 'Prime',
    description: 'Default personal Bot',
    avatar: 'sparkles',
    systemPrompt: 'Helpful',
    memoryNotes: '',
    executionEnabled: false,
    webSearchEnabled: false,
    targetPreference: 'auto',
    isDefault: true,
    createdAt: NOW,
    updatedAt: NOW,
  };

  private state: ServerState = {
    threads: [
      {
        id: 'thread-welcome',
        botId: BOT_ID,
        userId: DEV_USER.id,
        title: THREAD_TITLE,
        createdAt: NOW,
        updatedAt: NOW,
      },
    ],
    messages: { 'thread-welcome': [] },
    turns: {},
    runsByMessageId: {},
  };

  private readonly sockets = new Set<FakeSocket>();
  private readonly sent: ChatSendParams[] = [];
  private readonly subscribed: SubscribeParams[] = [];
  private readonly stopped: ChatStopParams[] = [];
  private runCount = 0;
  private threadCount = 1;

  /** A bridge through which one client reaches the server. */
  createBridge(): PlatformBridge {
    return createFakeChannel({
      opened: (socket) => this.admit(socket),
      requested: (socket, frame) => this.serve(socket, frame),
      closed: (socket) => this.sockets.delete(socket),
    });
  }

  /** What was asked to be sent, oldest first. */
  sentMessages(): ChatSendParams[] {
    return [...this.sent];
  }

  /** What was asked to be subscribed to, oldest first. */
  subscriptions(): SubscribeParams[] {
    return [...this.subscribed];
  }

  /** What was asked to be stopped, oldest first. */
  stops(): ChatStopParams[] {
    return [...this.stopped];
  }

  /** Streams `delta` of thought into the Thread's turn under way. */
  think(threadId: string, delta: string): void {
    this.stream(threadId, 'chat.thinking.delta', { delta }, (turn) => ({
      ...turn,
      thinking: turn.thinking + delta,
    }));
  }

  /** Streams `delta` of reply into the Thread's turn under way. */
  reply(threadId: string, delta: string): void {
    this.stream(threadId, 'chat.text.delta', { delta }, (turn) => ({
      ...turn,
      content: turn.content + delta,
    }));
  }

  /** Starts a tool call in the Thread's turn under way, left running until the turn ends. */
  startTool(threadId: string, toolCallId: string, summary: string): void {
    this.stream(threadId, 'chat.tool.started', { toolCallId, summary }, (turn) => ({
      ...turn,
      toolCalls: [...turn.toolCalls, { id: toolCallId, name: TOOL_NAME, summary, status: 'running' }],
    }));
  }

  /** Ends the Thread's turn under way with everything it generated. */
  finishRun(threadId: string): void {
    const turn = this.underWay(threadId);
    const reply = replyOf(turn, turn.toolCalls);
    this.settle(
      threadId,
      this.publish(turn, 'chat.run.completed', { threadId, message: reply }),
      reply,
      'completed',
    );
  }

  /** Cuts every connection at once, as a lost network does. */
  dropConnections(): void {
    for (const socket of [...this.sockets]) {
      socket.close(1006, 'Connection lost');
    }
  }

  private serve(socket: FakeSocket, frame: WsReqFrame): void {
    const { id, method, params } = frame;
    const of = params as unknown;
    switch (method) {
      case 'system.ping':
        this.answer(socket, id, { pong: true, ts: Date.now(), serverTime: NOW });
        return;
      case 'bots.list':
        this.answer(socket, id, { bots: [this.bot] });
        return;
      case 'threads.list':
        this.answer(socket, id, { threads: this.threadsOf((of as { botId: string }).botId) });
        return;
      case 'threads.create':
        this.createThread(socket, id, of as CreateThreadParams);
        return;
      case 'threads.delete':
        this.deleteThread(socket, id, (of as { threadId: string }).threadId);
        return;
      case 'threads.messages.list':
        this.listMessages(socket, id, (of as { threadId: string }).threadId);
        return;
      case 'chat.send':
        this.send(socket, id, of as ChatSendParams);
        return;
      case 'chat.stop':
        this.stop(socket, id, of as ChatStopParams);
        return;
      case 'threads.subscribe':
        this.subscribe(socket, id, of as SubscribeParams);
        return;
      default:
        this.refuse(socket, id, 'BAD_REQUEST', `Unknown method: ${method}`);
    }
  }

  private createThread(socket: FakeSocket, id: string, params: CreateThreadParams): void {
    this.threadCount += 1;
    const thread: ThreadDto = {
      id: `thread-${this.threadCount}`,
      botId: params.botId,
      userId: DEV_USER.id,
      title: params.title ?? 'New Thread',
      createdAt: NOW,
      updatedAt: NOW,
    };
    this.state = {
      ...this.state,
      threads: [thread, ...this.state.threads],
      messages: { ...this.state.messages, [thread.id]: [] },
    };
    // Told to every device before the one asking is answered.
    this.announceThreads(params.botId);
    this.answer(socket, id, { thread });
  }

  private deleteThread(socket: FakeSocket, id: string, threadId: string): void {
    const thread = this.state.threads.find((candidate) => candidate.id === threadId);
    if (thread === undefined) {
      this.refuse(socket, id, 'NOT_FOUND', `Thread not found: ${threadId}`);
      return;
    }
    this.state = {
      ...this.state,
      threads: this.state.threads.filter((candidate) => candidate.id !== threadId),
      messages: withoutKey(this.state.messages, threadId),
      turns: withoutKey(this.state.turns, threadId),
    };
    this.announceThreads(thread.botId);
    this.answer(socket, id, { deleted: true, threadId, botId: thread.botId });
  }

  private listMessages(socket: FakeSocket, id: string, threadId: string): void {
    if (!this.hasThread(threadId)) {
      this.refuse(socket, id, 'NOT_FOUND', `Thread not found: ${threadId}`);
      return;
    }
    this.answer(socket, id, { threadId, messages: this.state.messages[threadId] ?? [] });
  }

  /** Starts the Thread's next turn, or joins the one its message already started. */
  private send(socket: FakeSocket, id: string, params: ChatSendParams): void {
    const { threadId } = params;
    this.sent.push(params);
    const clientMessageId = params.clientMessageId;
    const resent = clientMessageId === undefined ? undefined : this.state.runsByMessageId[clientMessageId];
    if (resent !== undefined) {
      // The same message again: the turn it started is the answer.
      this.answer(socket, id, { runId: resent, threadId, deduplicated: true });
      return;
    }
    const busy = this.runningTurnOf(threadId);
    if (busy !== undefined) {
      // One turn at a time: refused outright, never queued.
      this.refuse(socket, id, 'THREAD_BUSY', `Thread is busy: ${threadId}`, {
        threadId,
        activeRunId: busy.runId,
      });
      return;
    }
    const turn = this.startTurn(params);
    this.answer(socket, id, { runId: turn.runId, threadId });
  }

  /** Opens the Thread's next turn, its first event sent to every device alike. */
  private startTurn(params: ChatSendParams): Turn {
    const { threadId, clientMessageId } = params;
    this.runCount += 1;
    const turn: Turn = {
      runId: `run-${this.runCount}`,
      userMessage: {
        id: `prompt-${this.runCount}`,
        role: 'user',
        content: params.content,
        createdAt: NOW,
      },
      status: 'running',
      thinking: '',
      content: '',
      toolCalls: [],
      events: [],
    };
    // Announced before the asking device is answered, to every device alike.
    this.keepTurn(
      threadId,
      this.publish(turn, 'chat.run.started', {
        threadId,
        botId: BOT_ID,
        userMessage: turn.userMessage,
      }),
    );
    this.state = {
      ...this.state,
      runsByMessageId:
        clientMessageId === undefined
          ? this.state.runsByMessageId
          : { ...this.state.runsByMessageId, [clientMessageId]: turn.runId },
    };
    return turn;
  }

  /** Stops the Thread's turn under way, keeping what it generated. */
  private stop(socket: FakeSocket, id: string, params: ChatStopParams): void {
    const { threadId, runId } = params;
    this.stopped.push(params);
    const turn = this.runningTurnOf(threadId);
    if (turn === undefined || (runId !== undefined && runId !== turn.runId)) {
      // Nothing is left to stop: idempotent, rather than an error.
      this.answer(socket, id, { threadId, runId: null, stopped: false });
      return;
    }
    const reply = replyOf(turn, turn.toolCalls.map(stoppedTool));
    this.settle(
      threadId,
      this.publish(turn, 'chat.run.cancelled', { threadId, message: reply }),
      reply,
      'cancelled',
    );
    this.answer(socket, id, { threadId, runId: turn.runId, stopped: true });
  }

  /** Sends what the cursor says was missed, or else where the Thread's run stands. */
  private subscribe(socket: FakeSocket, id: string, params: SubscribeParams): void {
    const { threadId, runId, afterSeq } = params;
    this.subscribed.push(params);
    if (!this.hasThread(threadId)) {
      this.refuse(socket, id, 'NOT_FOUND', `Thread not found: ${threadId}`);
      return;
    }
    const turn = this.state.turns[threadId];
    if (turn === undefined) {
      // Never a turn: nothing to stream, and nothing stored beyond what was read.
      this.answer(socket, id, { mode: 'snapshot', threadId, runId: null, status: null });
      return;
    }
    const missed =
      runId === turn.runId && afterSeq !== undefined
        ? turn.events.filter((event) => event.seq > afterSeq)
        : [];
    const last = missed.at(-1);
    if (last !== undefined) {
      // Sent after the answer, each on its own frame; the live stream goes on.
      this.answer(socket, id, {
        mode: 'replay',
        threadId,
        runId: turn.runId,
        toSeq: last.seq,
        active: turn.status === 'running',
      });
      for (const event of missed) {
        socket.deliver({ type: 'event', event: event.event, seq: event.seq, payload: event.payload });
      }
    } else if (turn.status === 'running') {
      // Nothing missed, yet what was streamed is not the whole of it.
      this.answer(socket, id, { mode: 'resume', threadId, run: snapshotOf(turn) });
    } else {
      this.answer(socket, id, { mode: 'snapshot', threadId, runId: turn.runId, status: turn.status });
    }
  }

  private stream(
    threadId: string,
    event: ChatRunEventName,
    delta: object,
    grow: (turn: Turn) => Turn,
  ): void {
    this.keepTurn(threadId, this.publish(grow(this.underWay(threadId)), event, { threadId, ...delta }));
  }

  /** Numbers `event` after the turn's last one, sends it to every device, and records it. */
  private publish(turn: Turn, event: ChatRunEventName, payload: object): Turn {
    const seq = turn.events.length + 1;
    const frame: WsEventFrame = {
      type: 'event',
      event,
      seq,
      payload: { runId: turn.runId, ...payload },
    };
    for (const socket of this.sockets) {
      socket.deliver(frame);
    }
    return { ...turn, events: [...turn.events, { seq, event, payload: frame.payload }] };
  }

  /** Ends `turn`: its prompt and reply are what the Thread stores from here on. */
  private settle(
    threadId: string,
    turn: Turn,
    reply: ThreadMessageDto,
    status: 'completed' | 'cancelled',
  ): void {
    this.keepTurn(threadId, { ...turn, status });
    this.state = {
      ...this.state,
      messages: {
        ...this.state.messages,
        [threadId]: [...(this.state.messages[threadId] ?? []), turn.userMessage, reply],
      },
    };
  }

  private keepTurn(threadId: string, turn: Turn): void {
    this.state = { ...this.state, turns: { ...this.state.turns, [threadId]: turn } };
  }

  /** The Thread's turn still going, if there is one. */
  private runningTurnOf(threadId: string): Turn | undefined {
    const turn = this.state.turns[threadId];
    return turn?.status === 'running' ? turn : undefined;
  }

  /** The Thread's turn under way; a test asking for one where there is none is mistaken. */
  private underWay(threadId: string): Turn {
    const turn = this.runningTurnOf(threadId);
    if (turn === undefined) {
      throw new Error(`No turn is under way on ${threadId}`);
    }
    return turn;
  }

  private hasThread(threadId: string): boolean {
    return this.state.threads.some((thread) => thread.id === threadId);
  }

  private threadsOf(botId: string): ThreadDto[] {
    return this.state.threads.filter((thread) => thread.botId === botId);
  }

  /** Tells every device of a Bot's Threads as they now are. */
  private announceThreads(botId: string): void {
    const frame: WsEventFrame = {
      type: 'event',
      event: 'threads.updated',
      payload: { botId, threads: this.threadsOf(botId) },
    };
    for (const socket of this.sockets) {
      socket.deliver(frame);
    }
  }

  private admit(socket: FakeSocket): void {
    this.sockets.add(socket);
    socket.deliver({
      type: 'event',
      event: 'connection.ready',
      payload: { user: DEV_USER, connectionId: `conn-${this.sockets.size}` },
    });
  }

  private answer(socket: FakeSocket, id: string, data: unknown): void {
    socket.deliver({ type: 'res', id, ok: true, data });
  }

  private refuse(socket: FakeSocket, id: string, code: ErrorCode, message: string, details?: unknown): void {
    socket.deliver({
      type: 'res',
      id,
      ok: false,
      error: { code, message, ...(details === undefined ? {} : { details }) },
    });
  }
}

/** A copy of `record` without `key`. */
function withoutKey<T>(record: Readonly<Record<string, T>>, key: string): Record<string, T> {
  return Object.fromEntries(Object.entries(record).filter(([known]) => known !== key));
}

/** A tool call still running when its turn was stopped. */
function stoppedTool(tool: ToolCallProjection): ToolCallProjection {
  return tool.status === 'running' ? { ...tool, status: 'cancelled' } : tool;
}

/** The reply a turn ends with: all it generated, and its tool calls as they ended. */
function replyOf(turn: Turn, toolCalls: readonly ToolCallProjection[]): ThreadMessageDto {
  return {
    id: `${turn.runId}-reply`,
    role: 'assistant',
    content: turn.content,
    ...(turn.thinking.length > 0 ? { thinking: turn.thinking } : {}),
    toolCalls: toolCalls.map((tool) => ({ ...tool })),
    createdAt: NOW,
  };
}

/** The turn's whole state as of its last event. */
function snapshotOf(turn: Turn): ChatRunSnapshot {
  return {
    runId: turn.runId,
    botId: BOT_ID,
    userMessage: turn.userMessage,
    status: turn.content.length > 0 || turn.toolCalls.length > 0 ? 'streaming' : 'thinking',
    thinking: turn.thinking,
    content: turn.content,
    toolCalls: turn.toolCalls.map((tool) => ({ ...tool })),
    seq: turn.events.at(-1)?.seq ?? 1,
  };
}
