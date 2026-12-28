import { randomUUID } from 'node:crypto';
import type { AddressInfo } from 'node:net';
import { afterEach, describe, expect, it, vi } from 'vitest';
import WebSocket from 'ws';
import {
  ListingSecretBlockedDetailsSchema,
  ListingsPreviewResultSchema,
  type BotListingDetailDto,
  type BotListingSnapshot,
  type ListingSafetyFinding,
  type WsFrame,
} from '@bots/protocol';
import { buildServer, type BotsServerContext } from '../src/app.js';
import { parseServerEnv } from '../src/config/env.js';
import {
  botsBotConnectors,
  botsBotListings,
  botsBotSkills,
  botsBots,
  botsSkills,
  botsUsers,
} from '../src/db/schema.js';
import { InMemoryBotsRepository } from '../src/repositories/memory-repository.js';
import { MysqlListingStore } from '../src/repositories/mysql-listings.js';
import { MySqlBotsRepository } from '../src/repositories/mysql-repository.js';
import {
  ListingSecretBlockedError,
  type BotsRepository,
} from '../src/repositories/types.js';

// Assemble synthetic credentials dynamically so repo secret-scanning guardrails
// never flag static literals in test source files.
const SYNTHETIC_ANTHROPIC_KEY = [
  'sk',
  'ant',
  'api03',
  'aBcDeFgHiJkLmNoPqRsTuVwXyZ1234',
].join('-');
const SYNTHETIC_GITHUB_TOKEN = [
  'ghp',
  '1234567890abcdef1234567890abcdef1234',
].join('_');
const SYNTHETIC_AWS_KEY = ['AKIA', '1234567890ABCDEF'].join('');
const SYNTHETIC_SLACK_TOKEN = [
  'xoxb',
  '123456789012',
  '123456789012',
  'aBcDeFgHiJkLmNoPqRsTuV',
].join('-');
const SYNTHETIC_PEM_KEY = [
  '-----BEGIN RSA PRIVATE KEY-----',
  'MIIEpAIBAAKCAQEA0Z3VS5JJcds3xfn/ygWyF8PbnGy0AHB7Mhgw',
  '-----END RSA PRIVATE KEY-----',
].join('\n');
const SYNTHETIC_DB_URL = [
  'postgres://',
  'admin',
  ':',
  's3cr3tP4ssword!',
  '@db.prod.example.com/app',
].join('');

interface RawWsResponse<T> {
  readonly ok: true;
  readonly data: T;
}

interface RawWsErrorResponse {
  readonly ok: false;
  readonly code: string;
  readonly message: string;
  readonly details?: unknown;
}

interface RawWsSession {
  request: <T = unknown>(
    method: string,
    params?: Record<string, unknown>,
  ) => Promise<RawWsResponse<T> | RawWsErrorResponse>;
  close: () => void;
}

async function openRawWs(wsUrl: string, ticket: string): Promise<RawWsSession> {
  const ws = new WebSocket(`${wsUrl}?ticket=${encodeURIComponent(ticket)}`);
  const pending = new Map<
    string,
    (res: RawWsResponse<unknown> | RawWsErrorResponse) => void
  >();

  await new Promise<void>((resolve, reject) => {
    let settled = false;
    ws.once('error', (err) => {
      if (!settled) {
        settled = true;
        reject(err);
      }
    });
    ws.once('close', (code, reason) => {
      if (!settled) {
        settled = true;
        reject(
          new Error(
            `WS closed before ready (${code}: ${reason.toString('utf8')})`,
          ),
        );
      }
    });
    ws.on('message', (raw) => {
      const frame = JSON.parse(raw.toString('utf8')) as WsFrame;
      if (frame.type === 'event' && frame.event === 'connection.ready' && !settled) {
        settled = true;
        resolve();
      } else if (frame.type === 'res') {
        const resolver = pending.get(frame.id);
        if (!resolver) return;
        pending.delete(frame.id);
        if (frame.ok) {
          resolver({ ok: true, data: frame.data });
        } else {
          resolver({
            ok: false,
            code: frame.error?.code ?? 'UNKNOWN',
            message: frame.error?.message ?? 'Unknown error',
            ...(frame.error?.details !== undefined
              ? { details: frame.error.details }
              : {}),
          });
        }
      }
    });
  });

  return {
    request<T = unknown>(method: string, params: Record<string, unknown> = {}) {
      const id = randomUUID();
      return new Promise<RawWsResponse<T> | RawWsErrorResponse>((resolve) => {
        pending.set(id, (res) =>
          resolve(res as RawWsResponse<T> | RawWsErrorResponse),
        );
        ws.send(JSON.stringify({ type: 'req', id, method, params }));
      });
    },
    close: () => ws.close(),
  };
}

