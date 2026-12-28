import { afterEach, describe, expect, it } from 'vitest';
import type {
  BotDto,
  BotListingDetailDto,
  BotListingSnapshot,
  BotListingSummaryDto,
  ListingSafetyFinding,
  SkillDto,
  UserDto,
  WsReqFrame,
} from '@bots/protocol';
import {
  WS_READY_STATE,
  createBotsClient,
  type BotsClient,
  type ListingsPreviewResult,
  type PlatformBridge,
  type WebSocketCloseEventLike,
  type WebSocketLike,
  type WebSocketMessageEventLike,
} from '../src/index.js';

const NOW = '2026-12-23T00:00:00.000Z';

function makeBot(overrides: Partial<BotDto> = {}): BotDto {
  return {
    id: 'bot-1',
    userId: 'user-1',
    name: 'Prime',
    description: 'Default bot',
    avatar: 'spark',
    systemPrompt: 'Be helpful',
    memoryNotes: '',
    executionEnabled: true,
    webSearchEnabled: false,
    targetPreference: 'auto',
    skillIds: [],
    secretIds: [],
    isDefault: true,
    createdAt: NOW,
    updatedAt: NOW,
    ...overrides,
  };
}

function makeSnapshot(overrides: Partial<BotListingSnapshot> = {}): BotListingSnapshot {
  return {
    name: 'SQL Mentor',
    description: 'Helps write crisp SQL',
    avatar: 'compass',
    systemPrompt: 'Explain query plans clearly.',
    executionEnabled: false,
    webSearchEnabled: true,
    targetPreference: 'cloud_only',
    bundledSkills: [
      {
        name: 'EXPLAIN Analyzer',
        slug: 'explain-analyzer',
        description: 'Reads EXPLAIN output',
        content: '# EXPLAIN',
      },
    ],
    connectorDeclarations: [
      {
        name: 'Docs',
        slug: 'docs',
        transport: 'http',
        authType: 'headers',
        url: 'https://docs.example.com/mcp',
      },
    ],
    ...overrides,
  };
}

function makeListingSummary(
  overrides: Partial<BotListingSummaryDto> = {},
): BotListingSummaryDto {
  return {
    id: 'listing-1',
    authorUserId: 'author-1',
    authorDisplayName: 'Author One',
    sourceBotId: 'source-bot-1',
    name: 'SQL Mentor',
    description: 'Helps write crisp SQL',
    avatar: 'compass',
    executionEnabled: false,
    webSearchEnabled: true,
    targetPreference: 'cloud_only',
    skillCount: 1,
    connectorCount: 1,
    createdAt: NOW,
    updatedAt: NOW,
    ...overrides,
  };
}

function makeListingDetail(
  overrides: Partial<BotListingDetailDto> = {},
): BotListingDetailDto {
  const snapshot = makeSnapshot();
  return {
    ...makeListingSummary(),
    systemPrompt: snapshot.systemPrompt,
    bundledSkills: snapshot.bundledSkills,
    connectorDeclarations: snapshot.connectorDeclarations,
    ...overrides,
  };
}

function createFakeListingsServer(options?: {
  emitBotsCreatedBeforeReply?: boolean;
  previewSafetyFindings?: ListingSafetyFinding[];
}) {
  const user: UserDto = {
    id: 'user-1',
    email: 'buyer@bots.local',
    displayName: 'Buyer',
    createdAt: NOW,
  };
  const initialBot = makeBot({ id: 'bot-1' });
  const clonedBot = makeBot({
    id: 'bot-clone-1',
    name: 'SQL Mentor',
    isDefault: false,
    skillIds: ['skill-clone-1'],
    secretIds: [],
  });
  const clonedSkill: SkillDto = {
    id: 'skill-clone-1',
    name: 'EXPLAIN Analyzer',
    slug: 'explain-analyzer',
    description: 'Reads EXPLAIN output',
    content: '# EXPLAIN',
    mountedBotIds: ['bot-clone-1'],
    createdAt: NOW,
    updatedAt: NOW,
  };
  const summary = makeListingSummary();
  const detail = makeListingDetail();
  const snapshot = makeSnapshot();
  const calls: Array<{ method: string; params: unknown }> = [];

  class MockWs implements WebSocketLike {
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
          connectionId: 'conn-1',
        });
      });
    }

    emitEvent(event: string, payload: unknown): void {
      this.onmessage?.({
        data: JSON.stringify({ type: 'event', event, payload }),
      });
    }

    send(data: string): void {
      const req = JSON.parse(data) as WsReqFrame;
      calls.push({ method: req.method, params: req.params });

      const ok = (payload: unknown) => {
        this.onmessage?.({
          data: JSON.stringify({ type: 'res', id: req.id, ok: true, data: payload }),
        });
      };

      switch (req.method) {
        case 'bots.list':
          ok({ bots: [initialBot] });
          return;
        case 'groups.list':
          ok({ groups: [] });
          return;
        case 'machines.list':
          ok({ machines: [] });
          return;
        case 'connectors.list':
          ok({ connectors: [] });
          return;
        case 'routines.list':
          ok({ routines: [] });
          return;
        case 'memories.list':
          ok({ memories: [] });
          return;
        case 'artifacts.list':
          ok({ artifacts: [] });
          return;
        case 'skills.list':
          ok({ skills: [] });
          return;
        case 'chat.messages.list': {
          const { sessionId } = req.params as { sessionId: string };
          ok({ sessionId, messages: [] });
          return;
        }
        case 'chat.subscribe':
          ok({ activeRun: null });
          return;
        case 'listings.list':
          ok({ listings: [summary] });
          return;
        case 'listings.get':
          ok({ listing: detail });
          return;
        case 'listings.preview':
          ok({
            snapshot,
            safetyFindings: options?.previewSafetyFindings ?? [],
          });
          return;
        case 'listings.publish':
          ok({ listing: detail });
          return;
        case 'listings.unpublish': {
          const { listingId } = req.params as { listingId: string };
          ok({ deleted: true, listingId });
          return;
        }
        case 'listings.install':
          if (options?.emitBotsCreatedBeforeReply) {
            this.emitEvent('bots.created', { bot: clonedBot });
            this.emitEvent('skills.updated', { skills: [clonedSkill] });
          }
          ok({
            bot: clonedBot,
            clonedSkills: [clonedSkill],
            recommendedConnectors: detail.connectorDeclarations,
          });
          return;
        default:
          this.onmessage?.({
            data: JSON.stringify({
              type: 'res',
              id: req.id,
              ok: false,
              error: { code: 'NOT_FOUND', message: `Unhandled: ${req.method}` },
            }),
          });
      }
    }

    close(): void {
      this.readyState = WS_READY_STATE.CLOSED;
      this.onclose?.({ code: 1000, reason: 'closed' });
    }
  }

  const bridge: PlatformBridge = {
    fetch: async (input) => {
      const url = String(input);
      if (url.endsWith('/api/health')) {
        return new Response(JSON.stringify({ ok: true, devLoginEnabled: true }), {
          status: 200,
          headers: { 'content-type': 'application/json' },
        });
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
            ticket: 'ticket-1',
            expiresAt: new Date(Date.now() + 30_000).toISOString(),
          }),
          {
            status: 200,
            headers: { 'content-type': 'application/json' },
          },
        );
      }
      return new Response('{}', { status: 404 });
    },
    createWebSocket: () => new MockWs(),
    storage: {
      getItem: () => null,
      setItem: () => undefined,
      removeItem: () => undefined,
    },
    randomUUID: () => crypto.randomUUID(),
  };

  return { bridge, calls, summary, detail, snapshot, clonedBot, clonedSkill };
}

