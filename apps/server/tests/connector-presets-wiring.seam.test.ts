import type { AddressInfo } from 'node:net';
import {
  CURATED_CONNECTOR_PRESETS,
  ConnectorsListResultSchema,
  RESERVED_MCP_SERVER_SLUGS,
  type WsResFrame,
} from '@bots/protocol';
import { afterEach, describe, expect, it } from 'vitest';
import WebSocket from 'ws';
import { buildServer } from '../src/app.js';
import { hashPassword } from '../src/auth/password.js';
import { parseServerEnv } from '../src/config/env.js';
import {
  deriveConnectorSlug,
  validateConnectorUrl,
} from '../src/connectors/validation.js';
import { createSelfConfigToolDispatcher } from '../src/mcp/self-config-mcp.js';
import { buildBotSystemPrompt } from '../src/orchestrator/system-prompt.js';
import { InMemoryBotsRepository } from '../src/repositories/memory-repository.js';
import { WsConnectionRegistry } from '../src/ws/connection.js';

const cleanups: Array<() => Promise<void>> = [];

afterEach(async () => {
  while (cleanups.length > 0) {
    const fn = cleanups.pop();
    if (fn) await fn();
  }
});

async function callConnectorsListOverWs(
  envOverrides: Record<string, string | undefined> = {},
) {
  const repository = new InMemoryBotsRepository();
  const password = 'password123';
  const { user } = await repository.createUserWithDefaultBot({
    email: 'presets-ws@example.com',
    passwordHash: await hashPassword(password),
    displayName: 'Presets WS User',
  });

  const server = await buildServer({
    env: parseServerEnv({
      NODE_ENV: 'test',
      HOST: '127.0.0.1',
      PORT: '0',
      SESSION_SECRET: 'presets-wiring-secret-123456',
      ENABLE_DEV_LOGIN: 'true',
      CHANNELS_ENABLED: 'false',
      ...envOverrides,
    }),
    repository,
  });
  await server.app.listen({ host: '127.0.0.1', port: 0 });
  cleanups.push(async () => {
    await server.app.close();
  });

  const addr = server.app.server.address() as AddressInfo;
  const baseUrl = `http://127.0.0.1:${addr.port}`;
  const loginRes = await fetch(`${baseUrl}/api/auth/login`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ email: user.email, password }),
  });
  const cookie = loginRes.headers.get('set-cookie') ?? '';
  const ticketRes = await fetch(`${baseUrl}/api/auth/ws-ticket`, {
    method: 'POST',
    headers: { cookie },
  });
  const { ticket } = (await ticketRes.json()) as { ticket: string };

  const ws = new WebSocket(`ws://127.0.0.1:${addr.port}/ws?ticket=${ticket}`);
  await new Promise<void>((resolve, reject) => {
    ws.once('open', () => resolve());
    ws.once('error', reject);
  });

  try {
    const response = await new Promise<WsResFrame>((resolve, reject) => {
      ws.on('message', (raw) => {
        const frame = JSON.parse(raw.toString('utf8')) as {
          type?: string;
          id?: string;
        };
        if (frame.type === 'res' && frame.id === 'req-list') {
          resolve(frame as WsResFrame);
        }
      });
      ws.once('error', reject);
      ws.send(
        JSON.stringify({
          type: 'req',
          id: 'req-list',
          method: 'connectors.list',
          params: {},
        }),
      );
    });
    expect(response.ok).toBe(true);
    return ConnectorsListResultSchema.parse(
      response.ok ? response.data : undefined,
    );
  } finally {
    ws.close();
  }
}