function cookieFromSetCookie(res: Response): string {
  const setCookies =
    typeof res.headers.getSetCookie === 'function'
      ? res.headers.getSetCookie()
      : [];
  return setCookies
    .map((raw) => raw.split(';')[0]?.trim() ?? '')
    .filter(Boolean)
    .join('; ');
}

async function registerAndConnect(
  baseUrl: string,
  wsUrl: string,
  email: string,
  displayName: string,
) {
  const regRes = await fetch(`${baseUrl}/api/auth/register`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ email, password: 'password123', displayName }),
  });
  expect(regRes.status).toBe(201);
  const cookie = cookieFromSetCookie(regRes);
  const regBody = (await regRes.json()) as { user: { id: string } };

  const ticketRes = await fetch(`${baseUrl}/api/auth/ws-ticket`, {
    method: 'POST',
    headers: { cookie },
  });
  expect(ticketRes.status).toBe(200);
  const { ticket } = (await ticketRes.json()) as { ticket: string };
  const ws = await openRawWs(wsUrl, ticket);
  return { userId: regBody.user.id, ws };
}

describe('Bot Listing WS secret gate seam', () => {
  let ctx: BotsServerContext | null = null;
  const openSockets: RawWsSession[] = [];

  afterEach(async () => {
    for (const s of openSockets.splice(0)) {
      s.close();
    }
    if (ctx) {
      await ctx.app.close();
      ctx = null;
    }
  });

  async function bootServer() {
    const repository = new InMemoryBotsRepository();
    const env = parseServerEnv({
      NODE_ENV: 'test',
      PORT: '0',
      DATABASE_URL: 'mysql://test:test@localhost:3306/bots_test',
      SESSION_SECRET: 'test-session-secret-32-chars-minimum!!',
    });
    ctx = await buildServer({ env, repository });
    await ctx.app.listen({ port: 0, host: '127.0.0.1' });
    const addr = ctx.app.server.address() as AddressInfo;
    return {
      repository,
      baseUrl: `http://127.0.0.1:${addr.port}`,
      wsUrl: `ws://127.0.0.1:${addr.port}/ws`,
    };
  }

  it.each([
    {
      label: 'Bot name',
      secret: SYNTHETIC_AWS_KEY,
      expectedKind: 'api_key' as const,
      expectedLocation: 'name' as const,
      setup: async (repo: BotsRepository, userId: string, botId: string) => {
        await repo.updateBot(botId, userId, {
          name: `Ops ${SYNTHETIC_AWS_KEY}`,
        });
      },
    },
    {
      label: 'Bot description',
      secret: SYNTHETIC_GITHUB_TOKEN,
      expectedKind: 'api_key' as const,
      expectedLocation: 'description' as const,
      setup: async (repo: BotsRepository, userId: string, botId: string) => {
        await repo.updateBot(botId, userId, {
          description: `Uses ${SYNTHETIC_GITHUB_TOKEN} for git`,
        });
      },
    },
    {
      label: 'Bot systemPrompt',
      secret: SYNTHETIC_ANTHROPIC_KEY,
      expectedKind: 'api_key' as const,
      expectedLocation: 'systemPrompt' as const,
      setup: async (repo: BotsRepository, userId: string, botId: string) => {
        await repo.updateBot(botId, userId, {
          systemPrompt: `Call API with ${SYNTHETIC_ANTHROPIC_KEY}`,
        });
      },
    },
    {
      label: 'bundled Skill name',
      secret: SYNTHETIC_SLACK_TOKEN,
      expectedKind: 'api_key' as const,
      expectedLocation: 'bundledSkill' as const,
      expectedSkillSlug: 'slack-helper',
      expectedField: 'name' as const,
      setup: async (repo: BotsRepository, userId: string, botId: string) => {
        await repo.createSkill({
          userId,
          name: `Slack ${SYNTHETIC_SLACK_TOKEN}`,
          slug: 'slack-helper',
          description: 'Posts summaries',
          content: '# Slack Helper\nUse configured connector.',
          mountBotIds: [botId],
        });
      },
    },
    {
      label: 'bundled Skill description',
      secret: SYNTHETIC_DB_URL,
      expectedKind: 'url_credentials' as const,
      expectedLocation: 'bundledSkill' as const,
      expectedSkillSlug: 'db-helper',
      expectedField: 'description' as const,
      setup: async (repo: BotsRepository, userId: string, botId: string) => {
        await repo.createSkill({
          userId,
          name: 'DB Helper',
          slug: 'db-helper',
          description: `Connects to ${SYNTHETIC_DB_URL}`,
          content: '# DB Helper\nRun read-only queries.',
          mountBotIds: [botId],
        });
      },
    },
    {
      label: 'bundled Skill content',
      secret: SYNTHETIC_PEM_KEY,
      expectedKind: 'private_key' as const,
      expectedLocation: 'bundledSkill' as const,
      expectedSkillSlug: 'ssh-helper',
      expectedField: 'content' as const,
      setup: async (repo: BotsRepository, userId: string, botId: string) => {
        await repo.createSkill({
          userId,
          name: 'SSH Helper',
          slug: 'ssh-helper',
          description: 'Remote deploy guide',
          content: `# SSH\n\`\`\`\n${SYNTHETIC_PEM_KEY}\n\`\`\``,
          mountBotIds: [botId],
        });
      },
    },
  ])(
    'reports blocking finding on preview and rejects publish for secret in $label without echoing raw secret',
    async ({
      secret,
      expectedKind,
      expectedLocation,
      expectedSkillSlug,
      expectedField,
      setup,
    }) => {
      const { repository, baseUrl, wsUrl } = await bootServer();
      const author = await registerAndConnect(
        baseUrl,
        wsUrl,
        'author@bots.local',
        'Author Alice',
      );
      openSockets.push(author.ws);

      const [bot] = await repository.listBotsByUserId(author.userId);
      expect(bot).toBeDefined();
      await setup(repository, author.userId, bot!.id);

      const previewRes = await author.ws.request<{
        snapshot: BotListingSnapshot;
        safetyFindings?: ListingSafetyFinding[];
      }>('listings.preview', { botId: bot!.id });
      expect(previewRes.ok).toBe(true);
      if (!previewRes.ok) return;

      const parsedPreview = ListingsPreviewResultSchema.safeParse(
        previewRes.data,
      );
      expect(parsedPreview.success).toBe(true);
      const expectedFinding: Partial<ListingSafetyFinding> = {
        kind: expectedKind,
        severity: 'block',
        location: expectedLocation,
        count: 1,
        ...(expectedSkillSlug ? { skillSlug: expectedSkillSlug } : {}),
        ...(expectedField ? { field: expectedField } : {}),
      };
      expect(previewRes.data.safetyFindings).toEqual(
        expect.arrayContaining([expect.objectContaining(expectedFinding)]),
      );
      expect(JSON.stringify(previewRes.data.safetyFindings)).not.toContain(
        secret,
      );

      const publishRes = await author.ws.request('listings.publish', {
        botId: bot!.id,
      });
      expect(publishRes.ok).toBe(false);
      if (publishRes.ok) return;

      expect(publishRes.code).toBe('VALIDATION_ERROR');
      expect(publishRes.message).not.toContain(secret);

      const parsedDetails = ListingSecretBlockedDetailsSchema.safeParse(
        publishRes.details,
      );
      expect(parsedDetails.success).toBe(true);
      if (parsedDetails.success) {
        expect(parsedDetails.data.findings).toEqual(
          expect.arrayContaining([expect.objectContaining(expectedFinding)]),
        );
      }
      expect(JSON.stringify(publishRes.details)).not.toContain(secret);
      expect(await repository.listListings()).toHaveLength(0);
    },
  );

  it('reports soft PII as warn on preview and still allows listings.publish', async () => {
    const { repository, baseUrl, wsUrl } = await bootServer();
    const author = await registerAndConnect(
      baseUrl,
      wsUrl,
      'pii@bots.local',
      'Author PII',
    );
    openSockets.push(author.ws);

    const [bot] = await repository.listBotsByUserId(author.userId);
    await repository.updateBot(bot!.id, author.userId, {
      name: 'Support Helper',
      description: 'Contact support@example.com or +1-415-555-0199',
      systemPrompt: 'Health endpoint: http://10.0.0.15:8080/health',
    });

    const previewRes = await author.ws.request<{
      snapshot: BotListingSnapshot;
      safetyFindings?: ListingSafetyFinding[];
    }>('listings.preview', { botId: bot!.id });
    expect(previewRes.ok).toBe(true);
    if (!previewRes.ok) return;

    expect(previewRes.data.safetyFindings).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          kind: 'email',
          severity: 'warn',
          location: 'description',
        }),
        expect.objectContaining({
          kind: 'phone',
          severity: 'warn',
          location: 'description',
        }),
        expect.objectContaining({
          kind: 'private_url',
          severity: 'warn',
          location: 'systemPrompt',
        }),
      ]),
    );
    expect(
      previewRes.data.safetyFindings?.every((f) => f.severity === 'warn'),
    ).toBe(true);

    const publishRes = await author.ws.request<{ listing: BotListingDetailDto }>(
      'listings.publish',
      { botId: bot!.id },
    );
    expect(publishRes.ok).toBe(true);
    if (publishRes.ok) {
      expect(publishRes.data.listing.name).toBe('Support Helper');
    }
    expect(await repository.listListings()).toHaveLength(1);
  });

  it('eliminates TOCTOU: rejects publish when a secret is added after a clean preview', async () => {
    const { repository, baseUrl, wsUrl } = await bootServer();
    const author = await registerAndConnect(
      baseUrl,
      wsUrl,
      'toctou@bots.local',
      'Author TOCTOU',
    );
    openSockets.push(author.ws);

    const [bot] = await repository.listBotsByUserId(author.userId);
    await repository.updateBot(bot!.id, author.userId, {
      name: 'Clean Bot',
      systemPrompt: 'Safe instructions.',
    });

    const previewRes = await author.ws.request<{
      snapshot: BotListingSnapshot;
      safetyFindings?: ListingSafetyFinding[];
    }>('listings.preview', { botId: bot!.id });
    expect(previewRes.ok).toBe(true);
    if (previewRes.ok) {
      expect(previewRes.data.safetyFindings).toEqual([]);
    }

    // Mutate after preview before publish
    await repository.updateBot(bot!.id, author.userId, {
      systemPrompt: `Injected after preview: ${SYNTHETIC_ANTHROPIC_KEY}`,
    });

    const publishRes = await author.ws.request('listings.publish', {
      botId: bot!.id,
    });
    expect(publishRes.ok).toBe(false);
    if (!publishRes.ok) {
      expect(publishRes.code).toBe('VALIDATION_ERROR');
      const parsed = ListingSecretBlockedDetailsSchema.safeParse(
        publishRes.details,
      );
      expect(parsed.success).toBe(true);
      if (parsed.success) {
        expect(parsed.data.findings).toEqual([
          expect.objectContaining({
            kind: 'api_key',
            severity: 'block',
            location: 'systemPrompt',
          }),
        ]);
      }
    }
    expect(await repository.listListings()).toHaveLength(0);
  });
});