describe('BotsClient listings API', () => {
  let client: BotsClient | null = null;

  afterEach(() => {
    client?.dispose();
    client = null;
  });

  it('exposes list, get, preview, publish, and unpublish RPC helpers without ClientState.listings cache', async () => {
    const server = createFakeListingsServer();
    client = createBotsClient({
      baseUrl: 'http://localhost:3000',
      wsUrl: 'ws://localhost:3000/ws',
      bridge: server.bridge,
    });
    await client.initialize();

    expect('listings' in client.getState()).toBe(false);

    const listings = await client.listListings();
    expect(listings).toEqual([server.summary]);

    const detail = await client.getListing('listing-1');
    expect(detail).toEqual(server.detail);

    const preview: ListingsPreviewResult = await client.previewListing('bot-1');
    expect(preview).toEqual({
      snapshot: server.snapshot,
      safetyFindings: [],
    });

    const published = await client.publishListing('bot-1');
    expect(published).toEqual(server.detail);

    await client.unpublishListing('listing-1');

    expect(server.calls.map((c) => c.method)).toEqual(
      expect.arrayContaining([
        'listings.list',
        'listings.get',
        'listings.preview',
        'listings.publish',
        'listings.unpublish',
      ]),
    );
  });

  it('propagates blocking and warning safetyFindings from listings.preview', async () => {
    const safetyFindings: ListingSafetyFinding[] = [
      {
        kind: 'api_key',
        severity: 'block',
        location: 'bundledSkill',
        skillSlug: 'explain-analyzer',
        field: 'content',
        count: 1,
        hint: 'Provider API key or token',
      },
      {
        kind: 'email',
        severity: 'warn',
        location: 'description',
        count: 1,
        hint: 'Email address',
      },
    ];
    const server = createFakeListingsServer({
      previewSafetyFindings: safetyFindings,
    });
    client = createBotsClient({
      baseUrl: 'http://localhost:3000',
      wsUrl: 'ws://localhost:3000/ws',
      bridge: server.bridge,
    });
    await client.initialize();

    const preview: ListingsPreviewResult = await client.previewListing('bot-1');
    expect(preview).toEqual({
      snapshot: server.snapshot,
      safetyFindings,
    });
  });

  it('installs a listing, merges the cloned Bot idempotently with bots.created, and selects it', async () => {
    const server = createFakeListingsServer({
      emitBotsCreatedBeforeReply: true,
    });
    client = createBotsClient({
      baseUrl: 'http://localhost:3000',
      wsUrl: 'ws://localhost:3000/ws',
      bridge: server.bridge,
    });
    await client.initialize();

    const result = await client.installListing('listing-1');
    expect(result).toEqual({
      bot: server.clonedBot,
      clonedSkills: [server.clonedSkill],
      recommendedConnectors: server.detail.connectorDeclarations,
    });

    const state = client.getState();
    const matchingBots = state.bots.filter((b) => b.id === server.clonedBot.id);
    expect(matchingBots).toHaveLength(1);
    expect(state.selectedSessionId).toBe(server.clonedBot.id);
  });

  it('adds the cloned Bot to state even when bots.created event has not arrived yet', async () => {
    const server = createFakeListingsServer({
      emitBotsCreatedBeforeReply: false,
    });
    client = createBotsClient({
      baseUrl: 'http://localhost:3000',
      wsUrl: 'ws://localhost:3000/ws',
      bridge: server.bridge,
    });
    await client.initialize();

    await client.installListing('listing-1');
    const state = client.getState();
    expect(state.bots.map((b) => b.id)).toEqual(['bot-1', 'bot-clone-1']);
    expect(state.selectedSessionId).toBe('bot-clone-1');
  });
});
