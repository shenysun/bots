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
});
