import fs from 'node:fs';
import path from 'node:path';
import { getTableConfig } from 'drizzle-orm/mysql-core';
import { describe, expect, it } from 'vitest';
import { parseServerEnv } from '../src/config/env.js';
import {
  botsAuthSessions,
  botsBots,
  botsThreads,
  botsUsers,
} from '../src/db/schema.js';

describe('ADR-0003 MySQL Schema & Env Validation', () => {
  it('enforces bots_ table prefix and idx_bots_* / uq_bots_* index names on all tables', () => {
    const tables = [botsUsers, botsAuthSessions, botsBots, botsThreads];

    for (const table of tables) {
      const cfg = getTableConfig(table);
      expect(cfg.name.startsWith('bots_')).toBe(true);

      for (const idx of cfg.indexes) {
        const idxName = idx.config.name;
        const isUnique = idx.config.unique;
        if (isUnique) {
          expect(idxName.startsWith('uq_bots_')).toBe(true);
        } else {
          expect(idxName.startsWith('idx_bots_')).toBe(true);
        }
      }
    }

    expect(getTableConfig(botsUsers).name).toBe('bots_users');
    expect(getTableConfig(botsAuthSessions).name).toBe('bots_auth_sessions');
    expect(getTableConfig(botsBots).name).toBe('bots_bots');
    expect(getTableConfig(botsThreads).name).toBe('bots_threads');
  });

  it('validates generated SQL migration files only touch bots_* tables', () => {
    const drizzleDir = path.resolve(import.meta.dirname, '../drizzle');
    const sqlFiles = fs
      .readdirSync(drizzleDir)
      .filter((file) => file.endsWith('.sql'));
    expect(sqlFiles.length).toBeGreaterThan(0);

    for (const file of sqlFiles) {
      const sql = fs.readFileSync(path.join(drizzleDir, file), 'utf8');
      const createTableMatches = [...sql.matchAll(/CREATE TABLE `([^`]+)`/g)];
      expect(createTableMatches.length).toBeGreaterThan(0);
      for (const match of createTableMatches) {
        expect(match[1]?.startsWith('bots_')).toBe(true);
      }
      expect(sql).not.toMatch(/DROP DATABASE|CREATE DATABASE|USE `/i);
    }
  });

  it('fails fast on missing or invalid environment variables', () => {
    expect(() =>
      parseServerEnv({
        NODE_ENV: 'production',
        SESSION_SECRET: 'short',
        MYSQL_URL: 'mysql://user:pass@localhost:3306/bots',
      }),
    ).toThrow(/SESSION_SECRET/);

    expect(() =>
      parseServerEnv(
        {
          NODE_ENV: 'production',
          SESSION_SECRET: 'super-secret-value-at-least-16',
        },
        { requireMysql: true },
      ),
    ).toThrow(/MYSQL_URL/);

    expect(() =>
      parseServerEnv({
        NODE_ENV: 'production',
        SESSION_SECRET: 'super-secret-value-at-least-16',
        MYSQL_URL: 'mysql://user:pass@localhost:3306/bots',
        ENABLE_DEV_LOGIN: 'true',
      }),
    ).toThrow(/ENABLE_DEV_LOGIN/);
  });
});
