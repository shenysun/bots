import { randomUUID } from 'node:crypto';
import type { AddressInfo } from 'node:net';
import { afterEach, describe, expect, it } from 'vitest';
import WebSocket from 'ws';
import {
  MAX_LISTINGS_PER_USER,
  MAX_SKILLS_PER_USER,
  type BotDto,
  type BotListingDetailDto,
  type BotListingSnapshot,
  type BotListingSummaryDto,
  type SkillDto,
  type WsFrame,
} from '@bots/protocol';
import { buildServer, type BotsServerContext } from '../src/app.js';
import { parseServerEnv } from '../src/config/env.js';
import { InMemoryBotsRepository } from '../src/repositories/memory-repository.js';

interface RawWsSession {
  ws: WebSocket;
  events: Array<{
    event: string;
    payload: unknown;
    onObserve?: unknown;
  }>;
  request: <T = unknown>(
    method: string,
    params?: Record<string, unknown>,
  ) => Promise<
    { ok: true; data: T } | { ok: false; code: string; message: string }
  >;
  close: () => void;
}

async function openRawWs(
  wsUrl: string,
  ticket: string,
  onEvent?: (frame: { event: string; payload: unknown }) => unknown,
): Promise<RawWsSession> {
  const ws = new WebSocket(`${wsUrl}?ticket=${encodeURIComponent(ticket)}`);
  const events: RawWsSession['events'] = [];
  const pending = new Map<
    string,
    (
      res:
        | { ok: true; data: unknown }
        | { ok: false; code: string; message: string },
    ) => void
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
      if (frame.type === 'event') {
        const observation = onEvent?.({
          event: frame.event,
          payload: frame.payload,
        });
        events.push({
          event: frame.event,
          payload: frame.payload,
          ...(observation !== undefined ? { onObserve: observation } : {}),
        });
        if (frame.event === 'connection.ready' && !settled) {
          settled = true;
          resolve();
        }
      } else if (frame.type === 'res') {
        const resolver = pending.get(frame.id);
        if (resolver) {
          pending.delete(frame.id);
          if (frame.ok) {
            resolver({ ok: true, data: frame.data });
          } else {
            resolver({
              ok: false,
              code: frame.error?.code ?? 'UNKNOWN',
              message: frame.error?.message ?? 'Unknown error',
            });
          }
        }
      }
    });
  });

  return {
    ws,
    events,
    request<T = unknown>(
      method: string,
      params: Record<string, unknown> = {},
    ) {
      const id = randomUUID();
      return new Promise<
        { ok: true; data: T } | { ok: false; code: string; message: string }
      >((resolve) => {
        pending.set(id, (res) =>
          resolve(
            res as
              | { ok: true; data: T }
              | { ok: false; code: string; message: string },
          ),
        );
        ws.send(JSON.stringify({ type: 'req', id, method, params }));
      });
    },
    close: () => {
      ws.close();
    },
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
  onEvent?: (frame: { event: string; payload: unknown }) => unknown,
): Promise<{
  userId: string;
  cookie: string;
  ws: RawWsSession;
}> {
  const regRes = await fetch(`${baseUrl}/api/auth/register`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({
      email,
      password: 'password123',
      displayName,
    }),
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

  const ws = await openRawWs(wsUrl, ticket, onEvent);
  return { userId: regBody.user.id, cookie, ws };
}

describe('Bot Listing WebSocket RPC seam', () => {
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
    const baseUrl = `http://127.0.0.1:${addr.port}`;
    const wsUrl = `ws://127.0.0.1:${addr.port}/ws`;
    return { repository, baseUrl, wsUrl };
  }

  it('previews, publishes, lists/gets cross-user, and unpublishes without global broadcasts', async () => {
    const { repository, baseUrl, wsUrl } = await bootServer();
    const author = await registerAndConnect(
      baseUrl,
      wsUrl,
      'author@bots.local',
      'Author Alice',
    );
    const viewer = await registerAndConnect(
      baseUrl,
      wsUrl,
      'viewer@bots.local',
      'Viewer Bob',
    );
    openSockets.push(author.ws, viewer.ws);

    const [authorBot] = await repository.listBotsByUserId(author.userId);
    expect(authorBot).toBeDefined();
    await repository.updateBot(authorBot!.id, author.userId, {
      name: 'Research Pro',
      description: 'Deep web research helper',
      systemPrompt: 'Cite every source carefully.',
      memoryNotes: 'PRIVATE_MEMORY_NOTE_SHOULD_NOT_LEAK',
      executionEnabled: true,
      webSearchEnabled: true,
      targetPreference: 'cloud_only',
    });
    const skill = await repository.createSkill({
      userId: author.userId,
      name: 'Citation Checker',
      slug: 'citation-checker',
      description: 'Checks links and quotes',
      content: '# Citation Checker\n\nVerify URLs.',
      mountBotIds: [authorBot!.id],
    });
    expect(skill.mountedBotIds).toContain(authorBot!.id);

    const connector = await repository.createConnector({
      userId: author.userId,
      name: 'Docs API',
      slug: 'docs-api',
      transport: 'http',
      url: 'https://user:pass@docs.example.com/mcp?token=secret#frag',
      authType: 'headers',
      encryptedHeaders: 'encrypted-secret-blob',
      headerKeys: ['Authorization'],
      approvalMode: 'always_ask',
      enabled: true,
    });
    await repository.setBotConnectors(authorBot!.id, author.userId, [
      connector.id,
    ]);

    const previewRes = await author.ws.request<{ snapshot: BotListingSnapshot }>(
      'listings.preview',
      { botId: authorBot!.id },
    );
    expect(previewRes.ok).toBe(true);
    if (!previewRes.ok) return;

    expect(previewRes.data.snapshot.name).toBe('Research Pro');
    expect(previewRes.data.snapshot.connectorDeclarations).toEqual([
      {
        name: 'Docs API',
        slug: 'docs-api',
        transport: 'http',
        authType: 'headers',
        url: 'https://docs.example.com/mcp',
      },
    ]);
    expect(JSON.stringify(previewRes.data.snapshot)).not.toContain(
      'PRIVATE_MEMORY_NOTE',
    );

    const publishRes = await author.ws.request<{ listing: BotListingDetailDto }>(
      'listings.publish',
      { botId: authorBot!.id },
    );
    expect(publishRes.ok).toBe(true);
    if (!publishRes.ok) return;

    const listing = publishRes.data.listing;
    expect(listing.authorUserId).toBe(author.userId);
    expect(listing.authorDisplayName).toBe('Author Alice');
    expect(listing.name).toBe(previewRes.data.snapshot.name);
    expect(listing.systemPrompt).toBe(previewRes.data.snapshot.systemPrompt);
    expect(listing.bundledSkills).toEqual(previewRes.data.snapshot.bundledSkills);
    expect(listing.connectorDeclarations).toEqual(
      previewRes.data.snapshot.connectorDeclarations,
    );

    // Cross-user list and get
    const listRes = await viewer.ws.request<{
      listings: BotListingSummaryDto[];
    }>('listings.list', {});
    expect(listRes.ok).toBe(true);
    if (listRes.ok) {
      expect(listRes.data.listings).toHaveLength(1);
      expect(listRes.data.listings[0]?.id).toBe(listing.id);
    }

    const getRes = await viewer.ws.request<{ listing: BotListingDetailDto }>(
      'listings.get',
      { listingId: listing.id },
    );
    expect(getRes.ok).toBe(true);
    if (getRes.ok) {
      expect(getRes.data.listing.id).toBe(listing.id);
      expect(getRes.data.listing.systemPrompt).toBe(
        'Cite every source carefully.',
      );
    }

    // Non-author cannot unpublish
    const forbiddenRes = await viewer.ws.request('listings.unpublish', {
      listingId: listing.id,
    });
    expect(forbiddenRes.ok).toBe(false);
    if (!forbiddenRes.ok) {
      expect(forbiddenRes.code).toBe('FORBIDDEN');
    }

    // Author unpublishes
    const unpubRes = await author.ws.request<{
      deleted: true;
      listingId: string;
    }>('listings.unpublish', { listingId: listing.id });
    expect(unpubRes.ok).toBe(true);
    if (unpubRes.ok) {
      expect(unpubRes.data).toEqual({ deleted: true, listingId: listing.id });
    }

    // Gone after unpublish
    const missingGet = await viewer.ws.request('listings.get', {
      listingId: listing.id,
    });
    expect(missingGet.ok).toBe(false);
    if (!missingGet.ok) {
      expect(missingGet.code).toBe('NOT_FOUND');
    }

    // No global listings.updated broadcast emitted
    expect(
      author.ws.events.some((e) => e.event === 'listings.updated'),
    ).toBe(false);
    expect(
      viewer.ws.events.some((e) => e.event === 'listings.updated'),
    ).toBe(false);
  });

  it('installs atomically with State-before-Broadcast and keeps cloned Bot independent after unpublish', async () => {
    const { repository, baseUrl, wsUrl } = await bootServer();
    const author = await registerAndConnect(
      baseUrl,
      wsUrl,
      'author2@bots.local',
      'Author Two',
    );
    const observations: Array<{
      event: string;
      botCountInRepo: number;
      skillCountInRepo: number;
    }> = [];
    const installer = await registerAndConnect(
      baseUrl,
      wsUrl,
      'installer@bots.local',
      'Installer',
    );
    openSockets.push(author.ws, installer.ws);

    // Attach state observer directly on installer socket so we verify DB is settled
    // before any WS broadcast frame arrives.
    const origEmit = installer.ws.ws.listeners('message');
    expect(origEmit.length).toBeGreaterThan(0);
    installer.ws.ws.on('message', (raw) => {
      const frame = JSON.parse(raw.toString('utf8')) as WsFrame;
      if (
        frame.type === 'event' &&
        (frame.event === 'bots.created' || frame.event === 'skills.updated')
      ) {
        void Promise.all([
          repository.listBotsByUserId(installer.userId),
          repository.listSkillsByUserId(installer.userId),
        ]).then(([bots, skills]) => {
          observations.push({
            event: frame.event,
            botCountInRepo: bots.length,
            skillCountInRepo: skills.length,
          });
        });
      }
    });

    const [authorBot] = await repository.listBotsByUserId(author.userId);
    await repository.createSkill({
      userId: author.userId,
      name: 'SQL Helper',
      slug: 'sql-helper',
      description: 'Writes queries',
      content: '# SQL Helper',
      mountBotIds: [authorBot!.id],
    });
    const publishRes = await author.ws.request<{ listing: BotListingDetailDto }>(
      'listings.publish',
      { botId: authorBot!.id },
    );
    expect(publishRes.ok).toBe(true);
    if (!publishRes.ok) return;
    const listingId = publishRes.data.listing.id;

    const installEvents: string[] = [];
    installer.ws.ws.on('message', (raw) => {
      const frame = JSON.parse(raw.toString('utf8')) as WsFrame;
      if (
        frame.type === 'event' &&
        (frame.event === 'bots.created' || frame.event === 'skills.updated')
      ) {
        installEvents.push(frame.event);
      }
    });

    const installRes = await installer.ws.request<{
      bot: BotDto;
      clonedSkills: SkillDto[];
      recommendedConnectors: unknown[];
    }>('listings.install', { listingId });
    expect(installRes.ok).toBe(true);
    if (!installRes.ok) return;

    expect(installRes.data.bot.isDefault).toBe(false);
    expect(installRes.data.bot.userId).toBe(installer.userId);
    expect(installRes.data.clonedSkills).toHaveLength(1);
    expect(installEvents).toEqual(['bots.created', 'skills.updated']);

    // Flush microtasks for async repo check inside listener
    await new Promise((r) => setTimeout(r, 10));
    expect(observations[0]).toEqual({
      event: 'bots.created',
      botCountInRepo: 2,
      skillCountInRepo: 1,
    });
    expect(observations[1]).toEqual({
      event: 'skills.updated',
      botCountInRepo: 2,
      skillCountInRepo: 1,
    });

    // Unpublish does not delete cloned Bot or cloned Skill
    const unpubRes = await author.ws.request('listings.unpublish', {
      listingId,
    });
    expect(unpubRes.ok).toBe(true);
    const clonedBot = await repository.findBotByIdForUser(
      installRes.data.bot.id,
      installer.userId,
    );
    expect(clonedBot).not.toBeNull();
    const installerSkills = await repository.listSkillsByUserId(
      installer.userId,
    );
    expect(installerSkills.map((s) => s.id)).toContain(
      installRes.data.clonedSkills[0]!.id,
    );
  });

  it('skips skills.updated broadcast when listing has no bundled skills', async () => {
    const { repository, baseUrl, wsUrl } = await bootServer();
    const author = await registerAndConnect(
      baseUrl,
      wsUrl,
      'noskill-author@bots.local',
      'NoSkill Author',
    );
    const installer = await registerAndConnect(
      baseUrl,
      wsUrl,
      'noskill-inst@bots.local',
      'NoSkill Installer',
    );
    openSockets.push(author.ws, installer.ws);

    const [authorBot] = await repository.listBotsByUserId(author.userId);
    const publishRes = await author.ws.request<{ listing: BotListingDetailDto }>(
      'listings.publish',
      { botId: authorBot!.id },
    );
    expect(publishRes.ok).toBe(true);
    if (!publishRes.ok) return;

    const installEvents: string[] = [];
    installer.ws.ws.on('message', (raw) => {
      const frame = JSON.parse(raw.toString('utf8')) as WsFrame;
      if (
        frame.type === 'event' &&
        (frame.event === 'bots.created' || frame.event === 'skills.updated')
      ) {
        installEvents.push(frame.event);
      }
    });

    const installRes = await installer.ws.request<{
      bot: BotDto;
      clonedSkills: SkillDto[];
      recommendedConnectors: unknown[];
    }>('listings.install', { listingId: publishRes.data.listing.id });
    expect(installRes.ok).toBe(true);
    if (!installRes.ok) return;

    expect(installRes.data.clonedSkills).toHaveLength(0);
    expect(installEvents).toEqual(['bots.created']);
  });

  it('maps domain errors: NOT_FOUND, LISTING_LIMIT_EXCEEDED, and VALIDATION_ERROR on skill quota', async () => {
    const { repository, baseUrl, wsUrl } = await bootServer();
    const author = await registerAndConnect(
      baseUrl,
      wsUrl,
      'limit-author@bots.local',
      'Limit Author',
    );
    const installer = await registerAndConnect(
      baseUrl,
      wsUrl,
      'limit-inst@bots.local',
      'Limit Installer',
    );
    openSockets.push(author.ws, installer.ws);

    const missingPreview = await author.ws.request('listings.preview', {
      botId: 'nonexistent-bot',
    });
    expect(missingPreview.ok).toBe(false);
    if (!missingPreview.ok) expect(missingPreview.code).toBe('NOT_FOUND');

    const missingPublish = await author.ws.request('listings.publish', {
      botId: 'nonexistent-bot',
    });
    expect(missingPublish.ok).toBe(false);
    if (!missingPublish.ok) expect(missingPublish.code).toBe('NOT_FOUND');

    const missingUnpublish = await author.ws.request('listings.unpublish', {
      listingId: 'nonexistent-listing',
    });
    expect(missingUnpublish.ok).toBe(false);
    if (!missingUnpublish.ok) expect(missingUnpublish.code).toBe('NOT_FOUND');

    const missingInstall = await installer.ws.request('listings.install', {
      listingId: 'nonexistent-listing',
    });
    expect(missingInstall.ok).toBe(false);
    if (!missingInstall.ok) expect(missingInstall.code).toBe('NOT_FOUND');

    // Fill author to MAX_LISTINGS_PER_USER
    const [authorBot] = await repository.listBotsByUserId(author.userId);
    await repository.createSkill({
      userId: author.userId,
      name: 'Extra Skill',
      slug: 'extra-skill',
      description: 'Causes quota error on full installer',
      content: '# Extra',
      mountBotIds: [authorBot!.id],
    });
    let firstListingId = '';
    for (let i = 0; i < MAX_LISTINGS_PER_USER; i += 1) {
      const created = await repository.publishListing(
        authorBot!.id,
        author.userId,
      );
      if (i === 0) firstListingId = created.id;
    }

    const limitRes = await author.ws.request('listings.publish', {
      botId: authorBot!.id,
    });
    expect(limitRes.ok).toBe(false);
    if (!limitRes.ok) {
      expect(limitRes.code).toBe('LISTING_LIMIT_EXCEEDED');
    }

    // Fill installer to MAX_SKILLS_PER_USER
    for (let i = 0; i < MAX_SKILLS_PER_USER; i += 1) {
      await repository.createSkill({
        userId: installer.userId,
        name: `Skill ${i}`,
        slug: `skill-${i}`,
        description: 'Filler',
        content: '# Filler',
      });
    }
    const quotaInstall = await installer.ws.request('listings.install', {
      listingId: firstListingId,
    });
    expect(quotaInstall.ok).toBe(false);
    if (!quotaInstall.ok) {
      expect(quotaInstall.code).toBe('VALIDATION_ERROR');
    }
  });
});
