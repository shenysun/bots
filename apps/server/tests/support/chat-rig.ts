import { randomUUID } from 'node:crypto';
import { createBotsClient, type BotsClient } from '@bots/client-core';
import type { ChatRunStatus } from '@bots/protocol';
import { buildServer, type BotsServerContext } from '../../src/app.js';
import { hashPassword } from '../../src/auth/password.js';
import { parseServerEnv, type ServerEnv } from '../../src/config/env.js';
import type { GroupResponderRouter } from '../../src/orchestrator/group-router.js';
import { InMemoryBotsRepository } from '../../src/repositories/memory-repository.js';
import {
  createRecordingPlatformBridge,
  type WireLog,
} from './node-platform-bridge.js';
import { ControlledInferenceRunner } from './controlled-inference-runner.js';
import { waitFor } from './async.js';

const PASSWORD = 'password123';

export interface ChatRigOptions {
  /** How long a Session keeps its lease once it is idle. */
  readonly leaseTtlMs?: number;
  /** How long a client waits before it reconnects. */
  readonly reconnectDelayMs?: number;
  /** How long a finished run's events are kept in memory. */
  readonly bufferRetentionMs?: number;
  /** Runs against the repository before the server starts. */
  readonly seed?: (setup: SeededSetup) => Promise<void>;
  /** Optional custom router for group chats without explicit @mentions. */
  readonly groupResponderRouter?: GroupResponderRouter;
  readonly routineNowMs?: () => number;
  readonly routinePollIntervalMs?: number;
  readonly routineRetryIntervalMs?: number;
  readonly routineMaxRetryWindowMs?: number;
  /** Optional stubbed fetch for the default direct-HTTP group router. */
  readonly groupRouterFetchFn?: typeof globalThis.fetch;
  readonly channelFetchFn?: typeof globalThis.fetch;
  readonly disableChannelStartup?: boolean;
  readonly disableDigestStartup?: boolean;
  readonly digestNowMs?: () => number;
  readonly telegramPollTimeoutSec?: number;
  readonly telegramBackoffBaseMs?: number;
  /** Optional env overrides for server configuration. */
  readonly envOverrides?: Readonly<Record<string, string | undefined>>;
}

/** An account in the repository, ready to be signed in to. */
export interface SeededSetup {
  readonly repository: InMemoryBotsRepository;
  readonly credentials: Credentials;
  readonly userId: string;
  readonly botId: string;
  /** The Session id (equals botId in 1-Bot-1-Session). */
  readonly sessionId: string;
}

export interface Credentials {
  readonly email: string;
  readonly password: string;
}

/** A device signed in to the account, and what crossed its connections. */
export interface Device {
  readonly client: BotsClient;
  readonly wire: WireLog;
  /** Cuts its connection, as a lost network does, and waits for it to notice. */
  dropConnection(): Promise<void>;
}

export interface ChatRig extends SeededSetup {
  readonly server: BotsServerContext;
  readonly runner: ControlledInferenceRunner;
  /** The device signed in to the account first. */
  readonly first: Device;
  /** Signs another device in to the same account. */
  openDevice(): Promise<Device>;
  close(): Promise<void>;
}

/**
 * A server with its turns played by the test, and a device signed in to an
 * account that starts with a Bot and a Thread.
 */
export async function startChatRig(
  options: ChatRigOptions = {},
): Promise<ChatRig> {
  const setup = await seedAccount();
  await options.seed?.(setup);

  const runner = new ControlledInferenceRunner();
  const server = await buildServer({
    env: chatTestEnv(options),
    repository: setup.repository,
    inferenceRunner: runner,
    groupResponderRouter: options.groupResponderRouter,
    routineNowMs: options.routineNowMs,
    routinePollIntervalMs: options.routinePollIntervalMs,
    routineRetryIntervalMs: options.routineRetryIntervalMs,
    routineMaxRetryWindowMs: options.routineMaxRetryWindowMs,
    groupRouterFetchFn: options.groupRouterFetchFn,
    channelFetchFn: options.channelFetchFn,
    disableChannelStartup: options.disableChannelStartup,
    disableDigestStartup: options.disableDigestStartup ?? true,
    digestNowMs: options.digestNowMs,
    telegramPollTimeoutSec: options.telegramPollTimeoutSec,
    telegramBackoffBaseMs: options.telegramBackoffBaseMs,
  });
  await server.app.listen({ port: 0, host: '127.0.0.1' });
  const urls = urlsOf(server);

  const devices: Device[] = [];
  const openDevice = async (): Promise<Device> => {
    const device = connectDevice(urls, options.reconnectDelayMs);
    devices.push(device);
    await device.client.login(setup.credentials);
    return device;
  };
  const first = await openDevice();

  return {
    ...setup,
    server,
    runner,
    first,
    openDevice,
    close: async () => {
      for (const device of devices) {
        device.client.dispose();
      }
      await server.app.close();
    },
  };
}

