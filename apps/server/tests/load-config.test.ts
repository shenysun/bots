import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { loadServerConfig } from '../src/config/load-config.js';

const tempDirs: string[] = [];

function createTempWorkspace(): string {
  const dir = mkdtempSync(join(tmpdir(), 'bots-yaml-config-test-'));
  mkdirSync(join(dir, 'config'), { recursive: true });
  tempDirs.push(dir);
  return dir;
}

afterEach(() => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop();
    if (dir) {
      rmSync(dir, { recursive: true, force: true });
    }
  }
});

describe('loadServerConfig (YAML)', () => {
  it('loads layered YAML config and merges bots.<NODE_ENV>.yaml with bots.local.yaml and env overrides', () => {
    const dir = createTempWorkspace();
    writeFileSync(
      join(dir, 'config/bots.development.yaml'),
      [
        'server:',
        '  host: 127.0.0.1',
        '  port: 3000',
        'auth:',
        '  sessionSecret: dev-secret-0123456789',
        '  enableDevLogin: true',
        'llm:',
        '  model: agy-cli/claude-sonnet-5-5',
        '  anthropic:',
        '    baseUrl: http://127.0.0.1:3425',
        '    apiKey: ""',
        'sandbox:',
        '  idleTimeoutMs: 900000',
        '  e2b:',
        '    template: base-template',
      ].join('\n'),
    );
    writeFileSync(
      join(dir, 'config/bots.local.yaml'),
      [
        'llm:',
        '  routerModel: claude-haiku-4-5',
        '  anthropic:',
        '    authToken: local-secret-token',
        'orchestrator:',
        '  leaseTtlMs: 120000',
      ].join('\n'),
    );

    const baseEnv = Object.freeze({
      NODE_ENV: 'development',
      PORT: '3100',
    });

    const { env, loadedFiles } = loadServerConfig({
      rootDir: dir,
      baseEnv,
    });

    expect(loadedFiles).toHaveLength(2);
    expect(env.HOST).toBe('127.0.0.1');
    expect(env.PORT).toBe(3100);
    expect(env.SESSION_SECRET).toBe('dev-secret-0123456789');
    expect(env.ENABLE_DEV_LOGIN).toBe(true);
    expect(env.BOTS_LLM_MODEL).toBe('agy-cli/claude-sonnet-5-5');
    expect(env.BOTS_GROUP_ROUTER_MODEL).toBe('claude-haiku-4-5');
    expect(env.ANTHROPIC_BASE_URL).toBe('http://127.0.0.1:3425');
    expect(env.ANTHROPIC_API_KEY).toBeUndefined();
    expect(env.ANTHROPIC_AUTH_TOKEN).toBe('local-secret-token');
    expect(env.E2B_TEMPLATE).toBe('base-template');
    expect(env.BOTS_SANDBOX_IDLE_TIMEOUT_MS).toBe(900000);
    expect(env.BOTS_SESSION_LEASE_TTL_MS).toBe(120000);
  });

  it('supports explicit CONFIG_PATH and fails fast if CONFIG_PATH does not exist', () => {
    const dir = createTempWorkspace();
    const customPath = join(dir, 'custom.yaml');
    writeFileSync(
      customPath,
      [
        'auth:',
        '  sessionSecret: custom-secret-0123456789',
        'llm:',
        '  model: custom-model',
      ].join('\n'),
    );

    const { env, loadedFiles } = loadServerConfig({
      rootDir: dir,
      baseEnv: { CONFIG_PATH: 'custom.yaml' },
    });
    expect(loadedFiles).toEqual([customPath]);
    expect(env.BOTS_LLM_MODEL).toBe('custom-model');

    expect(() =>
      loadServerConfig({
        rootDir: dir,
        baseEnv: { CONFIG_PATH: 'missing.yaml' },
      }),
    ).toThrow(/CONFIG_PATH file does not exist/);
  });

  it('rejects unknown YAML keys strictly instead of silently ignoring typos', () => {
    const dir = createTempWorkspace();
    writeFileSync(
      join(dir, 'config/bots.local.yaml'),
      [
        'auth:',
        '  sessionSecret: strict-secret-0123456789',
        'llm:',
        '  typoField: oops',
      ].join('\n'),
    );

    expect(() =>
      loadServerConfig({
        rootDir: dir,
        baseEnv: { NODE_ENV: 'development' },
      }),
    ).toThrow(/Invalid YAML configuration/);
  });

  it('parses llm.tiers from YAML and lets BOTS_LLM_TIER_* env vars override them', () => {
    const dir = createTempWorkspace();
    writeFileSync(
      join(dir, 'config/bots.local.yaml'),
      [
        'auth:',
        '  sessionSecret: tier-secret-0123456789',
        'llm:',
        '  model: default-model',
        '  tiers:',
        '    fast: yaml-fast',
        '    balanced: yaml-balanced',
        '    deep: yaml-deep',
      ].join('\n'),
    );

    const fromYaml = loadServerConfig({
      rootDir: dir,
      baseEnv: { NODE_ENV: 'development' },
    });
    expect(fromYaml.env.BOTS_LLM_TIER_FAST).toBe('yaml-fast');
    expect(fromYaml.env.BOTS_LLM_TIER_BALANCED).toBe('yaml-balanced');
    expect(fromYaml.env.BOTS_LLM_TIER_DEEP).toBe('yaml-deep');

    const withOverrides = loadServerConfig({
      rootDir: dir,
      baseEnv: {
        NODE_ENV: 'development',
        BOTS_LLM_TIER_FAST: 'env-fast',
        BOTS_LLM_TIER_DEEP: 'env-deep',
      },
    });
    expect(withOverrides.env.BOTS_LLM_TIER_FAST).toBe('env-fast');
    expect(withOverrides.env.BOTS_LLM_TIER_BALANCED).toBe('yaml-balanced');
    expect(withOverrides.env.BOTS_LLM_TIER_DEEP).toBe('env-deep');
  });

  it('rejects empty, blank, null, whitespace, and control-char LLM model IDs in YAML while preserving llm.anthropic.apiKey: "" and proxy-prefixed IDs', () => {
    const validDir = createTempWorkspace();
    writeFileSync(
      join(validDir, 'config/bots.local.yaml'),
      [
        'auth:',
        '  sessionSecret: strict-llm-secret-0123456789',
        'llm:',
        '  model: "  agy-cli/claude-sonnet-5-5  "',
        '  routerModel: "  openrouter/anthropic/claude-haiku-4-5  "',
        '  tiers:',
        '    fast: "  proxy/claude-haiku-4-5  "',
        '  anthropic:',
        '    apiKey: ""',
      ].join('\n'),
    );

    const loaded = loadServerConfig({
      rootDir: validDir,
      baseEnv: { NODE_ENV: 'development' },
    });
    expect(loaded.env.BOTS_LLM_MODEL).toBe('agy-cli/claude-sonnet-5-5');
    expect(loaded.env.BOTS_GROUP_ROUTER_MODEL).toBe(
      'openrouter/anthropic/claude-haiku-4-5',
    );
    expect(loaded.env.BOTS_LLM_TIER_FAST).toBe('proxy/claude-haiku-4-5');
    expect(loaded.env.BOTS_LLM_TIER_BALANCED).toBeUndefined();
    expect(loaded.env.ANTHROPIC_API_KEY).toBeUndefined();

    const invalidYamlValues = [
      '""',
      '"   "',
      'null',
      '"claude sonnet"',
      '"claude\\u0007sonnet"',
      '"claude\\u007fsonnet"',
    ];
    const llmYamlFields: Array<{ name: string; buildBlock: (raw: string) => string }> = [
      { name: 'llm.model', buildBlock: (raw) => `  model: ${raw}` },
      { name: 'llm.routerModel', buildBlock: (raw) => `  routerModel: ${raw}` },
      {
        name: 'llm.tiers.fast',
        buildBlock: (raw) => `  tiers:\n    fast: ${raw}`,
      },
      {
        name: 'llm.tiers.balanced',
        buildBlock: (raw) => `  tiers:\n    balanced: ${raw}`,
      },
      {
        name: 'llm.tiers.deep',
        buildBlock: (raw) => `  tiers:\n    deep: ${raw}`,
      },
    ];

    for (const field of llmYamlFields) {
      for (const badRaw of invalidYamlValues) {
        const dir = createTempWorkspace();
        writeFileSync(
          join(dir, 'config/bots.local.yaml'),
          [
            'auth:',
            '  sessionSecret: strict-llm-secret-0123456789',
            'llm:',
            field.buildBlock(badRaw),
          ].join('\n'),
        );
        expect(
          () =>
            loadServerConfig({
              rootDir: dir,
              baseEnv: { NODE_ENV: 'development' },
            }),
          `expected ${field.name}=${badRaw} to fail`,
        ).toThrow(/Invalid YAML configuration/);
      }
    }
  });

  it('rejects explicitly empty, blank, whitespace, or control-char LLM env vars during baseEnv merge', () => {
    const dir = createTempWorkspace();
    writeFileSync(
      join(dir, 'config/bots.local.yaml'),
      [
        'auth:',
        '  sessionSecret: strict-env-secret-0123456789',
        'llm:',
        '  model: claude-sonnet-4-6',
        '  routerModel: claude-haiku-4-5',
        '  tiers:',
        '    fast: claude-haiku-4-5',
        '    balanced: claude-sonnet-4-6',
        '    deep: claude-opus-4-6',
      ].join('\n'),
    );

    // Unrelated empty env var and undefined LLM env vars remain allowed
    const ok = loadServerConfig({
      rootDir: dir,
      baseEnv: {
        NODE_ENV: 'development',
        ANTHROPIC_API_KEY: '',
        BOTS_LLM_TIER_FAST: undefined,
      },
    });
    expect(ok.env.BOTS_LLM_TIER_FAST).toBe('claude-haiku-4-5');
    expect(ok.env.ANTHROPIC_API_KEY).toBeUndefined();

    const strictEnvKeys = [
      'BOTS_LLM_MODEL',
      'BOTS_GROUP_ROUTER_MODEL',
      'BOTS_LLM_TIER_FAST',
      'BOTS_LLM_TIER_BALANCED',
      'BOTS_LLM_TIER_DEEP',
    ] as const;

    for (const key of strictEnvKeys) {
      for (const badVal of ['', '   ', 'claude sonnet', 'claude\x07sonnet']) {
        expect(
          () =>
            loadServerConfig({
              rootDir: dir,
              baseEnv: {
                NODE_ENV: 'development',
                [key]: badVal,
              },
            }),
          `expected ${key}=${JSON.stringify(badVal)} to fail`,
        ).toThrow(new RegExp(`Invalid server environment configuration:.*${key}`));
      }
    }
  });
});
