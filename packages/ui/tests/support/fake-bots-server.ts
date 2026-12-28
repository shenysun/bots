import type { PlatformBridge } from '@bots/client-core';
import type {
  BotDto,
  ChatMessageDto,
  ChatRunEventName,
  ChatRunSnapshot,
  ErrorCode,
  GroupDto,
  PendingChatMessage,
  RoutineDto,
  SkillDto,
  SkillsCreateParams,
  SkillsDraftFromSessionParams,
  SkillsDraftFromSessionResult,
  ToolCallProjection,
  WsEventFrame,
  WsMethodMap,
  WsReqFrame,
} from '@bots/protocol';
import { createFakeChannel, DEV_USER, type FakeSocket } from './fake-channel.js';
import { FakeListingsStore, type FakeListingRpcContext } from './fake-listings.js';

type ChatSendParams = WsMethodMap['chat.send']['params'];
type ChatStopParams = WsMethodMap['chat.stop']['params'];
type SubscribeParams = WsMethodMap['chat.subscribe']['params'];

/** A run event as it was published, numbered as the run's `seq` goes. */
interface RunEvent {
  readonly seq: number;
  readonly event: ChatRunEventName;
  readonly payload: unknown;
}

/** A turn from its first event on, whether or not it has ended. */
interface Turn {
  readonly runId: string;
  readonly userMessage: ChatMessageDto;
  readonly status: 'running' | 'completed' | 'cancelled';
  readonly thinking: string;
  readonly content: string;
  readonly toolCalls: readonly ToolCallProjection[];
  readonly events: readonly RunEvent[];
}

interface ServerState {
  /** Every Bot (1-Bot-1-Session) there is. */
  readonly bots: readonly BotDto[];
  /** Every Group owned by the user. */
  readonly groups: readonly GroupDto[];
  /** Every Skill owned by the user. */
  readonly skills: readonly SkillDto[];
  /** Every Routine owned by the user. */
  readonly routines: readonly RoutineDto[];
  /** What each Session stores, which only an ended turn is part of. */
  readonly messages: Readonly<Record<string, readonly ChatMessageDto[]>>;
  /** The last turn of each Session. */
  readonly turns: Readonly<Record<string, Turn>>;
  /** The run each `clientMessageId` started. */
  readonly runsByMessageId: Readonly<Record<string, string>>;
  /** Single-slot pending message per Session. */
  readonly pendingBySessionId: Readonly<Record<string, PendingChatMessage | undefined>>;
}

const BOT_ID = 'bot-prime';
const TOOL_NAME = 'sandbox_exec';
const NOW = '2026-01-01T00:00:00.000Z';

/**
 * A stand-in for the real server at the seam a client meets it over: the same
 * WebSocket methods, events and orderings, with the model's inference left for
 * a test to drive by hand. Its state outlives any one connection, so a device
 * that drops and returns, or several at once, see what the real one shows them.
 */
export class FakeBotsServer {
  private readonly defaultBot: BotDto = {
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
    skillIds: [],
    secretIds: [],
    isDefault: true,
    createdAt: NOW,
    updatedAt: NOW,
  };

  private state: ServerState = {
    bots: [this.defaultBot],
    groups: [],
    skills: [],
    routines: [],
    messages: { [BOT_ID]: [] },
    turns: {},
    runsByMessageId: {},
    pendingBySessionId: {},
  };

  readonly listings = new FakeListingsStore();
  private listingPreviewOverrides: FakeListingRpcContext['previewOverrides'] = {};
  private skillDraftHandler?: (
    params: SkillsDraftFromSessionParams,
    messages: readonly ChatMessageDto[],
  ) => SkillsDraftFromSessionResult;
  private skillCount = 0;
  private readonly sockets = new Set<FakeSocket>();
  private readonly sent: ChatSendParams[] = [];
  private readonly subscribed: SubscribeParams[] = [];
  private readonly stopped: ChatStopParams[] = [];
  private readonly interrupted: string[] = [];
  private runCount = 0;
  private pendingCount = 0;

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

  /** Sessions where `chat.pending.interrupt` was invoked, oldest first. */
  interrupts(): string[] {
    return [...this.interrupted];
  }

  /** Streams `delta` of thought into the Session's turn under way. */
  think(sessionId: string, delta: string): void {
    this.stream(sessionId, 'chat.thinking.delta', { delta }, (turn) => ({
      ...turn,
      thinking: turn.thinking + delta,
    }));
  }

