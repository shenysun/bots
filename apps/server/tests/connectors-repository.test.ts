import { randomUUID } from 'node:crypto';
import { afterEach, describe, expect, it } from 'vitest';
import { createSelfConfigToolDispatcher } from '../src/mcp/self-config-mcp.js';
import { InMemoryBotsRepository } from '../src/repositories/memory-repository.js';
import { MySqlBotsRepository } from '../src/repositories/mysql-repository.js';
import {
  ConnectorNotFoundError,
  type BotsRepository,
} from '../src/repositories/types.js';
import type { WsConnectionRegistry } from '../src/ws/connection.js';
import {
  handleBotsSetConnectors,
  handleConnectorsCreate,
  handleConnectorsDelete,
} from '../src/ws/connector-handlers.js';

const mysqlTestUrl = process.env.BOTS_TEST_MYSQL_URL;
const repoBackends: Array<{
  label: string;
  createRepo: () => BotsRepository;
}> = [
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

describe.each(repoBackends)(
  'Connectors Repository Parity ($label)',
  ({ createRepo }) => {
    const repos: BotsRepository[] = [];

    function makeRepo(): BotsRepository {
      const repo = createRepo();
      repos.push(repo);
      return repo;
    }

    async function createUserConnector(
      repo: BotsRepository,
      userId: string,
      slug: string,
      name = slug,
    ) {
      return repo.createConnector({
        userId,
        name,
        slug,
        transport: 'http',
        url: `https://${slug}.example.com/mcp`,
        encryptedHeaders: '',
        headerKeys: [],
        approvalMode: 'write_only',
        enabled: true,
      });
    }

    afterEach(async () => {
      while (repos.length > 0) {
        await repos.pop()?.close();
      }
    });

    it('setBotConnectors checks Bot ownership first and atomically rejects missing, unowned, or deleted connectors without mutating mounts', async () => {
      const repo = makeRepo();
      const { user: alice, defaultBot: aliceBot } =
        await repo.createUserWithDefaultBot({
          email: `alice-${randomUUID()}@bots.local`,
          passwordHash: 'hash',
          displayName: 'Alice',
        });
      const { user: bob, defaultBot: bobBot } =
        await repo.createUserWithDefaultBot({
          email: `bob-${randomUUID()}@bots.local`,
          passwordHash: 'hash',
          displayName: 'Bob',
        });

      const github = await createUserConnector(repo, alice.id, 'github', 'GitHub');
      const linear = await createUserConnector(repo, alice.id, 'linear', 'Linear');
      const bobConn = await createUserConnector(repo, bob.id, 'bob_conn', 'Bob Conn');

      // Missing or unowned Bot returns null even when connectorIds contain invalid IDs
      expect(
        await repo.setBotConnectors('nonexistent-bot', alice.id, ['missing-conn']),
      ).toBeNull();
      expect(
        await repo.setBotConnectors(bobBot.id, alice.id, ['missing-conn']),
      ).toBeNull();

      // Valid deduplicated mount succeeds
      const mounted = await repo.setBotConnectors(aliceBot.id, alice.id, [
        github.id,
        github.id,
      ]);
      expect(mounted?.connectorIds).toEqual([github.id]);

      // Invalid/unowned connector throws ConnectorNotFoundError carrying deduplicated missing IDs and leaves existing mounts intact
      await expect(
        repo.setBotConnectors(aliceBot.id, alice.id, [
          linear.id,
          'missing-1',
          bobConn.id,
          'missing-1',
        ]),
      ).rejects.toSatisfy((err: unknown) => {
        expect(err).toBeInstanceOf(ConnectorNotFoundError);
        expect((err as ConnectorNotFoundError).missingConnectorIds).toEqual([
          'missing-1',
          bobConn.id,
        ]);
        return true;
      });
      expect(
        (await repo.findBotByIdForUser(aliceBot.id, alice.id))?.connectorIds,
      ).toEqual([github.id]);

      // Soft-deleted connector also throws ConnectorNotFoundError and preserves existing mounts
      await repo.deleteConnector(linear.id, alice.id);
      await expect(
        repo.setBotConnectors(aliceBot.id, alice.id, [github.id, linear.id]),
      ).rejects.toSatisfy((err: unknown) => {
        expect(err).toBeInstanceOf(ConnectorNotFoundError);
        expect((err as ConnectorNotFoundError).missingConnectorIds).toEqual([
          linear.id,
        ]);
        return true;
      });
      expect(
        (await repo.findBotByIdForUser(aliceBot.id, alice.id))?.connectorIds,
      ).toEqual([github.id]);
    });

    it('updateBot and createDerivedBot validate and persist connectorIds atomically with zero partial writes', async () => {
      const repo = makeRepo();
      const { user: alice, defaultBot: aliceBot } =
        await repo.createUserWithDefaultBot({
          email: `alice-tx-${randomUUID()}@bots.local`,
          passwordHash: 'hash',
          displayName: 'Alice',
        });
      const { user: bob } = await repo.createUserWithDefaultBot({
        email: `bob-tx-${randomUUID()}@bots.local`,
        passwordHash: 'hash',
        displayName: 'Bob',
      });

      const github = await createUserConnector(repo, alice.id, 'github', 'GitHub');
      const linear = await createUserConnector(repo, alice.id, 'linear', 'Linear');
      const bobConn = await createUserConnector(repo, bob.id, 'bob_conn', 'Bob Conn');

      // createDerivedBot fails atomically on invalid connectorIds without leaving an orphaned Bot
      await expect(
        repo.createDerivedBot({
          userId: alice.id,
          name: 'Orphan Bot',
          systemPrompt: 'Should never exist',
          connectorIds: [github.id, bobConn.id],
        }),
      ).rejects.toSatisfy((err: unknown) => {
        expect(err).toBeInstanceOf(ConnectorNotFoundError);
        expect((err as ConnectorNotFoundError).missingConnectorIds).toEqual([
          bobConn.id,
        ]);
        return true;
      });
      expect(await repo.listBotsByUserId(alice.id)).toHaveLength(1);

      // createDerivedBot succeeds with valid deduplicated connectorIds
      const { bot: derived } = await repo.createDerivedBot({
        userId: alice.id,
        name: 'Ops Bot',
        systemPrompt: 'Ops assistant',
        connectorIds: [github.id, github.id],
      });
      expect(derived.connectorIds).toEqual([github.id]);
      expect(
        (await repo.findBotByIdForUser(derived.id, alice.id))?.connectorIds,
      ).toEqual([github.id]);

      // updateBot checks Bot ownership first (null for missing Bot even with invalid connectorIds)
      expect(
        await repo.updateBot('nonexistent-bot', alice.id, {
          name: 'Ghost',
          connectorIds: ['bad-id'],
        }),
      ).toBeNull();

      // updateBot fails atomically on invalid connectorIds without mutating Bot fields or existing mounts
      await expect(
        repo.updateBot(derived.id, alice.id, {
          name: 'Renamed Partially',
          connectorIds: [linear.id, 'missing-conn'],
        }),
      ).rejects.toSatisfy((err: unknown) => {
        expect(err).toBeInstanceOf(ConnectorNotFoundError);
        expect((err as ConnectorNotFoundError).missingConnectorIds).toEqual([
          'missing-conn',
        ]);
        return true;
      });
      const unchanged = await repo.findBotByIdForUser(derived.id, alice.id);
      expect(unchanged?.name).toBe('Ops Bot');
      expect(unchanged?.connectorIds).toEqual([github.id]);

      // updateBot persists both Bot fields and connectorIds together
      const updated = await repo.updateBot(derived.id, alice.id, {
        name: 'Platform Bot',
        connectorIds: [linear.id, linear.id],
      });
      expect(updated?.name).toBe('Platform Bot');
      expect(updated?.connectorIds).toEqual([linear.id]);

      // updateBot can clear connectorIds to []
      const cleared = await repo.updateBot(aliceBot.id, alice.id, {
        connectorIds: [],
      });
      expect(cleared?.connectorIds).toEqual([]);
    });

    it('attachConnectorToBot is idempotent, validates Bot then connector, and preserves existing mounts', async () => {
      const repo = makeRepo();
      const { user: alice, defaultBot: aliceBot } =
        await repo.createUserWithDefaultBot({
          email: `alice-attach-${randomUUID()}@bots.local`,
          passwordHash: 'hash',
          displayName: 'Alice',
        });
      const { user: bob, defaultBot: bobBot } =
        await repo.createUserWithDefaultBot({
          email: `bob-attach-${randomUUID()}@bots.local`,
          passwordHash: 'hash',
          displayName: 'Bob',
        });

      const github = await createUserConnector(repo, alice.id, 'github', 'GitHub');
      const linear = await createUserConnector(repo, alice.id, 'linear', 'Linear');
      const bobConn = await createUserConnector(repo, bob.id, 'bob_conn', 'Bob Conn');

      // Missing/unowned Bot returns null even if connector is invalid
      expect(
        await repo.attachConnectorToBot('missing-bot', alice.id, 'missing-conn'),
      ).toBeNull();
      expect(
        await repo.attachConnectorToBot(bobBot.id, alice.id, github.id),
      ).toBeNull();

      // Missing/unowned connector throws ConnectorNotFoundError
      await expect(
        repo.attachConnectorToBot(aliceBot.id, alice.id, bobConn.id),
      ).rejects.toSatisfy((err: unknown) => {
        expect(err).toBeInstanceOf(ConnectorNotFoundError);
        expect((err as ConnectorNotFoundError).missingConnectorIds).toEqual([
          bobConn.id,
        ]);
        return true;
      });

      // Attach first, attach same again (idempotent), attach second (preserves first)
      const first = await repo.attachConnectorToBot(aliceBot.id, alice.id, github.id);
      expect(first?.connectorIds).toEqual([github.id]);

      const dup = await repo.attachConnectorToBot(aliceBot.id, alice.id, github.id);
      expect(dup?.connectorIds).toEqual([github.id]);

      const both = await repo.attachConnectorToBot(aliceBot.id, alice.id, linear.id);
      expect(both?.connectorIds).toHaveLength(2);
      expect(new Set(both?.connectorIds)).toEqual(new Set([github.id, linear.id]));
    });

    it('listBotIdsByConnectorId excludes deleted Bots and deleteConnector returns active affectedBotIds', async () => {
      const repo = makeRepo();
      const { user: alice, defaultBot: aliceBot } =
        await repo.createUserWithDefaultBot({
          email: `alice-del-${randomUUID()}@bots.local`,
          passwordHash: 'hash',
          displayName: 'Alice',
        });
      const { user: bob } = await repo.createUserWithDefaultBot({
        email: `bob-del-${randomUUID()}@bots.local`,
        passwordHash: 'hash',
        displayName: 'Bob',
      });

      const github = await createUserConnector(repo, alice.id, 'github', 'GitHub');
      const { bot: botB } = await repo.createDerivedBot({
        userId: alice.id,
        name: 'Bot B',
        systemPrompt: 'Bot B',
        connectorIds: [github.id],
      });
      const { bot: botC } = await repo.createDerivedBot({
        userId: alice.id,
        name: 'Bot C',
        systemPrompt: 'Bot C',
        connectorIds: [github.id],
      });
      await repo.attachConnectorToBot(aliceBot.id, alice.id, github.id);

      expect(
        (await repo.listBotIdsByConnectorId(alice.id, github.id)).sort(),
      ).toEqual([aliceBot.id, botB.id, botC.id].sort());
      expect(await repo.listBotIdsByConnectorId(bob.id, github.id)).toEqual([]);

      // Soft-delete botC -> excluded from listBotIdsByConnectorId and from deleteConnector affectedBotIds
      await repo.deleteBot(botC.id, alice.id);
      expect(
        (await repo.listBotIdsByConnectorId(alice.id, github.id)).sort(),
      ).toEqual([aliceBot.id, botB.id].sort());

      // Cross-user delete returns { deleted: false, affectedBotIds: [] }
      expect(await repo.deleteConnector(github.id, bob.id)).toEqual({
        deleted: false,
        affectedBotIds: [],
      });

      // Owner delete returns { deleted: true, affectedBotIds } for active mounted Bots and unmounts them
      const delResult = await repo.deleteConnector(github.id, alice.id);
      expect(delResult.deleted).toBe(true);
      expect(delResult.affectedBotIds.sort()).toEqual(
        [aliceBot.id, botB.id].sort(),
      );
      expect(await repo.listBotIdsByConnectorId(alice.id, github.id)).toEqual([]);
      expect(
        (await repo.findBotByIdForUser(aliceBot.id, alice.id))?.connectorIds,
      ).toEqual([]);
      expect(
        (await repo.findBotByIdForUser(botB.id, alice.id))?.connectorIds,
      ).toEqual([]);

      // Second delete returns { deleted: false, affectedBotIds: [] }
      expect(await repo.deleteConnector(github.id, alice.id)).toEqual({
        deleted: false,
        affectedBotIds: [],
      });
    });

    it('deleteBot and resetBotToDefaults clear bot_connectors while keeping account connectors and other Bots intact', async () => {
      const repo = makeRepo();
      const { user: alice, defaultBot: aliceBot } =
        await repo.createUserWithDefaultBot({
          email: `alice-lifecycle-${randomUUID()}@bots.local`,
          passwordHash: 'hash',
          displayName: 'Alice',
        });

      const github = await createUserConnector(repo, alice.id, 'github', 'GitHub');
      const linear = await createUserConnector(repo, alice.id, 'linear', 'Linear');
      await repo.setBotConnectors(aliceBot.id, alice.id, [github.id, linear.id]);

      const { bot: derived } = await repo.createDerivedBot({
        userId: alice.id,
        name: 'Derived',
        systemPrompt: 'Derived bot',
        connectorIds: [github.id],
      });

      // resetBotToDefaults clears connectors on aliceBot only, keeping account records & derived mounts intact
      const resetBot = await repo.resetBotToDefaults(aliceBot.id, alice.id);
      expect(resetBot?.connectorIds).toEqual([]);
      expect(
        (await repo.findBotByIdForUser(aliceBot.id, alice.id))?.connectorIds,
      ).toEqual([]);
      expect(await repo.listBotIdsByConnectorId(alice.id, github.id)).toEqual([
        derived.id,
      ]);
      expect(await repo.listBotIdsByConnectorId(alice.id, linear.id)).toEqual([]);
      expect(await repo.listConnectorsByUserId(alice.id)).toHaveLength(2);

      // deleteBot clears connectors on derived while keeping account connectors intact
      expect(await repo.deleteBot(derived.id, alice.id)).toBe(true);
      expect(await repo.listBotIdsByConnectorId(alice.id, github.id)).toEqual([]);
      expect(await repo.listConnectorsByUserId(alice.id)).toHaveLength(2);
    });
  },
);

describe('Strict Connector Scoping Callers (WS + Self-Config MCP)', () => {
  it('maps ConnectorNotFoundError to NOT_FOUND in WS and CONNECTOR_NOT_FOUND in MCP with zero partial writes', async () => {
    const repo = new InMemoryBotsRepository();
    const { user, defaultBot } = await repo.createUserWithDefaultBot({
      email: 'callers@bots.local',
      passwordHash: 'hash',
      displayName: 'Caller User',
    });
    const github = await repo.createConnector({
      userId: user.id,
      name: 'GitHub',
      slug: 'github',
      transport: 'http',
      url: 'https://api.githubcopilot.com/mcp/',
      encryptedHeaders: '',
      headerKeys: [],
      approvalMode: 'write_only',
      enabled: true,
    });
    await repo.setBotConnectors(defaultBot.id, user.id, [github.id]);

    const fakeRegistry = {
      broadcastToUser: () => 1,
    } as unknown as WsConnectionRegistry;

    // 1. WS bots.setConnectors rejects missing connector with NOT_FOUND and preserves existing mount
    const wsErrors: Array<{ code: string; message: string }> = [];
    const wsOks: unknown[] = [];
    const makeWsCtx = (rawParams: unknown) => ({
      conn: { userId: user.id } as never,
      repository: repo,
      registry: fakeRegistry,
      connectorEncryptionKey: Buffer.alloc(32, 9),
      reply: {
        ok: (data: unknown) => wsOks.push(data),
        error: (code: string, message: string) =>
          wsErrors.push({ code, message }),
        params: <
          S extends { safeParse: (v: unknown) => { success: boolean; data?: unknown } },
        >(
          schema: S,
        ) => {
          const res = schema.safeParse(rawParams);
          return res.success ? res.data : null;
        },
      },
    });

    await handleBotsSetConnectors(
      makeWsCtx({
        botId: defaultBot.id,
        connectorIds: [github.id, 'missing-conn'],
      }) as never,
    );
    expect(wsErrors).toHaveLength(1);
    expect(wsErrors[0]!.code).toBe('NOT_FOUND');
    expect(
      (await repo.findBotByIdForUser(defaultBot.id, user.id))?.connectorIds,
    ).toEqual([github.id]);

    // 2. WS connectors.delete unpacks { deleted } and returns NOT_FOUND when absent
    wsErrors.length = 0;
    await handleConnectorsDelete(
      makeWsCtx({ connectorId: 'does-not-exist' }) as never,
    );
    expect(wsErrors).toHaveLength(1);
    expect(wsErrors[0]!.code).toBe('NOT_FOUND');

    // 3. WS connectors.create(mountBotId) uses attachConnectorToBot preserving existing mount
    wsOks.length = 0;
    await handleConnectorsCreate(
      makeWsCtx({
        name: 'Linear',
        transport: 'http',
        url: 'https://mcp.linear.app/mcp',
        mountBotId: defaultBot.id,
      }) as never,
    );
    const linearId = (wsOks[0] as { connector: { id: string } }).connector.id;
    expect(
      (await repo.findBotByIdForUser(defaultBot.id, user.id))?.connectorIds,
    ).toEqual([github.id, linearId]);

    // 4. MCP self-config tools return CONNECTOR_NOT_FOUND without partial updates or orphaned Bots
    const dispatcher = createSelfConfigToolDispatcher({
      userId: user.id,
      currentBotId: defaultBot.id,
      repository: repo,
      registry: fakeRegistry,
    });

    const setRes = await dispatcher.invoke('set_bot_connectors', {
      connectorIds: ['missing-conn'],
    });
    expect(setRes.ok).toBe(false);
    expect(setRes.code).toBe('CONNECTOR_NOT_FOUND');
    expect(
      (await repo.findBotByIdForUser(defaultBot.id, user.id))?.connectorIds,
    ).toEqual([github.id, linearId]);

    const updateRes = await dispatcher.invoke('update_self_bot', {
      name: 'Half-Updated Prime',
      connectorIds: [github.id, 'missing-conn'],
    });
    expect(updateRes.ok).toBe(false);
    expect(updateRes.code).toBe('CONNECTOR_NOT_FOUND');
    const primeAfterFailedUpdate = await repo.findBotByIdForUser(
      defaultBot.id,
      user.id,
    );
    expect(primeAfterFailedUpdate?.name).toBe('Prime');
    expect(primeAfterFailedUpdate?.connectorIds).toEqual([github.id, linearId]);

    const createRes = await dispatcher.invoke('create_bot', {
      name: 'Orphan Bot',
      systemPrompt: 'Never created',
      connectorIds: [github.id, 'missing-conn'],
    });
    expect(createRes.ok).toBe(false);
    expect(createRes.code).toBe('CONNECTOR_NOT_FOUND');
    expect(await repo.listBotsByUserId(user.id)).toHaveLength(1);

    // 5. MCP delete_connector unpacks { deleted } and returns CONNECTOR_NOT_FOUND when absent
    const delMissing = await dispatcher.invoke('delete_connector', {
      connectorId: 'missing-conn',
      userConfirmed: true,
    });
    expect(delMissing.ok).toBe(false);
    expect(delMissing.code).toBe('CONNECTOR_NOT_FOUND');
  });
});
