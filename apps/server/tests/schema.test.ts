import fs from 'node:fs';
import path from 'node:path';
import { getTableConfig } from 'drizzle-orm/mysql-core';
import { describe, expect, it } from 'vitest';
import { LlmModelIdSchema, parseServerEnv } from '../src/config/env.js';
import {
  botsArtifactRevisions,
  botsArtifacts,
  botsAttachments,
  botsAuthSessions,
  botsBotConnectors,
  botsBotSecrets,
  botsBotSkills,
  botsBots,
  botsChatRuns,
  botsCloudSandboxes,
  botsDesktopHosts,
  botsDigestSettings,
  botsExecutionSecrets,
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
      botsExecutionSecrets,
      botsBotSecrets,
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
    for (const colName of ['max_steps_per_run', 'max_spend_cents'] as const) {
      const botCol = getTableConfig(botsBots).columns.find(
        (col) => col.name === colName,
      );
      expect(botCol).toBeDefined();
      expect(botCol?.notNull).toBe(false);
      const routineCol = getTableConfig(botsRoutines).columns.find(
        (col) => col.name === colName,
      );
      expect(routineCol).toBeDefined();
      expect(routineCol?.notNull).toBe(false);
    }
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
    const secretsCfg = getTableConfig(botsExecutionSecrets);
    expect(secretsCfg.name).toBe('bots_execution_secrets');
    expect(secretsCfg.foreignKeys).toHaveLength(0);
    expect(secretsCfg.columns.map((c) => c.name)).toEqual([
      'id',
      'user_id',
      'name',
      'description',
      'encrypted_value',
      'target_scope',
      'created_at',
      'updated_at',
    ]);
    expect(secretsCfg.indexes.map((idx) => idx.config.name)).toEqual(
      expect.arrayContaining([
        'uq_bots_execution_secrets_user_name',
        'idx_bots_execution_secrets_user_id',
      ]),
    );
    const botSecretsCfg = getTableConfig(botsBotSecrets);
    expect(botSecretsCfg.name).toBe('bots_bot_secrets');
    expect(botSecretsCfg.foreignKeys).toHaveLength(0);
    expect(botSecretsCfg.columns.map((c) => c.name)).toEqual([
      'bot_id',
      'secret_id',
      'created_at',
    ]);
    expect(botSecretsCfg.indexes.map((idx) => idx.config.name)).toEqual(
      expect.arrayContaining([
        'uq_bots_bot_secrets_bot_secret',
        'idx_bots_bot_secrets_secret_id',
      ]),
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
    expect(journal.entries.some((entry) => entry.tag === '0025_execution_secrets')).toBe(
      true,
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

  it('validates LlmModelIdSchema and all five LLM model environment variables strictly', () => {
    expect(LlmModelIdSchema.parse('  agy-cli/claude-sonnet-5-5  ')).toBe(
      'agy-cli/claude-sonnet-5-5',
    );

    const invalidIds = [
      '',
      '   ',
      'claude sonnet',
      'claude\tsonnet',
      'claude\nsonnet',
      'claude\x00sonnet',
      'claude\x07sonnet',
      'claude\x1fsonnet',
      'claude\x7fsonnet',
    ];
    for (const bad of invalidIds) {
      expect(LlmModelIdSchema.safeParse(bad).success).toBe(false);
    }

    const baseValid = {
      SESSION_SECRET: 'super-secret-value-at-least-16',
    };

    const trimmed = parseServerEnv({
      ...baseValid,
      BOTS_LLM_MODEL: '  agy-cli/claude-sonnet-5-5  ',
      BOTS_GROUP_ROUTER_MODEL: '  openrouter/anthropic/claude-haiku-4-5  ',
      BOTS_LLM_TIER_FAST: '  claude-haiku-4-5  ',
      BOTS_LLM_TIER_BALANCED: '  claude-sonnet-4-6  ',
      BOTS_LLM_TIER_DEEP: '  claude-opus-4-6  ',
    });
    expect(trimmed.BOTS_LLM_MODEL).toBe('agy-cli/claude-sonnet-5-5');
    expect(trimmed.BOTS_GROUP_ROUTER_MODEL).toBe(
      'openrouter/anthropic/claude-haiku-4-5',
    );
    expect(trimmed.BOTS_LLM_TIER_FAST).toBe('claude-haiku-4-5');
    expect(trimmed.BOTS_LLM_TIER_BALANCED).toBe('claude-sonnet-4-6');
    expect(trimmed.BOTS_LLM_TIER_DEEP).toBe('claude-opus-4-6');

    const llmEnvKeys = [
      'BOTS_LLM_MODEL',
      'BOTS_GROUP_ROUTER_MODEL',
      'BOTS_LLM_TIER_FAST',
      'BOTS_LLM_TIER_BALANCED',
      'BOTS_LLM_TIER_DEEP',
    ] as const;

    for (const key of llmEnvKeys) {
      for (const bad of ['', '   ', 'model with space', 'model\x07bell', 'model\x7fdel']) {
        expect(() =>
          parseServerEnv({
            ...baseValid,
            [key]: bad,
          }),
        ).toThrow(new RegExp(key));
      }
    }
  });

  it('parses Run Budget defaults and rejects invalid BOTS_RUN_* env overrides strictly', () => {
    const baseValid = {
      SESSION_SECRET: 'super-secret-value-at-least-16',
    };

    const defaults = parseServerEnv(baseValid);
    expect(defaults.BOTS_RUN_INTERACTIVE_MAX_STEPS).toBe(50);
    expect(defaults.BOTS_RUN_INTERACTIVE_MAX_SPEND_USD).toBeUndefined();
    expect(defaults.BOTS_RUN_ROUTINE_MAX_STEPS).toBe(20);
    expect(defaults.BOTS_RUN_ROUTINE_MAX_SPEND_USD).toBe(1);

    const custom = parseServerEnv({
      ...baseValid,
      BOTS_RUN_INTERACTIVE_MAX_STEPS: '1',
      BOTS_RUN_INTERACTIVE_MAX_SPEND_USD: '0.01',
      BOTS_RUN_ROUTINE_MAX_STEPS: '200',
      BOTS_RUN_ROUTINE_MAX_SPEND_USD: '1000.00',
    });
    expect(custom.BOTS_RUN_INTERACTIVE_MAX_STEPS).toBe(1);
    expect(custom.BOTS_RUN_INTERACTIVE_MAX_SPEND_USD).toBe(0.01);
    expect(custom.BOTS_RUN_ROUTINE_MAX_STEPS).toBe(200);
    expect(custom.BOTS_RUN_ROUTINE_MAX_SPEND_USD).toBe(1000);

    for (const key of [
      'BOTS_RUN_INTERACTIVE_MAX_STEPS',
      'BOTS_RUN_ROUTINE_MAX_STEPS',
    ] as const) {
      for (const bad of ['', '   ', '0', '-5', '201', '10.5', 'abc']) {
        expect(() =>
          parseServerEnv({ ...baseValid, [key]: bad }),
        ).toThrow(new RegExp(key));
      }
    }

    for (const key of [
      'BOTS_RUN_INTERACTIVE_MAX_SPEND_USD',
      'BOTS_RUN_ROUTINE_MAX_SPEND_USD',
    ] as const) {
      for (const bad of [
        '',
        '   ',
        '0',
        '-1',
        '0.009',
        '1000.01',
        'Infinity',
        'NaN',
        'abc',
      ]) {
        expect(() =>
          parseServerEnv({ ...baseValid, [key]: bad }),
        ).toThrow(new RegExp(key));
      }
    }
  });
});