const mysqlTestUrl = process.env.BOTS_TEST_MYSQL_URL;
const repoBackends: Array<{ label: string; createRepo: () => BotsRepository }> =
  [
    {
      label: 'InMemoryBotsRepository',
      createRepo: () => new InMemoryBotsRepository(),
    },
    ...(mysqlTestUrl
      ? [
          {
            label: 'MySqlBotsRepository',
            createRepo: () => new MySqlBotsRepository(mysqlTestUrl),
          },
        ]
      : []),
  ];

describe.each(repoBackends)('Listing repository secret gate ($label)', ({ createRepo }) => {
  let repo: BotsRepository | null = null;

  afterEach(async () => {
    if (repo) {
      await repo.close();
      repo = null;
    }
  });

  it('throws ListingSecretBlockedError with blocking findings only and writes no listing', async () => {
    repo = createRepo();
    const { user, defaultBot } = await repo.createUserWithDefaultBot({
      email: `gate-${randomUUID()}@bots.local`,
      passwordHash: 'hash',
      displayName: 'Gate Author',
    });

    await repo.updateBot(defaultBot.id, user.id, {
      description: 'Contact ops@example.com for support',
      systemPrompt: `Never leak ${SYNTHETIC_ANTHROPIC_KEY}`,
    });

    let caught: unknown;
    try {
      await repo.publishListing(defaultBot.id, user.id);
    } catch (err) {
      caught = err;
    }

    expect(caught).toBeInstanceOf(ListingSecretBlockedError);
    const blocked = caught as ListingSecretBlockedError;
    expect(blocked.findings).toEqual([
      expect.objectContaining({
        kind: 'api_key',
        severity: 'block',
        location: 'systemPrompt',
      }),
    ]);
    expect(blocked.message).not.toContain(SYNTHETIC_ANTHROPIC_KEY);
    expect(JSON.stringify(blocked.findings)).not.toContain(
      SYNTHETIC_ANTHROPIC_KEY,
    );

    const listings = await repo.listListings();
    expect(listings.filter((l) => l.authorUserId === user.id)).toHaveLength(0);
  });
});

