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

  it('loads orchestrator.budgets from YAML, supports interactiveMaxSpendUsd: null layer override, applies env overrides, and rejects invalid/unknown keys', () => {
    const dir = createTempWorkspace();
    writeFileSync(
      join(dir, 'config/bots.development.yaml'),
      [
        'auth:',
        '  sessionSecret: budget-secret-0123456789',
        'orchestrator:',
        '  budgets:',
        '    interactiveMaxSteps: 75',
        '    interactiveMaxSpendUsd: 5.50',
        '    routineMaxSteps: 30',
        '    routineMaxSpendUsd: 2.25',
      ].join('\n'),
    );

    const fromDev = loadServerConfig({
      rootDir: dir,
      baseEnv: { NODE_ENV: 'development' },
    });
    expect(fromDev.env.BOTS_RUN_INTERACTIVE_MAX_STEPS).toBe(75);
    expect(fromDev.env.BOTS_RUN_INTERACTIVE_MAX_SPEND_USD).toBe(5.5);
    expect(fromDev.env.BOTS_RUN_ROUTINE_MAX_STEPS).toBe(30);
    expect(fromDev.env.BOTS_RUN_ROUTINE_MAX_SPEND_USD).toBe(2.25);

    // Local layer clearing interactiveMaxSpendUsd to null resets it to unset/undefined
    writeFileSync(
      join(dir, 'config/bots.local.yaml'),
      [
        'orchestrator:',
        '  budgets:',
        '    interactiveMaxSpendUsd: null',
      ].join('\n'),
    );
    const withNullOverride = loadServerConfig({
      rootDir: dir,
      baseEnv: { NODE_ENV: 'development' },
    });
    expect(withNullOverride.env.BOTS_RUN_INTERACTIVE_MAX_SPEND_USD).toBeUndefined();
    expect(withNullOverride.env.BOTS_RUN_INTERACTIVE_MAX_STEPS).toBe(75);

    // Env overrides take precedence over YAML
    const withEnvOverrides = loadServerConfig({
      rootDir: dir,
      baseEnv: {
        NODE_ENV: 'development',
        BOTS_RUN_INTERACTIVE_MAX_STEPS: '40',
        BOTS_RUN_INTERACTIVE_MAX_SPEND_USD: '3.75',
        BOTS_RUN_ROUTINE_MAX_STEPS: '15',
        BOTS_RUN_ROUTINE_MAX_SPEND_USD: '0.50',
      },
    });
    expect(withEnvOverrides.env.BOTS_RUN_INTERACTIVE_MAX_STEPS).toBe(40);
    expect(withEnvOverrides.env.BOTS_RUN_INTERACTIVE_MAX_SPEND_USD).toBe(3.75);
    expect(withEnvOverrides.env.BOTS_RUN_ROUTINE_MAX_STEPS).toBe(15);
    expect(withEnvOverrides.env.BOTS_RUN_ROUTINE_MAX_SPEND_USD).toBe(0.5);

    // Explicit empty budget env vars fail fast instead of falling back silently
    for (const key of [
      'BOTS_RUN_INTERACTIVE_MAX_STEPS',
      'BOTS_RUN_INTERACTIVE_MAX_SPEND_USD',
      'BOTS_RUN_ROUTINE_MAX_STEPS',
      'BOTS_RUN_ROUTINE_MAX_SPEND_USD',
    ] as const) {
      expect(() =>
        loadServerConfig({
          rootDir: dir,
          baseEnv: { NODE_ENV: 'development', [key]: '' },
        }),
      ).toThrow(new RegExp(`Invalid server environment configuration:.*${key}`));
    }

    // Strict YAML rejects unknown keys and out-of-range / disallowed null values
    const invalidYamlBlocks = [
      '    typoCap: 10',
      '    interactiveMaxSteps: 0',
      '    interactiveMaxSteps: 201',
      '    interactiveMaxSteps: null',
      '    interactiveMaxSpendUsd: 0.005',
      '    interactiveMaxSpendUsd: 1000.01',
      '    routineMaxSteps: 0',
      '    routineMaxSpendUsd: null',
      '    routineMaxSpendUsd: 0',
    ];
    for (const badLine of invalidYamlBlocks) {
      const badDir = createTempWorkspace();
      writeFileSync(
        join(badDir, 'config/bots.local.yaml'),
        [
          'auth:',
          '  sessionSecret: budget-secret-0123456789',
          'orchestrator:',
          '  budgets:',
          badLine,
        ].join('\n'),
      );
      expect(
        () =>
          loadServerConfig({
            rootDir: badDir,
            baseEnv: { NODE_ENV: 'development' },
          }),
        `expected YAML line "${badLine.trim()}" to fail`,
      ).toThrow(/Invalid YAML configuration/);
    }
  });

  it('loads connectors.googleWorkspace OAuth credentials from YAML and env overrides, rejecting partial config', () => {
    const dir = createTempWorkspace();
    writeFileSync(
      join(dir, 'config/bots.local.yaml'),
      [
        'auth:',
        '  sessionSecret: google-secret-0123456789',
        'connectors:',
        '  googleWorkspace:',
        '    clientId: yaml-google-client-id.apps.googleusercontent.com',
        '    clientSecret: yaml-google-client-secret',
      ].join('\n'),
    );

    const fromYaml = loadServerConfig({
      rootDir: dir,
      baseEnv: { NODE_ENV: 'development' },
    });
    expect(fromYaml.env.GOOGLE_WORKSPACE_OAUTH_CLIENT_ID).toBe(
      'yaml-google-client-id.apps.googleusercontent.com',
    );
    expect(fromYaml.env.GOOGLE_WORKSPACE_OAUTH_CLIENT_SECRET).toBe(
      'yaml-google-client-secret',
    );

    const fromEnvOverride = loadServerConfig({
      rootDir: dir,
      baseEnv: {
        NODE_ENV: 'development',
        GOOGLE_WORKSPACE_OAUTH_CLIENT_ID: 'env-client-id',
        GOOGLE_WORKSPACE_OAUTH_CLIENT_SECRET: 'env-client-secret',
      },
    });
    expect(fromEnvOverride.env.GOOGLE_WORKSPACE_OAUTH_CLIENT_ID).toBe(
      'env-client-id',
    );
    expect(fromEnvOverride.env.GOOGLE_WORKSPACE_OAUTH_CLIENT_SECRET).toBe(
      'env-client-secret',
    );

    // Both blank in YAML is treated as omitted (unconfigured)
    const blankDir = createTempWorkspace();
    writeFileSync(
      join(blankDir, 'config/bots.local.yaml'),
      [
        'auth:',
        '  sessionSecret: google-secret-0123456789',
        'connectors:',
        '  googleWorkspace:',
        '    clientId: ""',
        '    clientSecret: ""',
      ].join('\n'),
    );
    const fromBlank = loadServerConfig({
      rootDir: blankDir,
      baseEnv: { NODE_ENV: 'development' },
    });
    expect(fromBlank.env.GOOGLE_WORKSPACE_OAUTH_CLIENT_ID).toBeUndefined();
    expect(fromBlank.env.GOOGLE_WORKSPACE_OAUTH_CLIENT_SECRET).toBeUndefined();

    // Partial YAML config fails fast
    const partialYamlIdDir = createTempWorkspace();
    writeFileSync(
      join(partialYamlIdDir, 'config/bots.local.yaml'),
      [
        'auth:',
        '  sessionSecret: google-secret-0123456789',
        'connectors:',
        '  googleWorkspace:',
        '    clientId: only-id',
      ].join('\n'),
    );
    expect(() =>
      loadServerConfig({
        rootDir: partialYamlIdDir,
        baseEnv: { NODE_ENV: 'development' },
      }),
    ).toThrow(/Invalid server environment configuration.*GOOGLE_WORKSPACE_OAUTH_CLIENT_SECRET/);

    // Partial env config fails fast
    const emptyDir = createTempWorkspace();
    expect(() =>
      loadServerConfig({
        rootDir: emptyDir,
        baseEnv: {
          NODE_ENV: 'development',
          SESSION_SECRET: 'google-secret-0123456789',
          GOOGLE_WORKSPACE_OAUTH_CLIENT_ID: 'only-env-id',
        },
      }),
    ).toThrow(/Invalid server environment configuration.*GOOGLE_WORKSPACE_OAUTH_CLIENT_SECRET/);

    expect(() =>
      loadServerConfig({
        rootDir: emptyDir,
        baseEnv: {
          NODE_ENV: 'development',
          SESSION_SECRET: 'google-secret-0123456789',
          GOOGLE_WORKSPACE_OAUTH_CLIENT_SECRET: 'only-env-secret',
        },
      }),
    ).toThrow(/Invalid server environment configuration.*GOOGLE_WORKSPACE_OAUTH_CLIENT_ID/);

    // Strict YAML rejects unknown keys under connectors
    const typoDir = createTempWorkspace();
    writeFileSync(
      join(typoDir, 'config/bots.local.yaml'),
      [
        'auth:',
        '  sessionSecret: google-secret-0123456789',
        'connectors:',
        '  googleWorkspace:',
        '    unknownField: nope',
      ].join('\n'),
    );
    expect(() =>
      loadServerConfig({
        rootDir: typoDir,
        baseEnv: { NODE_ENV: 'development' },
      }),
    ).toThrow(/Invalid YAML configuration/);
  });
});