async function seedAccount(): Promise<SeededSetup> {
  const repository = new InMemoryBotsRepository();
  const credentials = {
    email: `run-${randomUUID()}@bots.local`,
    password: PASSWORD,
  };
  const { user, defaultBot } =
    await repository.createUserWithDefaultBot({
      email: credentials.email,
      passwordHash: await hashPassword(credentials.password),
      displayName: 'Run Tester',
    });
  return {
    repository,
    credentials,
    userId: user.id,
    botId: defaultBot.id,
    sessionId: defaultBot.id,
  };
}

/**
 * Settings under which a run's liveness is settled quickly, yet with a wide
 * margin: it heartbeats every 50ms, is stale after five seconds, and is swept
 * every 100ms.
 */
function chatTestEnv(options: ChatRigOptions): ServerEnv {
  return parseServerEnv({
    NODE_ENV: 'test',
    HOST: '127.0.0.1',
    PORT: '0',
    SESSION_SECRET: 'test-session-secret-must-be-long-enough',
    ENABLE_DEV_LOGIN: 'true',
    BOTS_LLM_MODEL: 'claude-sonnet-4-6',
    BOTS_RUN_HEARTBEAT_INTERVAL_MS: '50',
    BOTS_RUN_STALE_THRESHOLD_MS: '5000',
    BOTS_RUN_SWEEP_INTERVAL_MS: '100',
    BOTS_SESSION_LEASE_TTL_MS: `${options.leaseTtlMs ?? 60_000}`,
    BOTS_RUN_BUFFER_RETENTION_MS: `${options.bufferRetentionMs ?? 60_000}`,
    ...options.envOverrides,
  });
}

interface ServerUrls {
  readonly baseUrl: string;
  readonly wsUrl: string;
}

function urlsOf(server: BotsServerContext): ServerUrls {
  const address = server.app.server.address();
  if (address === null || typeof address === 'string') {
    throw new Error('The server is not listening on a TCP port');
  }
  return {
    baseUrl: `http://127.0.0.1:${address.port}`,
    wsUrl: `ws://127.0.0.1:${address.port}/ws`,
  };
}

function connectDevice(
  urls: ServerUrls,
  reconnectDelayMs: number | undefined,
): Device {
  const { bridge, wire } = createRecordingPlatformBridge();
  const client = createBotsClient({
    baseUrl: urls.baseUrl,
    wsUrl: urls.wsUrl,
    bridge,
    heartbeatIntervalMs: 0,
    baseReconnectDelayMs: reconnectDelayMs,
  });
  return { client, wire, dropConnection: () => cutConnection(client, wire) };
}

async function cutConnection(client: BotsClient, wire: WireLog): Promise<void> {
  const socket = wire.sockets.at(-1);
  if (socket === undefined) {
    throw new Error('The device has no connection to cut');
  }
  socket.terminate();
  await waitFor(() => client.getState().wsStatus === 'reconnecting');
}

/**
 * Sends `content` to the Session over the device's connection, without the
 * client's own handling of the answer.
 */
export function sendOn(
  client: BotsClient,
  sessionId: string,
  content: string,
  clientMessageId?: string,
) {
  return client.ws.call('chat.send', {
    sessionId,
    content,
    ...(clientMessageId === undefined ? {} : { clientMessageId }),
  });
}

/** The run the device is following on the Session, if any. */
export function runOf(client: BotsClient, sessionId: string) {
  return client.getState().activeRunBySessionId[sessionId];
}

/** The messages the device shows for the Session. */
export function messagesOf(client: BotsClient, sessionId: string) {
  return client.getState().messagesBySessionId[sessionId] ?? [];
}

/** Resolves once the client is back on line, and what it shows says `so`. */
export function reconnected(
  client: BotsClient,
  so: () => boolean,
): Promise<void> {
  return waitFor(() => client.getState().wsStatus === 'connected' && so());
}

/** The run as the server has it on record; a run without one is a mistake. */
export async function recordOf(rig: ChatRig, runId: string) {
  const record = await rig.repository.findChatRunById(runId);
  if (record === null) {
    throw new Error(`Run ${runId} has no record`);
  }
  return record;
}

/** Resolves once the run's record says it ended with `status`. */
export async function settledAs(
  rig: ChatRig,
  runId: string,
  status: ChatRunStatus,
): Promise<void> {
  await waitFor(async () => (await recordOf(rig, runId)).status === status);
}

/** Resolves once the run's heartbeat is later than `before`. */
export async function heartbeatPast(
  rig: ChatRig,
  runId: string,
  before: Date,
): Promise<void> {
  await waitFor(
    async () =>
      (await recordOf(rig, runId)).heartbeatAt.getTime() > before.getTime(),
  );
}

/**
 * Claims a run in the name of a server that stopped heartbeating a while
 * ago: one the next sweep closes.
 */
export async function claimLostRun(
  setup: Pick<SeededSetup, 'repository' | 'userId' | 'botId'>,
  runId: string,
  sessionId: string,
): Promise<void> {
  await setup.repository.claimChatRun({
    runId,
    sessionId,
    botId: setup.botId,
    userId: setup.userId,
    clientMessageId: null,
    ownerInstanceId: 'lost-instance',
    now: new Date(Date.now() - 60_000),
  });
}
