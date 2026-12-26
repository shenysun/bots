import {
  COMPUTER_MCP_SERVER_NAME,
  RESERVED_MCP_SERVER_SLUGS,
} from '@bots/protocol';
import { describe, expect, it } from 'vitest';
import {
  buildExternalMcpRuntimeConfig,
  createExternalMcpCanUseTool,
} from '../src/connectors/can-use-tool.js';
import { createConnectorToolHintResolver } from '../src/connectors/probe.js';
import {
  decryptConnectorHeaders,
  deriveConnectorEncryptionKey,
  encryptConnectorHeaders,
} from '../src/connectors/crypto.js';
import {
  ConnectorValidationError,
  deriveConnectorSlug,
  isReadOnlyMcpTool,
  validateConnectorUrl,
} from '../src/connectors/validation.js';
import { ApprovalCoordinator } from '../src/execution/approval-coordinator.js';
import { TurnTaintTracker } from '../src/execution/turn-taint.js';
import { createSelfConfigToolDispatcher } from '../src/mcp/self-config-mcp.js';
import { buildBotSystemPrompt } from '../src/orchestrator/system-prompt.js';
import { InMemoryBotsRepository } from '../src/repositories/memory-repository.js';
import { DuplicateConnectorSlugError } from '../src/repositories/types.js';
import { WsConnectionRegistry } from '../src/ws/connection.js';

describe('MCP Connector Crypto & Validation', () => {
  it('encrypts and decrypts headers with AES-256-GCM and detects tampering', () => {
    const key = deriveConnectorEncryptionKey('test-secret-at-least-16-chars');
    const encrypted = encryptConnectorHeaders(
      { Authorization: 'Bearer sk-test-123', 'X-Custom': 'val' },
      key,
    );
    expect(encrypted.headerKeys).toEqual(['Authorization', 'X-Custom']);
    expect(encrypted.ciphertext).not.toContain('sk-test-123');

    const decrypted = decryptConnectorHeaders(encrypted.ciphertext, key);
    expect(decrypted).toEqual({
      Authorization: 'Bearer sk-test-123',
      'X-Custom': 'val',
    });

    const parts = encrypted.ciphertext.split('.');
    const tampered = `${parts[0]}.${parts[1]}.AAAA`;
    expect(() => decryptConnectorHeaders(tampered, key)).toThrow();
  });

  it('enforces HTTPS and blocks private/loopback SSRF in production', () => {
    expect(validateConnectorUrl('https://mcp.example.com/sse', false)).toBe(
      'https://mcp.example.com/sse',
    );
    expect(() =>
      validateConnectorUrl('http://mcp.example.com/sse', false),
    ).toThrow(ConnectorValidationError);
    expect(() =>
      validateConnectorUrl('https://127.0.0.1:8080/mcp', false),
    ).toThrow(ConnectorValidationError);
    expect(() =>
      validateConnectorUrl('https://192.168.1.10/mcp', false),
    ).toThrow(ConnectorValidationError);
    expect(() =>
      validateConnectorUrl('https://user:pass@mcp.example.com/mcp', false),
    ).toThrow(ConnectorValidationError);

    expect(validateConnectorUrl('http://localhost:8080/mcp', true)).toBe(
      'http://localhost:8080/mcp',
    );
  });

  it('reserves built-in MCP slugs and classifies read-only tool names', () => {
    expect(COMPUTER_MCP_SERVER_NAME).toBe('computer');
    expect(RESERVED_MCP_SERVER_SLUGS).toEqual([
      'self_config',
      'computer',
      'artifacts',
    ]);
    expect(() => deriveConnectorSlug('self_config')).toThrow(
      ConnectorValidationError,
    );
    expect(() => deriveConnectorSlug('computer')).toThrow(
      ConnectorValidationError,
    );
    expect(() => deriveConnectorSlug('Artifacts')).toThrow(
      ConnectorValidationError,
    );
    expect(() => deriveConnectorSlug('My Tool', 'artifacts')).toThrow(
      ConnectorValidationError,
    );
    expect(deriveConnectorSlug('GitHub MCP')).toBe('github_mcp');

    expect(isReadOnlyMcpTool('mcp__github__list_issues')).toBe(true);
    expect(isReadOnlyMcpTool('mcp__github__get_pull_request')).toBe(true);
    expect(isReadOnlyMcpTool('mcp__github__create_issue')).toBe(false);
    expect(isReadOnlyMcpTool('mcp__github__delete_branch')).toBe(false);
  });
});

