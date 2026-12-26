import fs from 'node:fs';
import path from 'node:path';
import { getTableConfig } from 'drizzle-orm/mysql-core';
import { describe, expect, it } from 'vitest';
import { parseServerEnv } from '../src/config/env.js';
import {
  botsArtifactRevisions,
  botsArtifacts,
  botsAttachments,
  botsAuthSessions,
  botsBotConnectors,
  botsBotSkills,
  botsBots,
  botsChatRuns,
  botsCloudSandboxes,
  botsDesktopHosts,
  botsDigestSettings,
  botsGroupMembers,
  botsGroups,
  botsMcpConnectors,
  botsPushSubscriptions,
  botsRoutineRuns,
  botsRoutines,
  botsSkills,
  botsTranscriptEntries,
  botsUsers,
} from '../src/db/schema.js';

describe('ADR-0003 MySQL Schema & Env Validation', () => {
  it('enforces bots_ table prefix and idx_bots_* / uq_bots_* index names on all tables', () => {
    const tables = [
      botsUsers,
      botsAuthSessions,
      botsBots,
      botsGroups,
      botsGroupMembers,
      botsMcpConnectors,
      botsBotConnectors,
      botsAttachments,
      botsRoutines,
      botsRoutineRuns,
      botsDigestSettings,
      botsPushSubscriptions,
      botsTranscriptEntries,
      botsCloudSandboxes,
      botsChatRuns,
      botsDesktopHosts,
      botsArtifacts,
      botsArtifactRevisions,
      botsSkills,
      botsBotSkills,
    ];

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
    const guardCol = getTableConfig(botsUsers).columns.find(
      (col) => col.name === 'routine_write_guard_enabled',
    );
    expect(guardCol?.notNull).toBe(true);
    expect(guardCol?.default).toBe(true);
    expect(getTableConfig(botsAuthSessions).name).toBe('bots_auth_sessions');
    expect(getTableConfig(botsBots).name).toBe('bots_bots');
    const botArchivedCol = getTableConfig(botsBots).columns.find(
      (col) => col.name === 'archived_at',
    );
    expect(botArchivedCol).toBeDefined();
    expect(botArchivedCol?.notNull).toBe(false);
    const groupArchivedCol = getTableConfig(botsGroups).columns.find(
      (col) => col.name === 'archived_at',
    );
    expect(groupArchivedCol).toBeDefined();
    expect(groupArchivedCol?.notNull).toBe(false);
    expect(getTableConfig(botsTranscriptEntries).name).toBe(
      'bots_transcript_entries',
    );
    expect(getTableConfig(botsCloudSandboxes).name).toBe(
      'bots_cloud_sandboxes',
    );
    expect(getTableConfig(botsChatRuns).name).toBe('bots_chat_runs');
    expect(getTableConfig(botsDesktopHosts).name).toBe('bots_desktop_hosts');
    expect(getTableConfig(botsArtifacts).name).toBe('bots_artifacts');
    expect(getTableConfig(botsArtifactRevisions).name).toBe(
      'bots_artifact_revisions',
    );
    expect(getTableConfig(botsSkills).name).toBe('bots_skills');
    expect(getTableConfig(botsBotSkills).name).toBe('bots_bot_skills');
    expect(getTableConfig(botsRoutines).name).toBe('bots_routines');
    expect(getTableConfig(botsRoutineRuns).name).toBe('bots_routine_runs');
    const digestCfg = getTableConfig(botsDigestSettings);
    expect(digestCfg.name).toBe('bots_digest_settings');
    expect(digestCfg.foreignKeys).toHaveLength(0);
    expect(digestCfg.columns.find((c) => c.name === 'user_id')?.primary).toBe(
      true,
    );
    expect(
      digestCfg.indexes.map((idx) => idx.config.name),
    ).toContain('idx_bots_digest_settings_due');
    expect(getTableConfig(botsPushSubscriptions).name).toBe(
      'bots_push_subscriptions',
    );
  });

  it('validates generated SQL migration files only touch bots_* tables', () => {
    const drizzleDir = path.resolve(import.meta.dirname, '../drizzle');
    const sqlFiles = fs
      .readdirSync(drizzleDir)
      .filter((file) => file.endsWith('.sql'));
    expect(sqlFiles.length).toBeGreaterThan(0);

    for (const file of sqlFiles) {
      const sql = fs.readFileSync(path.join(drizzleDir, file), 'utf8');
      const tableMatches = [
        ...sql.matchAll(/(?:CREATE|ALTER) TABLE `([^`]+)`/g),
      ];
      expect(tableMatches.length).toBeGreaterThan(0);
      for (const match of tableMatches) {
        expect(match[1]?.startsWith('bots_')).toBe(true);
      }
      expect(sql).not.toMatch(/DROP DATABASE|CREATE DATABASE|USE `/i);
    }

    const journal = JSON.parse(
      fs.readFileSync(path.join(drizzleDir, 'meta/_journal.json'), 'utf8'),
    ) as { entries: Array<{ idx: number; tag: string }> };
    expect(journal.entries.map((entry) => entry.idx)).toEqual(
      journal.entries.map((_, index) => index),
    );
    for (const entry of journal.entries) {
      expect(fs.existsSync(path.join(drizzleDir, `${entry.tag}.sql`))).toBe(
        true,
      );
      const prefix = String(entry.idx).padStart(4, '0');
      expect(
        fs.existsSync(
          path.join(drizzleDir, `meta/${prefix}_snapshot.json`),
        ),
      ).toBe(true);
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