  /** Streams `delta` of reply into the Session's turn under way. */
  reply(sessionId: string, delta: string): void {
    this.stream(sessionId, 'chat.text.delta', { delta }, (turn) => ({
      ...turn,
      content: turn.content + delta,
    }));
  }

  /** Starts a tool call in the Session's turn under way, left running until the turn ends. */
  startTool(sessionId: string, toolCallId: string, summary: string): void {
    this.stream(sessionId, 'chat.tool.started', { toolCallId, summary }, (turn) => ({
      ...turn,
      toolCalls: [...turn.toolCalls, { id: toolCallId, name: TOOL_NAME, summary, status: 'running' }],
    }));
  }

  /** Ends the Session's turn under way with everything it generated. */
  finishRun(sessionId: string): void {
    const turn = this.underWay(sessionId);
    const reply = replyOf(turn, turn.toolCalls);
    this.settle(
      sessionId,
      this.publish(turn, 'chat.run.completed', { sessionId, message: reply }),
      reply,
      'completed',
    );
    this.drainPending(sessionId);
  }

  /** Overrides bundled skills / sanitized connector declarations for listing preview. */
  setListingPreview(
    botId: string,
    override: NonNullable<FakeListingRpcContext['previewOverrides']>[string],
  ): void {
    this.listingPreviewOverrides = {
      ...this.listingPreviewOverrides,
      [botId]: override,
    };
  }

  /** Adds a Bot to the fake server before or during a test. */
  addBot(bot: Partial<BotDto> & { id: string; name: string }): BotDto {
    const full: BotDto = {
      userId: DEV_USER.id,
      description: '',
      avatar: 'bot',
      systemPrompt: 'Helpful',
      memoryNotes: '',
      executionEnabled: false,
      webSearchEnabled: false,
      targetPreference: 'auto',
      skillIds: [],
      secretIds: [],
      isDefault: false,
      createdAt: NOW,
      updatedAt: NOW,
      ...bot,
    };
    this.state = {
      ...this.state,
      bots: [...this.state.bots, full],
      messages: { ...this.state.messages, [full.id]: this.state.messages[full.id] ?? [] },
    };
    return full;
  }

  /** Adds a Group to the fake server. */
  addGroup(group: Partial<GroupDto> & { id: string; name: string; memberBotIds: string[] }): GroupDto {
    const full: GroupDto = {
      userId: DEV_USER.id,
      description: '',
      createdAt: NOW,
      updatedAt: NOW,
      ...group,
    };
    this.state = {
      ...this.state,
      groups: [...this.state.groups, full],
      messages: { ...this.state.messages, [full.id]: this.state.messages[full.id] ?? [] },
    };
    return full;
  }

  /** Seeds settled messages for a Session. */
  seedMessages(sessionId: string, messages: readonly ChatMessageDto[]): void {
    this.state = {
      ...this.state,
      messages: { ...this.state.messages, [sessionId]: [...messages] },
    };
  }

  /** Overrides `skills.draftFromSession` response. */
  setSkillDraftHandler(
    handler: (
      params: SkillsDraftFromSessionParams,
      messages: readonly ChatMessageDto[],
    ) => SkillsDraftFromSessionResult,
  ): void {
    this.skillDraftHandler = handler;
  }

