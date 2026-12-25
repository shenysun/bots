import { randomUUID } from 'node:crypto';
import { afterEach, describe, expect, it } from 'vitest';
import { hashPassword } from '../src/auth/password.js';
import { toUserRecord } from '../src/repositories/mappers.js';
import { InMemoryBotsRepository } from '../src/repositories/memory-repository.js';
import { MySqlBotsRepository } from '../src/repositories/mysql-repository.js';
import type { BotsRepository } from '../src/repositories/types.js';

const mysqlTestUrl = process.env.BOTS_TEST_MYSQL_URL;

const backends: Array<{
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

describe('toUserRecord mapper', () => {
  it('maps routineWriteGuardEnabled from the bots_users row', () => {
    const createdAt = new Date('2026-12-25T10:00:00.000Z');
    const record = toUserRecord({
      id: 'user-1',
      email: 'owner@bots.local',
      passwordHash: 'hash',
      displayName: 'Owner',
      routineWriteGuardEnabled: false,
      createdAt,
      updatedAt: createdAt,
    });
    expect(record.routineWriteGuardEnabled).toBe(false);
  });
});

describe.each(backends)(
  'Routine Write Guard repository parity ($label)',
  ({ createRepo }) => {
    const reposToClose: BotsRepository[] = [];

    async function seedUser() {
      const repo = createRepo();
      reposToClose.push(repo);
      const { user } = await repo.createUserWithDefaultBot({
        email: `rwg-${randomUUID()}@bots.local`,
        passwordHash: await hashPassword('password123'),
        displayName: 'Guard Tester',
      });
      return { repo, user };
    }

    afterEach(async () => {
      while (reposToClose.length > 0) {
        const repo = reposToClose.pop();
        await repo?.close();
      }
    });

    it('defaults new users to routineWriteGuardEnabled = true and persists toggles', async () => {
      const { repo, user } = await seedUser();

      expect(user.routineWriteGuardEnabled).toBe(true);
      expect(await repo.getRoutineWriteGuardEnabled(user.id)).toBe(true);
      expect((await repo.findUserById(user.id))?.routineWriteGuardEnabled).toBe(
        true,
      );
      expect(
        (await repo.findUserByEmail(user.email))?.routineWriteGuardEnabled,
      ).toBe(true);

      // Disable guard
      expect(await repo.setRoutineWriteGuardEnabled(user.id, false)).toBe(false);
      expect(await repo.getRoutineWriteGuardEnabled(user.id)).toBe(false);
      expect((await repo.findUserById(user.id))?.routineWriteGuardEnabled).toBe(
        false,
      );

      // Idempotent set to the same value still returns the persisted boolean
      expect(await repo.setRoutineWriteGuardEnabled(user.id, false)).toBe(false);

      // Re-enable guard
      expect(await repo.setRoutineWriteGuardEnabled(user.id, true)).toBe(true);
      expect(await repo.getRoutineWriteGuardEnabled(user.id)).toBe(true);
    });

    it('returns null for missing users on get and set', async () => {
      const repo = createRepo();
      reposToClose.push(repo);

      expect(await repo.getRoutineWriteGuardEnabled('missing-user')).toBeNull();
      expect(
        await repo.setRoutineWriteGuardEnabled('missing-user', false),
      ).toBeNull();
    });
  },
);