describe('MCP Connector Repository & Runtime Approval Gate', () => {
  it('stores connectors, redacts secrets in DTOs, and cascades delete from Bots', async () => {
    const repo = new InMemoryBotsRepository();
    const { user, defaultBot } = await repo.createUserWithDefaultBot({
      email: 'conn@bots.local',
      passwordHash: 'hash',
      displayName: 'Conn User',
    });
    const key = deriveConnectorEncryptionKey('test-secret-at-least-16-chars');
    const encrypted = encryptConnectorHeaders(
      { Authorization: 'Bearer secret' },
      key,
    );

    const created = await repo.createConnector({
      userId: user.id,
      name: 'GitHub',
      slug: 'github',
      transport: 'http',
      url: 'https://api.githubcopilot.com/mcp/',
      encryptedHeaders: encrypted.ciphertext,
      headerKeys: encrypted.headerKeys,
      approvalMode: 'write_only',
      enabled: true,
    });
    expect(created.headerKeys).toEqual(['Authorization']);
    expect('encryptedHeaders' in created).toBe(false);

    await expect(
      repo.createConnector({
        userId: user.id,
        name: 'GitHub Dup',
        slug: 'github',
        transport: 'http',
        url: 'https://api.githubcopilot.com/mcp/',
        encryptedHeaders: '',
        headerKeys: [],
        approvalMode: 'write_only',
        enabled: true,
      }),
    ).rejects.toThrow(DuplicateConnectorSlugError);

    const updatedBot = await repo.setBotConnectors(defaultBot.id, user.id, [
      created.id,
    ]);
    expect(updatedBot?.connectorIds).toEqual([created.id]);

    const deleted = await repo.deleteConnector(created.id, user.id);
    expect(deleted).toEqual({
      deleted: true,
      affectedBotIds: [defaultBot.id],
    });

    const refreshedBot = await repo.findBotByIdForUser(defaultBot.id, user.id);
    expect(refreshedBot?.connectorIds).toEqual([]);
  });

  it('enforces write_only approval via ApprovalCoordinator and supports allow_once / allow_for_session / deny', async () => {
    const repo = new InMemoryBotsRepository();
    const { user, defaultBot } = await repo.createUserWithDefaultBot({
      email: 'gate@bots.local',
      passwordHash: 'hash',
      displayName: 'Gate User',
    });
    const key = deriveConnectorEncryptionKey('test-secret-at-least-16-chars');
    const encrypted = encryptConnectorHeaders(
      { Authorization: 'Bearer tok' },
      key,
    );
    const created = await repo.createConnector({
      userId: user.id,
      name: 'Linear',
      slug: 'linear',
      transport: 'sse',
      url: 'https://mcp.linear.app/sse',
      encryptedHeaders: encrypted.ciphertext,
      headerKeys: encrypted.headerKeys,
      approvalMode: 'write_only',
      enabled: true,
    });
    const records = await repo.listConnectorRecordsByIds(user.id, [created.id]);
    const runtime = buildExternalMcpRuntimeConfig(records, key);
    expect(runtime.servers.linear).toEqual({
      type: 'sse',
      url: 'https://mcp.linear.app/sse',
      headers: { Authorization: 'Bearer tok' },
    });

    const coordinator = new ApprovalCoordinator({ approvalTimeoutMs: 5_000 });
    const requested: string[] = [];
    const resolved: string[] = [];

    const canUseTool = createExternalMcpCanUseTool({
      userId: user.id,
      sessionId: defaultBot.id,
      runId: 'run-1',
      connectorsBySlug: runtime.connectorsBySlug,
      approvalCoordinator: coordinator,
      onRequested: (notice) => {
        requested.push(notice.approvalId);
      },
      onResolved: (notice) => {
        resolved.push(notice.outcome);
      },
    });

    const controller = new AbortController();
    const dummyOpts = (mcpServer?: { name: string; source: string }) => ({
      signal: controller.signal,
      toolUseID: 'tu-1',
      requestId: 'req-1',
      ...(mcpServer ? { mcpServer } : {}),
    });

    // 1. Read-only tool auto-allowed without prompt
    const readRes = await canUseTool(
      'mcp__linear__list_issues',
      { team: 'ENG' },
      dummyOpts({ name: 'linear', source: 'user' }),
    );
    expect(readRes?.behavior).toBe('allow');
    expect(requested).toHaveLength(0);

    // 2. Write tool requires approval -> deny
    const writeDenyPromise = canUseTool(
      'mcp__linear__create_issue',
      { title: 'Bug' },
      dummyOpts({ name: 'linear', source: 'user' }),
    );
    await Promise.resolve();
    expect(requested).toHaveLength(1);
    coordinator.resolveApproval({
      userId: user.id,
      sessionId: defaultBot.id,
      runId: 'run-1',
      approvalId: requested[0]!,
      decision: 'deny',
    });
    const denyRes = await writeDenyPromise;
    expect(denyRes?.behavior).toBe('deny');
    expect(resolved).toEqual(['deny']);

    // 3. Write tool with prefix fallback (no mcpServer metadata) -> allow_for_session
    const writeAllowPromise = canUseTool(
      'mcp__linear__create_issue',
      { title: 'Feature' },
      dummyOpts(),
    );
    await Promise.resolve();
    expect(requested).toHaveLength(2);
    coordinator.resolveApproval({
      userId: user.id,
      sessionId: defaultBot.id,
      runId: 'run-1',
      approvalId: requested[1]!,
      decision: 'allow_for_session',
    });
    const allowRes = await writeAllowPromise;
    expect(allowRes?.behavior).toBe('allow');

    // 4. Subsequent write tool in same session is exempted
    const exemptedRes = await canUseTool(
      'mcp__linear__update_issue',
      { id: '1' },
      dummyOpts(),
    );
    expect(exemptedRes?.behavior).toBe('allow');
    expect(requested).toHaveLength(2);

    // 5. Unknown tool is denied
    const unknownRes = await canUseTool(
      'mcp__unknown__danger',
      {},
      dummyOpts({ name: 'unknown', source: 'user' }),
    );
    expect(unknownRes?.behavior).toBe('deny');
  });

  it('supports Agent self-configuration via list_connectors, set_bot_connectors, and system prompt catalog', async () => {
    const repo = new InMemoryBotsRepository();
    const registry = new WsConnectionRegistry();
    const { user, defaultBot } = await repo.createUserWithDefaultBot({
      email: 'selfcfg@bots.local',
      passwordHash: 'hash',
      displayName: 'SelfCfg User',
    });

    const ctx7 = await repo.createConnector({
      userId: user.id,
      name: 'Context7',
      slug: 'context7',
      transport: 'http',
      url: 'https://mcp.context7.com/mcp',
      encryptedHeaders: '',
      headerKeys: [],
      approvalMode: 'write_only',
      enabled: true,
    });

    const promptBefore = buildBotSystemPrompt(defaultBot, {
      accountConnectors: [ctx7],
    });
    expect(promptBefore).toContain('Context7');
    expect(promptBefore).toContain('unmounted');

    const dispatcher = createSelfConfigToolDispatcher({
      userId: user.id,
      currentBotId: defaultBot.id,
      repository: repo,
      registry,
    });

    const listed = await dispatcher.invoke('list_connectors', {});
    expect(listed.ok).toBe(true);

    const mounted = await dispatcher.invoke('set_bot_connectors', {
      connectorIds: [ctx7.id],
    });
    expect(mounted.ok).toBe(true);

    const refreshedBot = await repo.findBotByIdForUser(defaultBot.id, user.id);
    expect(refreshedBot?.connectorIds).toEqual([ctx7.id]);

    const promptAfter = buildBotSystemPrompt(refreshedBot!, {
      accountConnectors: [ctx7],
    });
    expect(promptAfter).toContain('mounted');
  });

  it('setup_connector auto-creates no-auth Context7 and prompts UI dialog for credentialed GitHub', async () => {
    const repo = new InMemoryBotsRepository();
    const registry = new WsConnectionRegistry();
    const { user, defaultBot } = await repo.createUserWithDefaultBot({
      email: 'setup@bots.local',
      passwordHash: 'hash',
      displayName: 'Setup User',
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
      repository: repo,
      registry,
    });

    // 1. No-auth preset (context7) registers & mounts immediately
    const ctx7Res = await dispatcher.invoke('setup_connector', {
      templateId: 'context7',
    });
    expect(ctx7Res.ok).toBe(true);
    expect(ctx7Res.code).toBe('CONNECTOR_CREATED_AND_MOUNTED');
    const connectors = await repo.listConnectorsByUserId(user.id);
    expect(connectors).toHaveLength(1);
    expect(connectors[0]?.slug).toBe('context7');
    const botAfterCtx7 = await repo.findBotByIdForUser(defaultBot.id, user.id);
    expect(botAfterCtx7?.connectorIds).toEqual([connectors[0]!.id]);

    // 2. Credentialed preset (github) emits connectors.setup.requested for UI dialog
    const ghRes = await dispatcher.invoke('setup_connector', {
      templateId: 'github',
    });
    expect(ghRes.ok).toBe(true);
    expect(ghRes.code).toBe('CONNECTOR_SETUP_PROMPTED');
    const setupEvent = events.find(
      (e) => e.event === 'connectors.setup.requested',
    );
    expect(setupEvent?.payload).toMatchObject({
      templateId: 'github',
      botId: defaultBot.id,
      requiresAuth: true,
    });
  });

  it('broadcasts the full owned Bot list on bots.setConnectors and connectors.create(mountBotId) without dropping other Bots', async () => {
    const repo = new InMemoryBotsRepository();
    const { user, defaultBot } = await repo.createUserWithDefaultBot({
      email: 'connector-broadcast@bots.local',
      passwordHash: 'hash',
      displayName: 'Broadcast Tester',
    });
    const { bot: derivedBot } = await repo.createDerivedBot({
      userId: user.id,
      name: 'Docs Specialist',
      systemPrompt: 'Help with docs.',
    });

    const broadcasts: Array<{ event: string; payload: unknown }> = [];
    const fakeRegistry = {
      broadcastToUser: (_userId: string, event: string, payload: unknown) => {
        broadcasts.push({ event, payload });
        return 1;
      },
    } as unknown as WsConnectionRegistry;

    const { handleBotsSetConnectors, handleConnectorsCreate } = await import(
      '../src/ws/connector-handlers.js'
    );
    const encryptionKey = Buffer.alloc(32, 7);
    const replies: unknown[] = [];
    const makeCtx = (rawParams: unknown) => ({
      conn: { userId: user.id } as never,
      repository: repo,
      registry: fakeRegistry,
      connectorEncryptionKey: encryptionKey,
      reply: {
        ok: (data: unknown) => replies.push(data),
        error: (_code: string, message: string) => {
          throw new Error(message);
        },
        params: <S extends { safeParse: (v: unknown) => { success: boolean; data?: unknown } }>(
          schema: S,
        ) => {
          const res = schema.safeParse(rawParams);
          return res.success ? res.data : null;
        },
      },
    });

    // 1. connectors.create with mountBotId must broadcast ALL owned Bots
    await handleConnectorsCreate(
      makeCtx({
        name: 'Context7',
        transport: 'http',
        url: 'https://mcp.context7.com/mcp',
        mountBotId: defaultBot.id,
      }) as never,
    );
    const afterCreate = broadcasts.filter((b) => b.event === 'bots.updated');
    expect(afterCreate).toHaveLength(1);
    expect(
      (afterCreate[0]!.payload as { bots: Array<{ id: string }> }).bots.map(
        (b) => b.id,
      ),
    ).toEqual([defaultBot.id, derivedBot.id]);

    const connectorId = (
      replies[0] as { connector: { id: string } }
    ).connector.id;

    // 2. bots.setConnectors must also broadcast ALL owned Bots
    await handleBotsSetConnectors(
      makeCtx({
        botId: derivedBot.id,
        connectorIds: [connectorId],
      }) as never,
    );
    const afterSet = broadcasts.filter((b) => b.event === 'bots.updated');
    expect(afterSet).toHaveLength(2);
    expect(
      (afterSet[1]!.payload as { bots: Array<{ id: string }> }).bots.map(
        (b) => b.id,
      ),
    ).toEqual([defaultBot.id, derivedBot.id]);
  });

  it('honors MCP ToolAnnotations.readOnlyHint in write_only mode before falling back to name prefixes', async () => {
    const repo = new InMemoryBotsRepository();
    const { user, defaultBot } = await repo.createUserWithDefaultBot({
      email: 'hints@bots.local',
      passwordHash: 'hash',
      displayName: 'Hints User',
    });
    const key = deriveConnectorEncryptionKey('test-secret-at-least-16-chars');
    const created = await repo.createConnector({
      userId: user.id,
      name: 'Notion',
      slug: 'notion',
      transport: 'http',
      url: 'https://mcp.notion.com/mcp',
      encryptedHeaders: '',
      headerKeys: [],
      approvalMode: 'write_only',
      enabled: true,
    });
    const records = await repo.listConnectorRecordsByIds(user.id, [created.id]);
    const runtime = buildExternalMcpRuntimeConfig(records, key);
    const coordinator = new ApprovalCoordinator({ approvalTimeoutMs: 5_000 });
    const requested: Array<{ approvalId: string; toolName: string }> = [];

    const toolReadOnlyHints = new Map<string, ReadonlyMap<string, boolean>>([
      [
        'notion',
        new Map<string, boolean>([
          ['run_analytics', true],
          ['get_and_mutate', false],
        ]),
      ],
    ]);

    const canUseTool = createExternalMcpCanUseTool({
      userId: user.id,
      sessionId: defaultBot.id,
      runId: 'run-hints',
      connectorsBySlug: runtime.connectorsBySlug,
      approvalCoordinator: coordinator,
      toolReadOnlyHints,
      onRequested: (notice) => {
        requested.push({
          approvalId: notice.approvalId,
          toolName: notice.toolName,
        });
      },
      onResolved: () => undefined,
    });

    const controller = new AbortController();
    const opts = {
      signal: controller.signal,
      toolUseID: 'tu-hints',
      requestId: 'req-hints',
      mcpServer: { name: 'notion', source: 'user' },
    };

    // 1. readOnlyHint: true bypasses approval even without a read-only prefix
    const hintTrueRes = await canUseTool('mcp__notion__run_analytics', {}, opts);
    expect(hintTrueRes?.behavior).toBe('allow');
    expect(requested).toHaveLength(0);

    // 2. readOnlyHint: false requires approval even with a read-only prefix (get_*)
    const hintFalsePromise = canUseTool('mcp__notion__get_and_mutate', {}, opts);
    await Promise.resolve();
    expect(requested).toHaveLength(1);
    expect(requested[0]!.toolName).toBe('get_and_mutate');
    coordinator.resolveApproval({
      userId: user.id,
      sessionId: defaultBot.id,
      runId: 'run-hints',
      approvalId: requested[0]!.approvalId,
      decision: 'allow_once',
    });
    const hintFalseRes = await hintFalsePromise;
    expect(hintFalseRes?.behavior).toBe('allow');

    // 3. Absent readOnlyHint falls back to name-prefix list
    const fallbackReadRes = await canUseTool('mcp__notion__list_pages', {}, opts);
    expect(fallbackReadRes?.behavior).toBe('allow');
    expect(requested).toHaveLength(1);

    const fallbackWritePromise = canUseTool('mcp__notion__create_page', {}, opts);
    await Promise.resolve();
    expect(requested).toHaveLength(2);
    coordinator.resolveApproval({
      userId: user.id,
      sessionId: defaultBot.id,
      runId: 'run-hints',
      approvalId: requested[1]!.approvalId,
      decision: 'deny',
    });
    const fallbackWriteRes = await fallbackWritePromise;
    expect(fallbackWriteRes?.behavior).toBe('deny');

    // 4. Lazy hint resolver probes once per connector version and caches ToolAnnotations.readOnlyHint
    let probeCalls = 0;
    const resolver = createConnectorToolHintResolver(
      runtime.servers,
      async () => {
        probeCalls += 1;
        return {
          ok: true,
          latencyMs: 5,
          tools: [
            { name: 'custom_reader', readOnlyHint: true },
            { name: 'get_destructive', readOnlyHint: false },
            { name: 'list_unannotated' },
          ],
        };
      },
    );
    const lazyCanUseTool = createExternalMcpCanUseTool({
      userId: user.id,
      sessionId: defaultBot.id,
      runId: 'run-lazy',
      connectorsBySlug: runtime.connectorsBySlug,
      approvalCoordinator: coordinator,
      resolveToolReadOnlyHint: resolver,
      onRequested: (notice) => {
        requested.push({
          approvalId: notice.approvalId,
          toolName: notice.toolName,
        });
      },
      onResolved: () => undefined,
    });

    expect((await lazyCanUseTool('mcp__notion__custom_reader', {}, opts))?.behavior).toBe('allow');
    expect((await lazyCanUseTool('mcp__notion__list_unannotated', {}, opts))?.behavior).toBe('allow');
    expect(probeCalls).toBe(1);

    const destructivePromise = lazyCanUseTool('mcp__notion__get_destructive', {}, opts);
    await Promise.resolve();
    expect(requested).toHaveLength(3);
    expect(requested[2]!.toolName).toBe('get_destructive');
    coordinator.resolveApproval({
      userId: user.id,
      sessionId: defaultBot.id,
      runId: 'run-lazy',
      approvalId: requested[2]!.approvalId,
      decision: 'deny',
    });
    expect((await destructivePromise)?.behavior).toBe('deny');
    expect(probeCalls).toBe(1);

    coordinator.dispose();
  });

  it('taints after permitted external MCP calls and suspends auto_allow and write_only bypasses under taint', async () => {
    const repo = new InMemoryBotsRepository();
    const { user, defaultBot } = await repo.createUserWithDefaultBot({
      email: 'taint-mcp@bots.local', passwordHash: 'hash', displayName: 'Taint MCP',
    });
    const key = deriveConnectorEncryptionKey('test-secret-at-least-16-chars');
    const makeConn = (name: string, slug: string, approvalMode: 'auto_allow' | 'write_only' | 'always_ask') =>
      repo.createConnector({
        userId: user.id, name, slug, transport: 'http', url: `https://mcp.${slug}.example/mcp`,
        encryptedHeaders: '', headerKeys: [], approvalMode, enabled: true,
      });
    const [autoConn, writeOnlyConn, askConn] = await Promise.all([
      makeConn('AutoRead', 'auto_read', 'auto_allow'),
      makeConn('Docs', 'docs', 'write_only'),
      makeConn('Strict', 'strict', 'always_ask'),
    ]);
    const records = await repo.listConnectorRecordsByIds(user.id, [autoConn.id, writeOnlyConn.id, askConn.id]);
    const runtime = buildExternalMcpRuntimeConfig(records, key);
    const coordinator = new ApprovalCoordinator({ approvalTimeoutMs: 5_000 });
    const requested: Array<{ approvalId: string; toolName: string; taintSource?: string }> = [];
    const controller = new AbortController();
    const makeGate = (runId: string, tracker: TurnTaintTracker, toolReadOnlyHints?: ReadonlyMap<string, ReadonlyMap<string, boolean>>) =>
      createExternalMcpCanUseTool({
        userId: user.id, sessionId: defaultBot.id, runId,
        connectorsBySlug: runtime.connectorsBySlug, approvalCoordinator: coordinator,
        ...(toolReadOnlyHints ? { toolReadOnlyHints } : {}),
        getTaintSource: () => tracker.getSource(),
        onExternalContentRead: (src) => tracker.markTainted(src),
        onRequested: (n) => requested.push({ approvalId: n.approvalId, toolName: n.toolName, taintSource: n.taintSource }),
        onResolved: () => undefined,
      });
    const makeOpts = (slug: string) => ({
      signal: controller.signal, toolUseID: `tu-${slug}`, requestId: `req-${slug}`,
      mcpServer: { name: slug, source: 'user' as const },
    });

    // 1. auto_allow: first clean call allowed & taints; second requires approval & rejects allow_for_session
    const autoTracker = new TurnTaintTracker();
    const autoCanUse = makeGate('run-auto', autoTracker);
    expect((await autoCanUse('mcp__auto_read__fetch_doc', {}, makeOpts('auto_read')))?.behavior).toBe('allow');
    expect(autoTracker.getSource()).toBe('external_mcp');
    expect(requested).toHaveLength(0);

    const secondAuto = autoCanUse('mcp__auto_read__fetch_doc', {}, makeOpts('auto_read'));
    await Promise.resolve();
    expect(requested[0]?.taintSource).toBe('external_mcp');
    expect(coordinator.resolveApproval({
      userId: user.id, sessionId: defaultBot.id, runId: 'run-auto',
      approvalId: requested[0]!.approvalId, decision: 'allow_for_session',
    }).resolved).toBe(false);
    coordinator.resolveApproval({
      userId: user.id, sessionId: defaultBot.id, runId: 'run-auto',
      approvalId: requested[0]!.approvalId, decision: 'allow_once',
    });
    expect((await secondAuto)?.behavior).toBe('allow');

    // 2. write_only: clean readOnlyHint: true allowed & taints; subsequent readOnlyHint & get_* require approval
    const woTracker = new TurnTaintTracker();
    const woCanUse = makeGate('run-wo', woTracker, new Map([['docs', new Map([['custom_query', true]])]]));
    expect((await woCanUse('mcp__docs__custom_query', {}, makeOpts('docs')))?.behavior).toBe('allow');
    expect(woTracker.getSource()).toBe('external_mcp');

    for (const tool of ['mcp__docs__custom_query', 'mcp__docs__get_page']) {
      const idx = requested.length;
      const pending = woCanUse(tool, {}, makeOpts('docs'));
      await Promise.resolve();
      expect(requested[idx]?.taintSource).toBe('external_mcp');
      coordinator.resolveApproval({
        userId: user.id, sessionId: defaultBot.id, runId: 'run-wo',
        approvalId: requested[idx]!.approvalId, decision: 'allow_once',
      });
      expect((await pending)?.behavior).toBe('allow');
    }

    // 3. always_ask: denied call does NOT taint; approved call taints only after approval settles
    const strictTracker = new TurnTaintTracker();
    const strictCanUse = makeGate('run-strict', strictTracker);
    const denied = strictCanUse('mcp__strict__run_op', {}, makeOpts('strict'));
    await Promise.resolve();
    expect(strictTracker.isTainted()).toBe(false);
    coordinator.resolveApproval({
      userId: user.id, sessionId: defaultBot.id, runId: 'run-strict',
      approvalId: requested[3]!.approvalId, decision: 'deny',
    });
    expect((await denied)?.behavior).toBe('deny');
    expect(strictTracker.isTainted()).toBe(false);

    const allowed = strictCanUse('mcp__strict__run_op', {}, makeOpts('strict'));
    await Promise.resolve();
    expect(strictTracker.isTainted()).toBe(false);
    coordinator.resolveApproval({
      userId: user.id, sessionId: defaultBot.id, runId: 'run-strict',
      approvalId: requested[4]!.approvalId, decision: 'allow_once',
    });
    expect((await allowed)?.behavior).toBe('allow');
    expect(strictTracker.getSource()).toBe('external_mcp');
    coordinator.dispose();
  });
});
