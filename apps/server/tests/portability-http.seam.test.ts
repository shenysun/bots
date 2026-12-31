import type { AddressInfo } from 'node:net';
import {
  CLIENT_WS_MAX_PAYLOAD_BYTES,
  ExportPreviewResultSchema,
  ImportApplyResultSchema,
  ImportPreviewResultSchema,
  PORTABILITY_MAX_BOT_SYSTEM_PROMPT_CHARS,
  PORTABILITY_MAX_BUNDLE_BYTES,
  PORTABILITY_ROUTES,
  PortabilityErrorDetailsSchema,
} from '@bots/protocol';
import { afterEach, describe, expect, it, vi } from 'vitest';
import WebSocket from 'ws';
import { buildServer, type BotsServerContext } from '../src/app.js';
import { parseServerEnv } from '../src/config/env.js';
import { parsePortableBundleText } from '../src/portability/index.js';
import { InMemoryBotsRepository } from '../src/repositories/memory-repository.js';
import { PORTABILITY_IMPORT_HTTP_BODY_LIMIT } from '../src/routes/portability.js';

interface TestUser {
  readonly userId: string;
  readonly cookie: string;
  readonly token: string;
}

async function registerUser(baseUrl: string, email: string): Promise<TestUser> {
  const res = await fetch(`${baseUrl}/api/auth/register`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ email, password: 'test-password-123456', displayName: email }),
  });
  expect(res.status).toBe(201);
  const cookie = res.headers.get('set-cookie')!.split(';')[0]!;
  const body = (await res.json()) as { user: { id: string }; sessionToken: string };
  return { userId: body.user.id, cookie, token: body.sessionToken };
}

function postJson(baseUrl: string, route: string, cookie: string, body: unknown): Promise<Response> {
  return fetch(`${baseUrl}${route}`, {
    method: 'POST',
    headers: { cookie, 'content-type': 'application/json' },
    body: JSON.stringify(body),
  });
}

function makeBotBundleJson(name: string, systemPrompt: string): string {
  return JSON.stringify({
    schemaVersion: 1,
    scope: 'bot',
    bots: [
      {
        key: 'bot-one',
        name,
        description: '',
        avatar: 'bot',
        systemPrompt,
        isDefault: false,
        executionEnabled: false,
        webSearchEnabled: false,
        targetPreference: 'auto',
        skillSlugs: [],
        connectorSlugs: [],
        secretNames: [],
      },
    ],
    skills: [],
    groups: [],
    routines: [],
    connectors: [],
    secrets: [],
  });
}