  /** Current skills stored on the fake server. */
  currentSkills(): SkillDto[] {
    return [...this.state.skills];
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
        this.answer(socket, id, { bots: [...this.state.bots] });
        return;
      case 'groups.list':
        this.answer(socket, id, { groups: [...this.state.groups] });
        return;
      case 'skills.list':
        this.answer(socket, id, { skills: [...this.state.skills] });
        return;
      case 'skills.draftFromSession': {
        const draftParams = of as SkillsDraftFromSessionParams;
        if (!this.hasSession(draftParams.sessionId)) {
          this.refuse(socket, id, 'NOT_FOUND', `Session not found: ${draftParams.sessionId}`);
          return;
        }
        const settled = this.state.messages[draftParams.sessionId] ?? [];
        if (settled.length === 0) {
          this.refuse(socket, id, 'VALIDATION_ERROR', 'No settled messages');
          return;
        }
        const result: SkillsDraftFromSessionResult = this.skillDraftHandler
          ? this.skillDraftHandler(draftParams, settled)
          : {
              draft: {
                name: 'Drafted Workflow',
                slug: 'drafted-workflow',
                description: 'Reusable workflow extracted from conversation.',
                content: '## Steps\n1. Follow the workflow.',
              },
              redactions: [],
              warnings: [],
              sourceMessageCount: settled.length,
              truncated: false,
            };
        this.answer(socket, id, result);
        return;
      }
      case 'skills.create': {
        const createParams = of as SkillsCreateParams;
        const mountBotIds = [...new Set(createParams.mountBotIds ?? [])];
        const skill: SkillDto = {
          id: `skill-${++this.skillCount}`,
          name: createParams.name,
          slug: createParams.slug ?? `skill-${this.skillCount}`,
          description: createParams.description,
          content: createParams.content,
          mountedBotIds: mountBotIds,
          createdAt: NOW,
          updatedAt: NOW,
        };
        const nextSkills = [...this.state.skills, skill];
        const nextBots = this.state.bots.map((bot) =>
          mountBotIds.includes(bot.id)
            ? { ...bot, skillIds: [...new Set([...(bot.skillIds ?? []), skill.id])] }
            : bot,
        );
        this.state = { ...this.state, skills: nextSkills, bots: nextBots };
        this.broadcastEvent('skills.updated', { skills: nextSkills });
        if (mountBotIds.length > 0) {
          this.broadcastEvent('bots.updated', { bots: nextBots });
        }
        this.answer(socket, id, { skill });
        return;
      }
      case 'routines.list':
        this.answer(socket, id, { routines: [...this.state.routines] });
        return;
      case 'routines.toggle': {
        const { routineId, enabled } = of as { routineId: string; enabled: boolean };
        const existing = this.state.routines.find((r) => r.id === routineId);
        if (!existing) {
          this.refuse(socket, id, 'NOT_FOUND', `Routine not found: ${routineId}`);
          return;
        }
        const updated: RoutineDto = { ...existing, enabled };
        this.state = {
          ...this.state,
          routines: this.state.routines.map((r) => (r.id === routineId ? updated : r)),
        };
        this.broadcastRoutines();
        this.answer(socket, id, { routine: updated });
        return;
      }
      case 'routines.runNow': {
        const { routineId } = of as { routineId: string };
        if (!this.state.routines.some((r) => r.id === routineId)) {
          this.refuse(socket, id, 'NOT_FOUND', `Routine not found: ${routineId}`);
          return;
        }
        this.answer(socket, id, { accepted: true, routineId });
        return;
      }
      case 'routines.rotateWebhookToken': {
        const { routineId } = of as { routineId: string };
        const existing = this.state.routines.find((r) => r.id === routineId);
        if (!existing || existing.trigger.kind !== 'webhook') {
          this.refuse(socket, id, 'NOT_FOUND', `Webhook routine not found: ${routineId}`);
          return;
        }
        const updated: RoutineDto = {
          ...existing,
          trigger: { ...existing.trigger, tokenPrefix: 'brt_rot1' },
        };
        this.state = {
          ...this.state,
          routines: this.state.routines.map((r) => (r.id === routineId ? updated : r)),
        };
        this.broadcastRoutines();
        this.answer(socket, id, {
          routine: updated,
          webhookToken: 'brt_rot1_fake_secret',
          webhookUrl:
            existing.trigger.webhookUrl ??
            `http://127.0.0.1:3000/api/webhooks/routines/${routineId}`,
        });
        return;
      }
      case 'routines.delete': {
        const { routineId } = of as { routineId: string };
        if (!this.state.routines.some((r) => r.id === routineId)) {
          this.refuse(socket, id, 'NOT_FOUND', `Routine not found: ${routineId}`);
          return;
        }
        this.state = {
          ...this.state,
          routines: this.state.routines.filter((r) => r.id !== routineId),
        };
        this.broadcastRoutines();
        this.answer(socket, id, { deleted: true, routineId });
        return;
      }
      case 'chat.messages.list':
        this.listMessages(socket, id, (of as { sessionId: string }).sessionId);
        return;
      case 'chat.send':
        this.send(socket, id, of as ChatSendParams);
        return;
      case 'chat.stop':
        this.stop(socket, id, of as ChatStopParams);
        return;
      case 'chat.pending.interrupt':
        this.interruptPending(socket, id, (of as { sessionId: string }).sessionId);
        return;
      case 'chat.subscribe':
        this.subscribe(socket, id, of as SubscribeParams);
        return;
      default: {
        const listingRes = this.listings.handle(method, of, {
          getBots: () => this.state.bots,
          addClonedBot: (bot) => {
            this.state = {
              ...this.state,
              bots: [...this.state.bots, bot],
              messages: { ...this.state.messages, [bot.id]: [] },
            };
          },
          previewOverrides: this.listingPreviewOverrides,
        });
        if (listingRes) {
          if (listingRes.ok) this.answer(socket, id, listingRes.data);
          else this.refuse(socket, id, listingRes.code, listingRes.message, listingRes.details);
          return;
        }
        this.refuse(socket, id, 'BAD_REQUEST', `Unknown method: ${method}`);
      }
    }
  }

  private listMessages(socket: FakeSocket, id: string, sessionId: string): void {
    if (!this.hasSession(sessionId)) {
      this.refuse(socket, id, 'NOT_FOUND', `Session not found: ${sessionId}`);
      return;
    }
    this.answer(socket, id, { sessionId, messages: this.state.messages[sessionId] ?? [] });
  }

  /** Starts the Session's next turn, or joins the one its message already started. */
  private send(socket: FakeSocket, id: string, params: ChatSendParams): void {
    const { sessionId } = params;
    this.sent.push(params);
    const clientMessageId = params.clientMessageId;
    const resent = clientMessageId === undefined ? undefined : this.state.runsByMessageId[clientMessageId];
    if (resent !== undefined) {
      // The same message again: the turn it started is the answer.
      this.answer(socket, id, { runId: resent, sessionId, deduplicated: true });
      return;
    }
    const busy = this.runningTurnOf(sessionId);
    if (busy !== undefined) {
      this.pendingCount += 1;
      const pendingMessage: PendingChatMessage = {
        id: `pending-${this.pendingCount}`,
        sessionId,
        content: params.content,
        ...(params.clientMessageId ? { clientMessageId: params.clientMessageId } : {}),
        createdAt: NOW,
      };
      this.setPending(sessionId, pendingMessage);
      this.answer(socket, id, { runId: null, sessionId, queued: true, pendingMessage });
      return;
    }
    const turn = this.startTurn(params);
    this.answer(socket, id, { runId: turn.runId, sessionId });
  }

  /** Opens the Session's next turn, its first event sent to every device alike. */
  private startTurn(params: ChatSendParams): Turn {
    const { sessionId, clientMessageId } = params;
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
      sessionId,
      this.publish(turn, 'chat.run.started', {
        sessionId,
        botId: sessionId,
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

  /** Stops the Session's turn under way, keeping what it generated. */
  private stop(socket: FakeSocket, id: string, params: ChatStopParams): void {
    const { sessionId, runId } = params;
    this.stopped.push(params);
    const turn = this.runningTurnOf(sessionId);
    if (turn === undefined || (runId !== undefined && runId !== turn.runId)) {
      // Nothing is left to stop: idempotent, rather than an error.
      this.answer(socket, id, { sessionId, runId: null, stopped: false });
      return;
    }
    const reply = replyOf(turn, turn.toolCalls.map(stoppedTool));
    this.settle(
      sessionId,
      this.publish(turn, 'chat.run.cancelled', { sessionId, message: reply }),
      reply,
      'cancelled',
    );
    this.answer(socket, id, { sessionId, runId: turn.runId, stopped: true });
    this.drainPending(sessionId);
  }

  private interruptPending(socket: FakeSocket, id: string, sessionId: string): void {
    this.interrupted.push(sessionId);
    const pending = this.state.pendingBySessionId[sessionId];
    if (!pending) {
      this.answer(socket, id, {
        sessionId,
        interruptedRunId: null,
        dispatchedRunId: null,
      });
      return;
    }
    const turn = this.runningTurnOf(sessionId);
    let interruptedRunId: string | null = null;
    if (turn) {
      interruptedRunId = turn.runId;
      const reply = replyOf(turn, turn.toolCalls.map(stoppedTool));
      this.settle(
        sessionId,
        this.publish(turn, 'chat.run.cancelled', { sessionId, message: reply }),
        reply,
        'cancelled',
      );
    }
    const dispatched = this.drainPending(sessionId);
    this.answer(socket, id, {
      sessionId,
      interruptedRunId,
      dispatchedRunId: dispatched?.runId ?? null,
    });
  }

  private setPending(sessionId: string, pendingMessage: PendingChatMessage | null): void {
    const next = { ...this.state.pendingBySessionId };
    if (pendingMessage === null) {
      delete next[sessionId];
    } else {
      next[sessionId] = pendingMessage;
    }
    this.state = { ...this.state, pendingBySessionId: next };
    const frame: WsEventFrame = {
      type: 'event',
      event: 'chat.pending.updated',
      payload: { sessionId, pendingMessage },
    };
    for (const socket of this.sockets) {
      socket.deliver(frame);
    }
  }

  private drainPending(sessionId: string): Turn | null {
    const pending = this.state.pendingBySessionId[sessionId];
    if (!pending) {
      return null;
    }
    this.setPending(sessionId, null);
    return this.startTurn({
      sessionId,
      content: pending.content,
      ...(pending.clientMessageId ? { clientMessageId: pending.clientMessageId } : {}),
    });
  }

  /** Sends what the cursor says was missed, or else where the Session's run stands. */
  private subscribe(socket: FakeSocket, id: string, params: SubscribeParams): void {
    const { sessionId, runId, afterSeq } = params;
    this.subscribed.push(params);
    if (!this.hasSession(sessionId)) {
      this.refuse(socket, id, 'NOT_FOUND', `Session not found: ${sessionId}`);
      return;
    }
    const turn = this.state.turns[sessionId];
    if (turn === undefined) {
      // Never a turn: nothing to stream, and nothing stored beyond what was read.
      this.answer(socket, id, { mode: 'snapshot', sessionId, runId: null, status: null });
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
        sessionId,
        runId: turn.runId,
        toSeq: last.seq,
        active: turn.status === 'running',
      });
      for (const event of missed) {
        socket.deliver({ type: 'event', event: event.event, seq: event.seq, payload: event.payload });
      }
    } else if (turn.status === 'running') {
      // Nothing missed, yet what was streamed is not the whole of it.
      this.answer(socket, id, { mode: 'resume', sessionId, run: snapshotOf(turn, sessionId) });
    } else {
      this.answer(socket, id, { mode: 'snapshot', sessionId, runId: turn.runId, status: turn.status });
    }
  }

  private stream(
    sessionId: string,
    event: ChatRunEventName,
    delta: object,
    grow: (turn: Turn) => Turn,
  ): void {
    this.keepTurn(sessionId, this.publish(grow(this.underWay(sessionId)), event, { sessionId, ...delta }));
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

  /** Ends `turn`: its prompt and reply are what the Session stores from here on. */
  private settle(
    sessionId: string,
    turn: Turn,
    reply: ChatMessageDto,
    status: 'completed' | 'cancelled',
  ): void {
    this.keepTurn(sessionId, { ...turn, status });
    this.state = {
      ...this.state,
      messages: {
        ...this.state.messages,
        [sessionId]: [...(this.state.messages[sessionId] ?? []), turn.userMessage, reply],
      },
    };
  }

  private keepTurn(sessionId: string, turn: Turn): void {
    this.state = { ...this.state, turns: { ...this.state.turns, [sessionId]: turn } };
  }

  /** The Session's turn still going, if there is one. */
  private runningTurnOf(sessionId: string): Turn | undefined {
    const turn = this.state.turns[sessionId];
    return turn?.status === 'running' ? turn : undefined;
  }

  /** The Session's turn under way; a test asking for one where there is none is mistaken. */
  private underWay(sessionId: string): Turn {
    const turn = this.runningTurnOf(sessionId);
    if (turn === undefined) {
      throw new Error(`No turn is under way on ${sessionId}`);
    }
    return turn;
  }

  private hasSession(sessionId: string): boolean {
    return (
      this.state.bots.some((bot) => bot.id === sessionId) ||
      this.state.groups.some((group) => group.id === sessionId)
    );
  }

  private broadcastEvent(event: WsEventFrame['event'], payload: unknown): void {
    const frame: WsEventFrame = { type: 'event', event, payload };
    for (const socket of this.sockets) {
      socket.deliver(frame);
    }
  }

  private broadcastRoutines(): void {
    const frame: WsEventFrame = {
      type: 'event',
      event: 'routines.updated',
      payload: { routines: [...this.state.routines] },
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

/** A tool call still running when its turn was stopped. */
function stoppedTool(tool: ToolCallProjection): ToolCallProjection {
  return tool.status === 'running' ? { ...tool, status: 'cancelled' } : tool;
}

/** The reply a turn ends with: all it generated, and its tool calls as they ended. */
function replyOf(turn: Turn, toolCalls: readonly ToolCallProjection[]): ChatMessageDto {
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
function snapshotOf(turn: Turn, botId: string): ChatRunSnapshot {
  return {
    runId: turn.runId,
    botId,
    userMessage: turn.userMessage,
    status: turn.content.length > 0 || turn.toolCalls.length > 0 ? 'streaming' : 'thinking',
    thinking: turn.thinking,
    content: turn.content,
    toolCalls: turn.toolCalls.map((tool) => ({ ...tool })),
    seq: turn.events.at(-1)?.seq ?? 1,
  };
}