describe('MysqlListingStore transaction-scoped secret gate', () => {
  function createFakeMysqlDb(options: {
    botSystemPrompt: string;
    skillContent?: string;
  }) {
    const now = new Date('2026-12-26T00:00:00.000Z');
    const insertValuesSpy = vi.fn().mockResolvedValue(undefined);
    const skillId = 'skill-tx-1';
    const hasSkill = options.skillContent !== undefined;

    const queryResultForTable = (table: unknown): unknown[] => {
      if (table === botsUsers) {
        return [{ id: 'user-tx-1', displayName: 'Tx Author' }];
      }
      if (table === botsBots) {
        return [
          {
            id: 'bot-tx-1',
            userId: 'user-tx-1',
            name: 'Tx Bot',
            description: 'Contact owner@example.com',
            avatar: 'sparkles',
            systemPrompt: options.botSystemPrompt,
            memoryNotes: '',
            executionEnabled: false,
            webSearchEnabled: false,
            targetPreference: 'auto',
            preferredMachineId: null,
            modelTier: null,
            maxStepsPerRun: null,
            maxSpendCents: null,
            isDefault: true,
            sdkSessionId: null,
            archivedAt: null,
            deletedAt: null,
            createdAt: now,
            updatedAt: now,
          },
        ];
      }
      if (table === botsBotSkills) {
        return hasSkill ? [{ skillId }] : [];
      }
      if (table === botsSkills) {
        return hasSkill
          ? [
              {
                id: skillId,
                userId: 'user-tx-1',
                name: 'Tx Skill',
                slug: 'tx-skill',
                description: 'Bundled skill',
                content: options.skillContent,
                deletedAt: null,
                createdAt: now,
                updatedAt: now,
              },
            ]
          : [];
      }
      if (table === botsBotConnectors) {
        return [];
      }
      if (table === botsBotListings) {
        return [{ count: 0 }];
      }
      return [];
    };

    const makeChain = (rows: unknown[]) => {
      const chain = {
        where: () => chain,
        for: () => chain,
        limit: () => Promise.resolve(rows),
        then: (
          resolve: (value: unknown[]) => unknown,
          reject?: (reason: unknown) => unknown,
        ) => Promise.resolve(rows).then(resolve, reject),
      };
      return chain;
    };

    const tx = {
      select: () => ({
        from: (table: unknown) => makeChain(queryResultForTable(table)),
      }),
      insert: () => ({
        values: insertValuesSpy,
      }),
    };

    const db = {
      transaction: vi.fn(async (cb: (txArg: typeof tx) => Promise<unknown>) =>
        cb(tx),
      ),
    };

    return {
      db: db as unknown as ConstructorParameters<typeof MysqlListingStore>[0],
      transactionSpy: db.transaction,
      insertValuesSpy,
    };
  }

  it('throws ListingSecretBlockedError inside transaction before any insert when bundled skill has a secret', async () => {
    const { db, transactionSpy, insertValuesSpy } = createFakeMysqlDb({
      botSystemPrompt: 'Clean prompt.',
      skillContent: `Use token ${SYNTHETIC_GITHUB_TOKEN} to authenticate.`,
    });
    const store = new MysqlListingStore(db);

    let caught: unknown;
    try {
      await store.publishListing('bot-tx-1', 'user-tx-1');
    } catch (err) {
      caught = err;
    }

    expect(transactionSpy).toHaveBeenCalledTimes(1);
    expect(caught).toBeInstanceOf(ListingSecretBlockedError);
    expect((caught as ListingSecretBlockedError).findings).toEqual([
      expect.objectContaining({
        kind: 'api_key',
        severity: 'block',
        location: 'bundledSkill',
        skillSlug: 'tx-skill',
        field: 'content',
      }),
    ]);
    expect(insertValuesSpy).not.toHaveBeenCalled();
  });

  it('commits insert inside transaction when snapshot contains only soft PII warnings', async () => {
    const { db, transactionSpy, insertValuesSpy } = createFakeMysqlDb({
      botSystemPrompt: 'Internal docs: http://192.168.1.20/docs',
    });
    const store = new MysqlListingStore(db);

    const published = await store.publishListing('bot-tx-1', 'user-tx-1');

    expect(transactionSpy).toHaveBeenCalledTimes(1);
    expect(insertValuesSpy).toHaveBeenCalledTimes(1);
    expect(published.name).toBe('Tx Bot');
  });
});