describe('Primary Seam: Portability HTTP routes (/api/portability/*)', () => {
  let ctx: BotsServerContext | null = null;
  let repo: InMemoryBotsRepository;

  afterEach(async () => {
    if (ctx) {
      await ctx.app.close();
      ctx = null;
    }
  });

  async function startServer(): Promise<string> {
    repo = new InMemoryBotsRepository();
    const env = parseServerEnv({
      NODE_ENV: 'test',
      PORT: '0',
      SESSION_SECRET: 'portability-test-secret-0123456789',
      ENABLE_DEV_LOGIN: 'true',
      PUBLIC_BASE_URL: 'https://bots.example.test',
    });
    ctx = await buildServer({ env, repository: repo });
    await ctx.app.listen({ host: '127.0.0.1', port: 0 });
    return `http://127.0.0.1:${(ctx.app.server.address() as AddressInfo).port}`;
  }

  function createBot(userId: string, name: string, systemPrompt: string) {
    return repo.createDerivedBot({
      userId,
      name,
      description: '',
      avatar: 'bot',
      systemPrompt,
      executionEnabled: false,
      webSearchEnabled: false,
      targetPreference: 'auto',
    });
  }

  it('requires authentication on all four portability endpoints and accepts cookie & bearer auth', async () => {
    const baseUrl = await startServer();
    const unauthCalls = await Promise.all([
      fetch(`${baseUrl}${PORTABILITY_ROUTES.exportPreview}?scope=workspace`),
      fetch(`${baseUrl}${PORTABILITY_ROUTES.exportDownload}?scope=workspace`),
      fetch(`${baseUrl}${PORTABILITY_ROUTES.importPreview}`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ content: 'schemaVersion: 1\n' }),
      }),
      fetch(`${baseUrl}${PORTABILITY_ROUTES.importApply}`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ content: 'schemaVersion: 1\n' }),
      }),
    ]);

    for (const res of unauthCalls) {
      expect(res.status).toBe(401);
      expect(((await res.json()) as { error?: { code?: string } }).error?.code).toBe(
        'UNAUTHORIZED',
      );
    }

    const user = await registerUser(baseUrl, 'auth-check@example.com');
    const cookieRes = await fetch(
      `${baseUrl}${PORTABILITY_ROUTES.exportPreview}?scope=workspace`,
      { headers: { cookie: user.cookie } },
    );
    expect(cookieRes.status).toBe(200);

    const bearerRes = await fetch(
      `${baseUrl}${PORTABILITY_ROUTES.exportPreview}?scope=workspace`,
      { headers: { authorization: `Bearer ${user.token}` } },
    );
    expect(bearerRes.status).toBe(200);
  });

  it('previews and downloads workspace and single-bot YAML with required headers and query validation', async () => {
    const baseUrl = await startServer();
    const user = await registerUser(baseUrl, 'export-happy@example.com');

    const skill = await repo.createSkill({
      userId: user.userId,
      name: 'Code Review',
      slug: 'code-review',
      description: 'Reviews pull requests',
      content: 'Always check edge cases.\nKeep diffs small.',
    });
    const { bot: reviewer } = await createBot(
      user.userId,
      'Reviewer Bot',
      'You are a careful code reviewer.\nFocus on correctness.',
    );
    await repo.setBotSkills(reviewer.id, user.userId, [skill.id]);

    for (const badUrl of [
      `${baseUrl}${PORTABILITY_ROUTES.exportPreview}?scope=bot`,
      `${baseUrl}${PORTABILITY_ROUTES.exportDownload}?scope=workspace&botId=${reviewer.id}`,
    ]) {
      const badRes = await fetch(badUrl, { headers: { cookie: user.cookie } });
      expect(badRes.status).toBe(400);
      expect(((await badRes.json()) as { error: { code: string } }).error.code).toBe(
        'VALIDATION_ERROR',
      );
    }

    const wsPreviewRes = await fetch(
      `${baseUrl}${PORTABILITY_ROUTES.exportPreview}?scope=workspace`,
      { headers: { cookie: user.cookie } },
    );
    expect(wsPreviewRes.status).toBe(200);
    const wsPreview = ExportPreviewResultSchema.parse(await wsPreviewRes.json());
    expect(wsPreview.blocked).toBe(false);
    expect(wsPreview.maxBytes).toBe(PORTABILITY_MAX_BUNDLE_BYTES);
    expect(wsPreview.counts).toMatchObject({ bots: 2, skills: 1 });

    const wsDownloadRes = await fetch(
      `${baseUrl}${PORTABILITY_ROUTES.exportDownload}?scope=workspace`,
      { headers: { authorization: `Bearer ${user.token}` } },
    );
    expect(wsDownloadRes.status).toBe(200);
    expect(wsDownloadRes.headers.get('content-type')).toBe('text/yaml; charset=utf-8');
    expect(wsDownloadRes.headers.get('content-disposition')).toContain(
      `attachment; filename="${wsPreview.filename}"`,
    );
    expect(wsDownloadRes.headers.get('cache-control')).toBe('no-store');
    expect(wsDownloadRes.headers.get('x-content-type-options')).toBe('nosniff');

    const parsedWs = parsePortableBundleText(await wsDownloadRes.text());
    expect(parsedWs.byteSize).toBe(wsPreview.byteSize);
    expect(parsedWs.bundle.bots).toHaveLength(2);

    const botDownloadRes = await fetch(
      `${baseUrl}${PORTABILITY_ROUTES.exportDownload}?scope=bot&botId=${encodeURIComponent(reviewer.id)}`,
      { headers: { cookie: user.cookie } },
    );
    expect(botDownloadRes.status).toBe(200);
    expect(botDownloadRes.headers.get('cache-control')).toBe('no-store');
    const parsedBot = parsePortableBundleText(await botDownloadRes.text());
    expect(parsedBot.bundle.scope).toBe('bot');
    expect(parsedBot.bundle.bots[0]!.name).toBe('Reviewer Bot');
    expect(parsedBot.bundle.skills.map((s) => s.slug)).toEqual(['code-review']);
  });

  it('returns 404 on missing/unowned botId and 422 on archived single-Bot export', async () => {
    const baseUrl = await startServer();
    const owner = await registerUser(baseUrl, 'owner@example.com');
    const other = await registerUser(baseUrl, 'other@example.com');
    const { bot } = await createBot(owner.userId, 'Private Bot', 'Private instructions.');

    const missingRes = await fetch(
      `${baseUrl}${PORTABILITY_ROUTES.exportPreview}?scope=bot&botId=non-existent`,
      { headers: { cookie: owner.cookie } },
    );
    expect(missingRes.status).toBe(404);
    expect(((await missingRes.json()) as { error: { code: string } }).error.code).toBe('NOT_FOUND');

    for (const route of [PORTABILITY_ROUTES.exportPreview, PORTABILITY_ROUTES.exportDownload]) {
      const unownedRes = await fetch(`${baseUrl}${route}?scope=bot&botId=${bot.id}`, {
        headers: { cookie: other.cookie },
      });
      expect(unownedRes.status).toBe(404);
    }

    await repo.setBotArchived(bot.id, owner.userId, true);
    for (const route of [PORTABILITY_ROUTES.exportPreview, PORTABILITY_ROUTES.exportDownload]) {
      const archivedRes = await fetch(`${baseUrl}${route}?scope=bot&botId=${bot.id}`, {
        headers: { cookie: owner.cookie },
      });
      expect(archivedRes.status).toBe(422);
      expect(((await archivedRes.json()) as { error: { code: string } }).error.code).toBe(
        'VALIDATION_ERROR',
      );
    }
  });

  it('blocks export download with 422 on secrets (zero raw echo) and oversized fields, and 413 on > 6 MiB export', async () => {
    const baseUrl = await startServer();
    const secretUser = await registerUser(baseUrl, 'secret-export@example.com');
    const rawSecret = ['sk', 'proj', 'FakeExportToken9876543210abcdefXYZ'].join('-');
    const { bot: leakyBot } = await createBot(
      secretUser.userId,
      'Leaky Bot',
      `Use API key ${rawSecret} for requests.`,
    );

    const previewRes = await fetch(
      `${baseUrl}${PORTABILITY_ROUTES.exportPreview}?scope=bot&botId=${leakyBot.id}`,
      { headers: { cookie: secretUser.cookie } },
    );
    expect(previewRes.status).toBe(200);
    const previewText = await previewRes.text();
    expect(previewText).not.toContain(rawSecret);
    expect(ExportPreviewResultSchema.parse(JSON.parse(previewText)).blocked).toBe(true);

    const secretDownRes = await fetch(
      `${baseUrl}${PORTABILITY_ROUTES.exportDownload}?scope=bot&botId=${leakyBot.id}`,
      { headers: { cookie: secretUser.cookie } },
    );
    expect(secretDownRes.status).toBe(422);
    const secretErrText = await secretDownRes.text();
    expect(secretErrText).not.toContain(rawSecret);
    const secretErr = JSON.parse(secretErrText) as { error: { code: string; details?: unknown } };
    expect(secretErr.error.code).toBe('VALIDATION_ERROR');
    expect(
      PortabilityErrorDetailsSchema.parse(secretErr.error.details).findings?.some(
        (f) => f.severity === 'block',
      ),
    ).toBe(true);

    // Oversized prompt -> 422
    const fieldUser = await registerUser(baseUrl, 'oversized-field@example.com');
    const { bot: verboseBot } = await createBot(
      fieldUser.userId,
      'Verbose Bot',
      'x'.repeat(PORTABILITY_MAX_BOT_SYSTEM_PROMPT_CHARS + 50),
    );
    const fieldRes = await fetch(
      `${baseUrl}${PORTABILITY_ROUTES.exportDownload}?scope=bot&botId=${verboseBot.id}`,
      { headers: { cookie: fieldUser.cookie } },
    );
    expect(fieldRes.status).toBe(422);
    const fieldErr = (await fieldRes.json()) as { error: { code: string; details?: unknown } };
    expect(fieldErr.error.code).toBe('VALIDATION_ERROR');
    expect(
      PortabilityErrorDetailsSchema.parse(fieldErr.error.details).limitErrors?.some(
        (e) => e.code === 'bot_system_prompt_too_long',
      ),
    ).toBe(true);

    // > 6 MiB serialized workspace -> preview blocked + download 413
    const largeUser = await registerUser(baseUrl, 'large-export@example.com');
    const safeChunk = 'Safe guideline line for workspace testing.\n'.repeat(340);
    for (let i = 0; i < 440; i += 1) {
      await createBot(largeUser.userId, `Bulk Bot ${i}`, safeChunk);
    }

    const largePreview = ExportPreviewResultSchema.parse(
      await (
        await fetch(`${baseUrl}${PORTABILITY_ROUTES.exportPreview}?scope=workspace`, {
          headers: { cookie: largeUser.cookie },
        })
      ).json(),
    );
    expect(largePreview.blocked).toBe(true);
    expect(largePreview.byteSize).toBeGreaterThan(PORTABILITY_MAX_BUNDLE_BYTES);
    expect(largePreview.limitErrors.some((e) => e.code === 'bundle_too_large')).toBe(true);

    const largeDownRes = await fetch(
      `${baseUrl}${PORTABILITY_ROUTES.exportDownload}?scope=workspace`,
      { headers: { cookie: largeUser.cookie } },
    );
    expect(largeDownRes.status).toBe(413);
    const largeErr = (await largeDownRes.json()) as { error: { code: string; details?: unknown } };
    expect(largeErr.error.code).toBe('PAYLOAD_TOO_LARGE');
    expect(
      PortabilityErrorDetailsSchema.parse(largeErr.error.details).limitErrors?.some(
        (e) => e.code === 'bundle_too_large',
      ),
    ).toBe(true);
  }, 20_000);

  it('round-trips import/preview and import/apply with > 1 MiB payloads, exact 6 MiB + 1 rejection (413), and secret block (422)', async () => {
    const baseUrl = await startServer();
    const source = await registerUser(baseUrl, 'import-source@example.com');
    const target = await registerUser(baseUrl, 'import-target@example.com');

    const skillPayload = 'Detailed safe skill instruction line.\n'.repeat(650);
    const skillIds: string[] = [];
    for (let i = 0; i < 46; i += 1) {
      const s = await repo.createSkill({
        userId: source.userId,
        name: `Playbook ${i}`,
        slug: `playbook-${i}`,
        description: `Safe playbook ${i}`,
        content: skillPayload,
      });
      skillIds.push(s.id);
    }
    const { bot: analyst } = await createBot(source.userId, 'Analyst Bot', 'Analyze carefully.');
    await repo.setBotSkills(analyst.id, source.userId, skillIds.slice(0, 2));
    const defaultSourceBot = (await repo.listBotsByUserId(source.userId)).find((b) => b.isDefault)!;
    const group = await repo.createGroup({
      userId: source.userId,
      name: 'Research Squad',
      description: 'Team',
      memberBotIds: [defaultSourceBot.id, analyst.id],
    });
    await repo.createRoutine({
      userId: source.userId,
      name: 'Weekly Sync',
      prompt: 'Summarize weekly findings.',
      target: { type: 'group', id: group.id, mentionBotIds: [analyst.id] },
      trigger: { kind: 'schedule', scheduleKind: 'cron', cron: '0 9 * * 1', timezone: 'UTC' },
      enabled: true,
      nextRunAt: new Date(Date.now() + 3_600_000),
    });

    const yamlBundle = await (
      await fetch(`${baseUrl}${PORTABILITY_ROUTES.exportDownload}?scope=workspace`, {
        headers: { cookie: source.cookie },
      })
    ).text();
    expect(Buffer.byteLength(yamlBundle, 'utf8')).toBeGreaterThan(CLIENT_WS_MAX_PAYLOAD_BYTES);

    const previewRes = await postJson(baseUrl, PORTABILITY_ROUTES.importPreview, target.cookie, {
      content: yamlBundle,
    });
    expect(previewRes.status).toBe(200);
    const preview = ImportPreviewResultSchema.parse(await previewRes.json());
    expect(preview.blocked).toBe(false);
    expect(preview.counts).toMatchObject({
      skillsCreated: 46,
      botsCreated: 1,
      botsUpdated: 1,
      groupsCreated: 1,
      routinesCreated: 1,
    });

    const applyRes = await postJson(baseUrl, PORTABILITY_ROUTES.importApply, target.cookie, {
      content: yamlBundle,
      mode: 'merge',
    });
    expect(applyRes.status).toBe(200);
    const applied = ImportApplyResultSchema.parse(await applyRes.json());
    expect(applied.routines[0]!.resultingEnabled).toBe(false);
    expect(await repo.listSkillsByUserId(target.userId)).toHaveLength(46);
    expect((await repo.listRoutinesByUserId(target.userId))[0]!.enabled).toBe(false);

    // Exact 6 MiB + 1 byte bundle content -> 413 on both preview and apply
    const exactOverLimit = 'a'.repeat(PORTABILITY_MAX_BUNDLE_BYTES + 1);
    for (const route of [PORTABILITY_ROUTES.importPreview, PORTABILITY_ROUTES.importApply]) {
      const overRes = await postJson(baseUrl, route, target.cookie, { content: exactOverLimit });
      expect(overRes.status).toBe(413);
      expect(((await overRes.json()) as { error: { code: string } }).error.code).toBe(
        'PAYLOAD_TOO_LARGE',
      );
    }

    // Raw HTTP body exceeding Fastify route-level bodyLimit -> 413.
    // Use Fastify inject to avoid Node undici write-after-413-close ECONNRESET on > 8 MiB sockets.
    const rawLimitRes = await ctx!.app.inject({
      method: 'POST',
      url: PORTABILITY_ROUTES.importApply,
      headers: { cookie: target.cookie, 'content-type': 'application/json' },
      payload: `{"content":"${'b'.repeat(PORTABILITY_IMPORT_HTTP_BODY_LIMIT + 1024)}"}`,
    });
    expect(rawLimitRes.statusCode).toBe(413);
    expect((rawLimitRes.json() as { error: { code: string } }).error.code).toBe(
      'PAYLOAD_TOO_LARGE',
    );

    // Secret block -> preview blocked (zero echo), apply 422 (zero echo, zero mutation)
    const rawImportSecret = ['sk', 'proj', 'FakeImportToken00112233445566778899'].join('-');
    const secretBundle = makeBotBundleJson('Should Not Exist', `Bearer ${rawImportSecret}`);
    const secretPreviewText = await (
      await postJson(baseUrl, PORTABILITY_ROUTES.importPreview, target.cookie, {
        content: secretBundle,
      })
    ).text();
    expect(secretPreviewText).not.toContain(rawImportSecret);
    expect(ImportPreviewResultSchema.parse(JSON.parse(secretPreviewText)).blocked).toBe(true);

    const botCountBefore = (await repo.listBotsByUserId(target.userId)).length;
    const secretApplyRes = await postJson(baseUrl, PORTABILITY_ROUTES.importApply, target.cookie, {
      content: secretBundle,
      mode: 'clone',
    });
    expect(secretApplyRes.status).toBe(422);
    const secretApplyText = await secretApplyRes.text();
    expect(secretApplyText).not.toContain(rawImportSecret);
    const secretApplyErr = JSON.parse(secretApplyText) as {
      error: { code: string; details?: unknown };
    };
    expect(secretApplyErr.error.code).toBe('VALIDATION_ERROR');
    expect(
      PortabilityErrorDetailsSchema.parse(secretApplyErr.error.details).findings?.some(
        (f) => f.severity === 'block',
      ),
    ).toBe(true);
    expect(await repo.listBotsByUserId(target.userId)).toHaveLength(botCountBefore);

    // YAML alias -> 422 schema_error
    const aliasRes = await postJson(baseUrl, PORTABILITY_ROUTES.importPreview, target.cookie, {
      content: 'a: &anchor\n  x: 1\nb: *anchor\n',
    });
    expect(aliasRes.status).toBe(422);
    const aliasErr = (await aliasRes.json()) as { error: { code: string; details?: unknown } };
    expect(
      PortabilityErrorDetailsSchema.parse(aliasErr.error.details).validationErrors?.[0]?.code,
    ).toBe('schema_error');
  });

  it('enforces per-user import/apply 429 concurrency lock, isolates other users, and cleans up lock on error', async () => {
    const baseUrl = await startServer();
    const userA = await registerUser(baseUrl, 'lock-a@example.com');
    const userB = await registerUser(baseUrl, 'lock-b@example.com');
    const bundle = makeBotBundleJson('Cloned Bot', 'Hello.');

    const originalApply = repo.applyWorkspaceBundle.bind(repo);
    let signalEntered!: () => void;
    const entered = new Promise<void>((r) => {
      signalEntered = r;
    });
    let rejectFirst!: (err: Error) => void;
    const gate = new Promise<never>((_r, reject) => {
      rejectFirst = reject;
    });

    let intercepted = false;
    const spy = vi.spyOn(repo, 'applyWorkspaceBundle').mockImplementation(async (uid, input) => {
      if (uid === userA.userId && !intercepted) {
        intercepted = true;
        signalEntered();
        return await gate;
      }
      return originalApply(uid, input);
    });

    const firstReq = postJson(baseUrl, PORTABILITY_ROUTES.importApply, userA.cookie, {
      content: bundle,
      mode: 'clone',
    });
    await entered;

    const concurrentA = await postJson(baseUrl, PORTABILITY_ROUTES.importApply, userA.cookie, {
      content: bundle,
      mode: 'clone',
    });
    expect(concurrentA.status).toBe(429);
    expect(((await concurrentA.json()) as { error: { code: string } }).error.code).toBe(
      'RATE_LIMITED',
    );

    const userBRes = await postJson(baseUrl, PORTABILITY_ROUTES.importApply, userB.cookie, {
      content: bundle,
      mode: 'clone',
    });
    expect(userBRes.status).toBe(200);

    rejectFirst(new Error('Simulated DB outage'));
    expect((await firstReq).status).toBe(500);
    spy.mockRestore();

    const retryA = await postJson(baseUrl, PORTABILITY_ROUTES.importApply, userA.cookie, {
      content: bundle,
      mode: 'clone',
    });
    expect(retryA.status).toBe(200);
    expect(ImportApplyResultSchema.parse(await retryA.json()).counts.botsCreated).toBe(1);
  });

  it('releases affected SessionLeases strictly before WS broadcasts and delivers settled repository state', async () => {
    const baseUrl = await startServer();
    const user = await registerUser(baseUrl, 'ws-order@example.com');
    const defaultBot = (await repo.listBotsByUserId(user.userId)).find((b) => b.isDefault)!;
    const sharedSkill = await repo.createSkill({
      userId: user.userId,
      name: 'Shared Guide',
      slug: 'shared-guide',
      description: 'v1',
      content: 'Original shared guidance.',
    });
    const { bot: helperBot } = await createBot(user.userId, 'Unmentioned Helper', 'Helper.');
    await repo.setBotSkills(helperBot.id, user.userId, [sharedSkill.id]);
    const existingGroup = await repo.createGroup({
      userId: user.userId,
      name: 'Alpha Team',
      description: 'Old description',
      memberBotIds: [defaultBot.id],
    });

    const { ticket } = (await (
      await fetch(`${baseUrl}/api/auth/ws-ticket`, { method: 'POST', headers: { cookie: user.cookie } })
    ).json()) as { ticket: string };
    const ws = new WebSocket(`${baseUrl.replace(/^http/, 'ws')}/ws?ticket=${encodeURIComponent(ticket)}`);

    const expectedTypes = new Set([
      'bots.updated',
      'groups.created',
      'groups.updated',
      'skills.updated',
      'routines.updated',
    ]);
    const observed: Array<{
      event: string;
      payload: Record<string, unknown>;
      settledBotNames: string[];
      settledGroupNames: string[];
      settledSkillContents: Record<string, string>;
      settledRoutineNames: string[];
    }> = [];

    await new Promise<void>((resolve, reject) => {
      ws.once('error', reject);
      ws.on('message', (raw) => {
        const frame = JSON.parse(raw.toString('utf8')) as {
          type: string;
          event?: string;
          payload?: Record<string, unknown>;
        };
        if (frame.type !== 'event' || !frame.event) return;
        if (frame.event === 'connection.ready') {
          resolve();
          return;
        }
        if (!expectedTypes.has(frame.event)) return;
        void (async () => {
          const [bots, groups, skills, routines] = await Promise.all([
            repo.listBotsByUserId(user.userId),
            repo.listGroupsByUserId(user.userId),
            repo.listSkillsByUserId(user.userId),
            repo.listRoutinesByUserId(user.userId),
          ]);
          observed.push({
            event: frame.event!,
            payload: frame.payload ?? {},
            settledBotNames: bots.map((b) => b.name),
            settledGroupNames: groups.map((g) => g.name),
            settledSkillContents: Object.fromEntries(skills.map((s) => [s.slug, s.content])),
            settledRoutineNames: routines.map((r) => r.name),
          });
        })();
      });
    });

    const timeline: string[] = [];
    const origRelease = ctx!.orchestrator.releaseLeasesForBot.bind(ctx!.orchestrator);
    vi.spyOn(ctx!.orchestrator, 'releaseLeasesForBot').mockImplementation(async (botId: string) => {
      timeline.push(`lease-start:${botId}`);
      await new Promise((r) => setTimeout(r, 15));
      await origRelease(botId);
      timeline.push(`lease-done:${botId}`);
    });
    const origBroadcast = ctx!.registry.broadcastToUser.bind(ctx!.registry);
    vi.spyOn(ctx!.registry, 'broadcastToUser').mockImplementation((uid, event, payload) => {
      timeline.push(`broadcast:${event}`);
      return origBroadcast(uid, event, payload);
    });

    const mergeBundle = JSON.stringify({
      schemaVersion: 1,
      scope: 'workspace',
      bots: [
        {
          key: 'default', name: 'Updated Prime', description: 'Updated default', avatar: 'sparkles',
          systemPrompt: 'Updated prime prompt.', isDefault: true, executionEnabled: true,
          webSearchEnabled: true, targetPreference: 'auto', skillSlugs: ['shared-guide'],
          connectorSlugs: [], secretNames: [],
        },
        {
          key: 'ops-bot', name: 'Ops Bot', description: 'New derived bot', avatar: 'bot',
          systemPrompt: 'Handle ops.', isDefault: false, executionEnabled: false,
          webSearchEnabled: false, targetPreference: 'auto', skillSlugs: ['shared-guide'],
          connectorSlugs: [], secretNames: [],
        },
      ],
      skills: [{ slug: 'shared-guide', name: 'Shared Guide', description: 'v2', content: 'Updated v2.' }],
      groups: [
        { key: 'alpha-team', name: 'Alpha Team', description: 'Refreshed', memberBots: ['default', 'ops-bot'] },
        { key: 'beta-team', name: 'Beta Team', description: 'Brand new', memberBots: ['ops-bot'] },
      ],
      routines: [
        { name: 'Ops Webhook', prompt: 'Handle ops hook.', target: { type: 'bot', key: 'ops-bot' }, trigger: { kind: 'webhook' } },
      ],
      connectors: [],
      secrets: [],
    });

    const applyRes = await postJson(baseUrl, PORTABILITY_ROUTES.importApply, user.cookie, {
      content: mergeBundle,
      mode: 'merge',
    });
    expect(applyRes.status).toBe(200);
    expect(ImportApplyResultSchema.parse(await applyRes.json()).counts).toEqual({
      botsCreated: 1, botsUpdated: 1, skillsCreated: 0, skillsUpdated: 1,
      groupsCreated: 1, groupsUpdated: 1, routinesCreated: 1, routinesUpdated: 0,
    });

    await vi.waitFor(() => {
      expect(observed.length).toBeGreaterThanOrEqual(5);
    });
    ws.close();

    const firstBroadcastIdx = timeline.findIndex((entry) => entry.startsWith('broadcast:'));
    expect(firstBroadcastIdx).toBeGreaterThan(0);
    expect(timeline.indexOf(`lease-done:${defaultBot.id}`)).toBeGreaterThanOrEqual(0);
    expect(timeline.indexOf(`lease-done:${helperBot.id}`)).toBeGreaterThanOrEqual(0);
    expect(timeline.indexOf(`lease-done:${defaultBot.id}`)).toBeLessThan(firstBroadcastIdx);
    expect(timeline.indexOf(`lease-done:${helperBot.id}`)).toBeLessThan(firstBroadcastIdx);

    expect(observed.map((e) => e.event)).toEqual(
      expect.arrayContaining([
        'bots.updated', 'groups.created', 'groups.updated', 'skills.updated', 'routines.updated',
      ]),
    );
    expect(
      (observed.find((e) => e.event === 'groups.updated')!.payload['group'] as { id: string; description: string }),
    ).toMatchObject({ id: existingGroup.id, description: 'Refreshed' });
    expect(
      (observed.find((e) => e.event === 'groups.created')!.payload['group'] as { name: string }).name,
    ).toBe('Beta Team');

    const routinesPayload = observed.find((e) => e.event === 'routines.updated')!.payload[
      'routines'
    ] as Array<{ name: string; enabled: boolean; trigger: { webhookUrl?: string } }>;
    expect(routinesPayload).toHaveLength(1);
    expect(routinesPayload[0]!.enabled).toBe(false);
    expect(routinesPayload[0]!.trigger.webhookUrl).toContain(
      'https://bots.example.test/api/webhooks/routines/',
    );

    for (const evt of observed) {
      expect(evt.settledBotNames).toEqual(expect.arrayContaining(['Updated Prime', 'Ops Bot']));
      expect(evt.settledGroupNames).toEqual(expect.arrayContaining(['Alpha Team', 'Beta Team']));
      expect(evt.settledSkillContents['shared-guide']).toBe('Updated v2.');
      expect(evt.settledRoutineNames).toContain('Ops Webhook');
    }
  });
});
