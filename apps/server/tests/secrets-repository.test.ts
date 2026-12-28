import { randomUUID } from 'node:crypto';
import { ExecutionSecretDtoSchema } from '@bots/protocol';
import { afterEach, describe, expect, it } from 'vitest';
import { InMemoryBotsRepository } from '../src/repositories/memory-repository.js';
import { MySqlBotsRepository } from '../src/repositories/mysql-repository.js';
import {
  DuplicateSecretNameError,
  SecretNotFoundError,
  type BotsRepository,
} from '../src/repositories/types.js';
import {
  decryptSecretValue,
  deriveSecretEncryptionKey,
  encryptSecretValue,
} from '../src/secrets/crypto.js';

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
  'Execution Secrets Repository Parity ($label)',
  ({ createRepo }) => {
    const repos: BotsRepository[] = [];
    const encryptionKey = deriveSecretEncryptionKey(
      'repo-parity-test-root-secret-16+',
    );

    function makeRepo(): BotsRepository {
      const repo = createRepo();
      repos.push(repo);
      return repo;
    }

    async function seedUser(repo: BotsRepository, prefix: string) {
      return repo.createUserWithDefaultBot({
        email: `${prefix}-${randomUUID()}@bots.local`,
        passwordHash: 'hash',
        displayName: prefix,
      });
    }

    afterEach(async () => {
      while (repos.length > 0) {
        await repos.pop()?.close();
      }
    });

    it('round-trips encrypted secrets with write-only DTO hygiene and cross-user isolation', async () => {
      const repo = makeRepo();
      const { user: alice } = await seedUser(repo, 'alice');
      const { user: bob } = await seedUser(repo, 'bob');

      const rawValue = 'sec_test_stripe_live_value_001';
      const encryptedValue = encryptSecretValue(rawValue, encryptionKey);

      const created = await repo.createSecret({
        userId: alice.id,
        name: 'STRIPE_API_KEY',
        description: 'Billing API credential',
        encryptedValue,
        targetScope: 'cloud_sandbox',
      });

      // Strict DTO check ensures no ciphertext, plaintext, or userId leaks onto ExecutionSecretDto
      expect(ExecutionSecretDtoSchema.strict().parse(created)).toEqual(created);
      expect(created.name).toBe('STRIPE_API_KEY');
      expect(created.description).toBe('Billing API credential');
      expect(created.targetScope).toBe('cloud_sandbox');
      expect(JSON.stringify(created)).not.toContain(rawValue);
      expect(JSON.stringify(created)).not.toContain(encryptedValue);

      // List and find return write-only DTOs isolated by userId
      expect(await repo.listSecretsByUserId(alice.id)).toEqual([created]);
      expect(await repo.listSecretsByUserId(bob.id)).toEqual([]);
      expect(await repo.findSecretByIdForUser(created.id, alice.id)).toEqual(
        created,
      );
      expect(await repo.findSecretByIdForUser(created.id, bob.id)).toBeNull();
      expect(
        await repo.listSecretsByIds(alice.id, [created.id]),
      ).toEqual([created]);
      expect(await repo.listSecretsByIds(bob.id, [created.id])).toEqual([]);

      // Internal record lookup decrypts back to the exact plaintext
      const records = await repo.listSecretRecordsByIds(alice.id, [created.id]);
      expect(records).toHaveLength(1);
      expect(
        decryptSecretValue(records[0]!.encryptedValue, encryptionKey),
      ).toBe(rawValue);
      expect(
        await repo.listSecretRecordsByIds(bob.id, [created.id]),
      ).toEqual([]);

      // Update rotates encryptedValue and metadata monotonically without leaking ciphertext
      const rotatedPlaintext = 'sec_test_stripe_rotated_002';
      const updated = await repo.updateSecret(created.id, alice.id, {
        description: 'Rotated billing credential',
        targetScope: 'desktop_host',
        encryptedValue: encryptSecretValue(rotatedPlaintext, encryptionKey),
      });
      expect(updated).not.toBeNull();
      expect(ExecutionSecretDtoSchema.strict().parse(updated)).toEqual(updated);
      expect(updated!.description).toBe('Rotated billing credential');
      expect(updated!.targetScope).toBe('desktop_host');
      expect(Date.parse(updated!.updatedAt)).toBeGreaterThan(
        Date.parse(created.updatedAt),
      );
      expect(
        await repo.updateSecret(created.id, bob.id, { description: 'hacked' }),
      ).toBeNull();

      const updatedRecords = await repo.listSecretRecordsByIds(alice.id, [
        created.id,
      ]);
      expect(
        decryptSecretValue(updatedRecords[0]!.encryptedValue, encryptionKey),
      ).toBe(rotatedPlaintext);
    });

    it('enforces unique (userId, name) on create and update while allowing different users the same name', async () => {
      const repo = makeRepo();
      const { user: alice } = await seedUser(repo, 'alice');
      const { user: bob } = await seedUser(repo, 'bob');

      const s1 = await repo.createSecret({
        userId: alice.id,
        name: 'GH_TOKEN',
        encryptedValue: encryptSecretValue('sec_test_val_1', encryptionKey),
      });
      expect(s1.targetScope).toBe('both');
      expect(s1.description).toBe('');

      const s2 = await repo.createSecret({
        userId: alice.id,
        name: 'NPM_TOKEN',
        encryptedValue: encryptSecretValue('sec_test_val_2', encryptionKey),
      });

      // Duplicate for same user fails on create
      await expect(
        repo.createSecret({
          userId: alice.id,
          name: 'GH_TOKEN',
          encryptedValue: encryptSecretValue('sec_test_val_3', encryptionKey),
        }),
      ).rejects.toBeInstanceOf(DuplicateSecretNameError);

      // Duplicate for same user fails on rename
      await expect(
        repo.updateSecret(s2.id, alice.id, { name: 'GH_TOKEN' }),
      ).rejects.toBeInstanceOf(DuplicateSecretNameError);

      // Updating with same name succeeds
      const renamedSame = await repo.updateSecret(s1.id, alice.id, {
        name: 'GH_TOKEN',
        description: 'Same name update',
      });
      expect(renamedSame?.description).toBe('Same name update');

      // Different user can use the same name
      const bobSecret = await repo.createSecret({
        userId: bob.id,
        name: 'GH_TOKEN',
        encryptedValue: encryptSecretValue('sec_test_bob_val', encryptionKey),
      });
      expect(bobSecret.name).toBe('GH_TOKEN');
    });

    it('validates Bot & secret ownership transactionally in setBotSecrets and hydrates BotDto.secretIds', async () => {
      const repo = makeRepo();
      const { user: alice, defaultBot: aliceBot } = await seedUser(
        repo,
        'alice',
      );
      const { user: bob, defaultBot: bobBot } = await seedUser(repo, 'bob');

      expect(aliceBot.secretIds).toEqual([]);

      const s1 = await repo.createSecret({
        userId: alice.id,
        name: 'API_ONE',
        encryptedValue: encryptSecretValue('sec_test_one_111', encryptionKey),
      });
      const s2 = await repo.createSecret({
        userId: alice.id,
        name: 'API_TWO',
        encryptedValue: encryptSecretValue('sec_test_two_222', encryptionKey),
      });
      const bobSecret = await repo.createSecret({
        userId: bob.id,
        name: 'BOB_API',
        encryptedValue: encryptSecretValue('sec_test_bob_333', encryptionKey),
      });

      // Missing or unowned Bot returns null even with invalid secretIds
      expect(
        await repo.setBotSecrets('nonexistent-bot', alice.id, ['missing-sec']),
      ).toBeNull();
      expect(
        await repo.setBotSecrets(bobBot.id, alice.id, ['missing-sec']),
      ).toBeNull();

      // Valid deduplicated mount hydrates across all Bot query methods
      const mounted = await repo.setBotSecrets(aliceBot.id, alice.id, [
        s1.id,
        s1.id,
      ]);
      expect(mounted?.secretIds).toEqual([s1.id]);
      expect(
        (await repo.findBotByIdForUser(aliceBot.id, alice.id))?.secretIds,
      ).toEqual([s1.id]);
      expect(
        (await repo.findBotRecordByIdForUser(aliceBot.id, alice.id))?.secretIds,
      ).toEqual([s1.id]);
      expect(
        (await repo.listBotsByUserId(alice.id))[0]?.secretIds,
      ).toEqual([s1.id]);
      expect(
        (await repo.listBotRecordsByUserId(alice.id))[0]?.secretIds,
      ).toEqual([s1.id]);
      expect(await repo.listBotIdsBySecretId(alice.id, s1.id)).toEqual([
        aliceBot.id,
      ]);

      // Invalid or other-user secret IDs reject atomically without mutating existing mounts
      await expect(
        repo.setBotSecrets(aliceBot.id, alice.id, [
          s2.id,
          'missing-a',
          bobSecret.id,
          'missing-a',
        ]),
      ).rejects.toSatisfy((err: unknown) => {
        expect(err).toBeInstanceOf(SecretNotFoundError);
        expect((err as SecretNotFoundError).missingSecretIds).toEqual([
          'missing-a',
          bobSecret.id,
        ]);
        return true;
      });
      expect(
        (await repo.findBotByIdForUser(aliceBot.id, alice.id))?.secretIds,
      ).toEqual([s1.id]);
    });

    it('clears join rows on resetBotToDefaults and deleteBot while keeping account secrets, and hard-deletes secrets returning affectedBotIds', async () => {
      const repo = makeRepo();
      const { user: alice, defaultBot } = await seedUser(repo, 'alice');
      const { user: bob } = await seedUser(repo, 'bob');
      const { bot: specialist } = await repo.createDerivedBot({
        userId: alice.id,
        name: 'Deploy Bot',
        systemPrompt: 'You deploy services.',
      });
      const { bot: toDeleteBot } = await repo.createDerivedBot({
        userId: alice.id,
        name: 'Temp Bot',
        systemPrompt: 'Temporary.',
      });

      const s1 = await repo.createSecret({
        userId: alice.id,
        name: 'DEPLOY_TOKEN',
        encryptedValue: encryptSecretValue('sec_test_deploy_1', encryptionKey),
      });
      const s2 = await repo.createSecret({
        userId: alice.id,
        name: 'METRICS_KEY',
        encryptedValue: encryptSecretValue('sec_test_metrics_2', encryptionKey),
      });

      await repo.setBotSecrets(defaultBot.id, alice.id, [s1.id, s2.id]);
      await repo.setBotSecrets(specialist.id, alice.id, [s1.id]);
      await repo.setBotSecrets(toDeleteBot.id, alice.id, [s1.id]);

      // resetBotToDefaults clears bot join rows without deleting account secrets
      const resetBot = await repo.resetBotToDefaults(defaultBot.id, alice.id);
      expect(resetBot?.secretIds).toEqual([]);
      expect(
        (await repo.findBotByIdForUser(defaultBot.id, alice.id))?.secretIds,
      ).toEqual([]);
      expect(await repo.listSecretsByUserId(alice.id)).toHaveLength(2);

      // deleteBot clears bot join rows without deleting account secrets
      expect(await repo.deleteBot(toDeleteBot.id, alice.id)).toBe(true);
      expect(await repo.listBotIdsBySecretId(alice.id, s1.id)).toEqual([
        specialist.id,
      ]);
      expect(await repo.listSecretsByUserId(alice.id)).toHaveLength(2);

      // Other user cannot delete Alice's secret
      expect(await repo.deleteSecret(s1.id, bob.id)).toEqual({
        deleted: false,
        affectedBotIds: [],
      });

      // Hard-delete returns only active mounted affectedBotIds, purges ciphertext + join rows, and frees name for reuse
      const deleted = await repo.deleteSecret(s1.id, alice.id);
      expect(deleted).toEqual({
        deleted: true,
        affectedBotIds: [specialist.id],
      });
      expect(await repo.findSecretByIdForUser(s1.id, alice.id)).toBeNull();
      expect(
        await repo.listSecretRecordsByIds(alice.id, [s1.id]),
      ).toEqual([]);
      expect(
        (await repo.findBotByIdForUser(specialist.id, alice.id))?.secretIds,
      ).toEqual([]);

      // Name can be recreated immediately after hard-delete
      const recreated = await repo.createSecret({
        userId: alice.id,
        name: 'DEPLOY_TOKEN',
        encryptedValue: encryptSecretValue('sec_test_deploy_new', encryptionKey),
      });
      expect(recreated.name).toBe('DEPLOY_TOKEN');
      expect(recreated.id).not.toBe(s1.id);
    });
  },
);
