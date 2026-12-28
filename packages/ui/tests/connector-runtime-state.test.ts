import { describe, expect, it } from 'vitest';
import type { BotDto, McpConnectorDto } from '@bots/protocol';
import {
  formatApprovalMode,
  resolveBotsMountingConnector,
  resolveConnectorRuntimeState,
} from '../src/utils/connectorRuntimeState.js';

const NOW = '2026-12-26T00:00:00.000Z';

function makeConnector(overrides: Partial<McpConnectorDto> = {}): McpConnectorDto {
  return {
    id: 'conn-1',
    userId: 'u1',
    name: 'GitHub',
    slug: 'github',
    transport: 'http',
    url: 'https://api.githubcopilot.com/mcp/',
    authType: 'headers',
    oauthStatus: 'none',
    headerKeys: ['Authorization'],
    approvalMode: 'write_only',
    enabled: true,
    createdAt: NOW,
    updatedAt: NOW,
    ...overrides,
  };
}

function makeBot(id: string, name: string, connectorIds?: string[]): BotDto {
  return {
    id,
    userId: 'u1',
    name,
    description: '',
    avatar: 'sparkles',
    systemPrompt: 'System',
    memoryNotes: '',
    executionEnabled: true,
    webSearchEnabled: true,
    targetPreference: 'auto',
    connectorIds,
    skillIds: [],
    secretIds: [],
    isDefault: id === 'bot-1',
    createdAt: NOW,
    updatedAt: NOW,
  };
}

describe('resolveConnectorRuntimeState', () => {
  it('classifies all 7 runtime states with unified Chinese labels and truthful tones', () => {
    // 1. Reserved slug collision (takes precedence even if disabled or oauth2)
    for (const reservedSlug of ['self_config', 'computer', 'artifacts']) {
      const conflict = resolveConnectorRuntimeState(
        makeConnector({ slug: reservedSlug, enabled: false, authType: 'oauth2', oauthStatus: 'expired' }),
      );
      expect(conflict).toMatchObject({
        kind: 'conflict',
        tone: 'danger',
        label: '名称冲突',
        dotClass: 'bg-danger',
      });
      expect(conflict.detail).toBeTruthy();
      expect(conflict.detail).toContain('内置');
      expect(conflict.detail).toContain('删除');
    }

    // 2. Disabled (takes precedence over oauth2 non-connected statuses)
    expect(
      resolveConnectorRuntimeState(
        makeConnector({ enabled: false, authType: 'oauth2', oauthStatus: 'expired' }),
      ),
    ).toMatchObject({
      kind: 'disabled',
      tone: 'muted',
      label: '已停用',
      dotClass: 'bg-ink-muted',
    });

    // 3. OAuth2 pending
    expect(
      resolveConnectorRuntimeState(
        makeConnector({ enabled: true, authType: 'oauth2', oauthStatus: 'pending' }),
      ),
    ).toMatchObject({
      kind: 'pending_auth',
      tone: 'accent',
      label: '等待授权',
      dotClass: 'bg-accent',
    });

    // 4. OAuth2 none (unauthenticated) vs headers none (active)
    expect(
      resolveConnectorRuntimeState(
        makeConnector({ enabled: true, authType: 'oauth2', oauthStatus: 'none' }),
      ),
    ).toMatchObject({
      kind: 'unauthenticated',
      tone: 'danger',
      label: '未授权',
      dotClass: 'bg-danger',
    });

    expect(
      resolveConnectorRuntimeState(
        makeConnector({ enabled: true, authType: 'headers', oauthStatus: 'none' }),
      ),
    ).toMatchObject({
      kind: 'active',
      tone: 'ok',
      label: '已生效',
      dotClass: 'bg-ok',
    });

    // 5. OAuth2 expired
    expect(
      resolveConnectorRuntimeState(
        makeConnector({ enabled: true, authType: 'oauth2', oauthStatus: 'expired' }),
      ),
    ).toMatchObject({
      kind: 'expired',
      tone: 'danger',
      label: 'OAuth 已过期',
      dotClass: 'bg-danger',
    });

    // 6. OAuth2 error
    expect(
      resolveConnectorRuntimeState(
        makeConnector({ enabled: true, authType: 'oauth2', oauthStatus: 'error' }),
      ),
    ).toMatchObject({
      kind: 'auth_error',
      tone: 'danger',
      label: '授权失败',
      dotClass: 'bg-danger',
    });

    // 7. OAuth2 connected + enabled -> active
    expect(
      resolveConnectorRuntimeState(
        makeConnector({ enabled: true, authType: 'oauth2', oauthStatus: 'connected' }),
      ),
    ).toMatchObject({
      kind: 'active',
      tone: 'ok',
      label: '已生效',
      dotClass: 'bg-ok',
    });
  });

  it('normalizes uppercase reserved slugs when checking conflicts', () => {
    const state = resolveConnectorRuntimeState(makeConnector({ slug: 'ARTIFACTS' }));
    expect(state.kind).toBe('conflict');
    expect(state.label).toBe('名称冲突');
  });
});

describe('formatApprovalMode', () => {
  it('formats all three approval modes concisely', () => {
    expect(formatApprovalMode('always_ask')).toBe('每次审批');
    expect(formatApprovalMode('write_only')).toBe('写入审批');
    expect(formatApprovalMode('auto_allow')).toBe('自动放行');
  });
});

describe('resolveBotsMountingConnector', () => {
  it('returns only Bots mounting the given connector in deterministic bots order', () => {
    const bots = [
      makeBot('bot-1', 'Prime', ['conn-1', 'conn-2']),
      makeBot('bot-2', 'Ops', []),
      makeBot('bot-3', 'Coder', undefined),
      makeBot('bot-4', 'Research', ['conn-1']),
    ];

    expect(resolveBotsMountingConnector('conn-1', bots).map((b) => b.id)).toEqual([
      'bot-1',
      'bot-4',
    ]);
    expect(resolveBotsMountingConnector('conn-2', bots).map((b) => b.id)).toEqual([
      'bot-1',
    ]);
    expect(resolveBotsMountingConnector('conn-missing', bots)).toEqual([]);
  });
});