describe('Curated connector preset validation, connectors.list capability, and setup_connector wiring', () => {
  it('validates every curated preset URL in strict production mode with zero reserved slug collisions', () => {
    const seenSlugs = new Set<string>();
    for (const preset of CURATED_CONNECTOR_PRESETS) {
      expect(validateConnectorUrl(preset.url, false)).toBe(preset.url);
      expect(RESERVED_MCP_SERVER_SLUGS).not.toContain(preset.slug);
      expect(deriveConnectorSlug(preset.name, preset.slug)).toBe(preset.slug);
      expect(seenSlugs.has(preset.slug)).toBe(false);
      seenSlugs.add(preset.slug);
    }
  });

  it('reports oauthProvidersConfigured on connectors.list according to server Google OAuth config', async () => {
    const unconfigured = await callConnectorsListOverWs();
    expect(unconfigured.connectors).toEqual([]);
    expect(unconfigured.oauthProvidersConfigured).toEqual([]);

    const configured = await callConnectorsListOverWs({
      GOOGLE_WORKSPACE_OAUTH_CLIENT_ID:
        'server-google-client.apps.googleusercontent.com',
      GOOGLE_WORKSPACE_OAUTH_CLIENT_SECRET: 'server-google-secret',
    });
    expect(configured.connectors).toEqual([]);
    expect(configured.oauthProvidersConfigured).toEqual(['google_workspace']);
  });

  it('wires setup_connector to shared @bots/protocol presets for google_calendar and google_gmail', async () => {
    const repository = new InMemoryBotsRepository();
    const registry = new WsConnectionRegistry();
    const { user, defaultBot } = await repository.createUserWithDefaultBot({
      email: 'gws-setup@example.com',
      passwordHash: 'hash',
      displayName: 'GWS Setup User',
    });

    const events: Array<{ event: string; payload: unknown }> = [];
    const origBroadcast = registry.broadcastToUser.bind(registry);
    registry.broadcastToUser = ((userId, event, payload) => {
      events.push({ event, payload });
      return origBroadcast(userId, event, payload);
    }) as typeof registry.broadcastToUser;

    const dispatcher = createSelfConfigToolDispatcher({
      userId: user.id,
      currentBotId: defaultBot.id,
      repository,
      registry,
    });

    const calendarRes = await dispatcher.invoke('setup_connector', {
      templateId: 'google_calendar',
      reason: 'Check upcoming meetings',
    });
    expect(calendarRes.ok).toBe(true);
    expect(calendarRes.code).toBe('CONNECTOR_SETUP_PROMPTED');

    const gmailRes = await dispatcher.invoke('setup_connector', {
      templateId: 'google_gmail',
      reason: 'Search recent emails',
    });
    expect(gmailRes.ok).toBe(true);
    expect(gmailRes.code).toBe('CONNECTOR_SETUP_PROMPTED');

    const setupEvents = events
      .filter((e) => e.event === 'connectors.setup.requested')
      .map((e) => e.payload);
    expect(setupEvents).toHaveLength(2);
    expect(setupEvents[0]).toMatchObject({
      templateId: 'google_calendar',
      name: 'Google Calendar',
      slug: 'google_calendar',
      transport: 'http',
      url: 'https://calendarmcp.googleapis.com/mcp/v1self',
      authType: 'oauth2',
      requiresAuth: true,
      botId: defaultBot.id,
    });
    expect(setupEvents[1]).toMatchObject({
      templateId: 'google_gmail',
      name: 'Gmail',
      slug: 'google_gmail',
      transport: 'http',
      url: 'https://gmailmcp.googleapis.com/mcp/v1self',
      authType: 'oauth2',
      requiresAuth: true,
      botId: defaultBot.id,
    });

    // If google_calendar already exists on the account, setup_connector mounts it immediately
    const createdCalendar = await repository.createConnector({
      userId: user.id,
      name: 'Google Calendar',
      slug: 'google_calendar',
      transport: 'http',
      url: 'https://calendarmcp.googleapis.com/mcp/v1self',
      authType: 'oauth2',
      oauthStatus: 'connected',
      encryptedHeaders: '',
      headerKeys: [],
      approvalMode: 'write_only',
      enabled: true,
    });
    const mountRes = await dispatcher.invoke('setup_connector', {
      templateId: 'google_calendar',
    });
    expect(mountRes.ok).toBe(true);
    expect(mountRes.code).toBe('CONNECTOR_MOUNTED');
    expect(
      (await repository.findBotByIdForUser(defaultBot.id, user.id))?.connectorIds,
    ).toEqual([createdCalendar.id]);

    // System prompt advertises google_calendar and google_gmail presets
    const prompt = buildBotSystemPrompt(defaultBot);
    expect(prompt).toContain('google_calendar');
    expect(prompt).toContain('google_gmail');
  });
});
