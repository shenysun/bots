import { flushPromises, mount } from '@vue/test-utils';
import { describe, expect, it } from 'vitest';
import type {
  BotDto,
  GroupDto,
  ModelTier,
  ModelTierStatuses,
} from '@bots/protocol';
import AppShell from '../src/components/AppShell.vue';
import ProfileDrawer from '../src/components/ProfileDrawer.vue';
import {
  formatModelTierWarningSummary,
  resolveModelTierWarnings,
} from '../src/utils/formatModelTier.js';
import { createTestClientState } from './support/test-client-state.js';

function makeBot(modelTier: ModelTier | null | undefined): BotDto {
  const now = new Date().toISOString();
  return {
    id: 'bot-1',
    userId: 'user-1',
    name: 'Prime',
    description: 'Test Bot',
    avatar: 'sparkles',
    systemPrompt: 'You are helpful.',
    memoryNotes: '',
    executionEnabled: true,
    webSearchEnabled: true,
    targetPreference: 'auto',
    modelTier,
    skillIds: [],
    secretIds: [],
    isDefault: true,
    createdAt: now,
    updatedAt: now,
  };
}

describe('ProfileDrawer model tier badge', () => {
  const cases: Array<[ModelTier | null | undefined, string]> = [
    [null, 'Default'],
    [undefined, 'Default'],
    ['fast', 'Fast'],
    ['balanced', 'Balanced'],
    ['deep', 'Deep'],
  ];

  it.each(cases)(
    'renders read-only badge %s -> %s in Bot mode with zero form controls',
    (modelTier, expectedLabel) => {
      const wrapper = mount(ProfileDrawer, {
        props: {
          bot: makeBot(modelTier),
          open: true,
          executionTargetStatus: { kind: 'cloud_sandbox', label: 'Cloud Sandbox', status: 'ready' },
        },
      });

      const caps = wrapper.get('[data-testid="profile-drawer-capabilities"]');
      const badge = caps.get('[data-testid="capability-model-tier"]');
      expect(badge.text()).toContain(expectedLabel);
      expect(wrapper.findAll('input, select, textarea')).toHaveLength(0);
    },
  );

  it('does not render model tier badge in Group mode', () => {
    const now = new Date().toISOString();
    const group: GroupDto = {
      id: 'group-1',
      userId: 'user-1',
      name: 'Design Team',
      description: 'Multi-bot group',
      memberBotIds: ['bot-1'],
      createdAt: now,
      updatedAt: now,
    };
    const wrapper = mount(ProfileDrawer, {
      props: {
        bot: makeBot('deep'),
        group,
        groupMembers: [makeBot('deep')],
        open: true,
        executionTargetStatus: { kind: 'cloud_sandbox', label: 'Cloud Sandbox', status: 'ready' },
      },
    });

    expect(wrapper.find('[data-testid="capability-model-tier"]').exists()).toBe(false);
    expect(wrapper.find('[data-testid="profile-drawer-capabilities"]').exists()).toBe(false);
  });

  it('stays neutral without warning note when modelTierStatuses is omitted, null, or healthy', () => {
    const healthyStatuses: ModelTierStatuses = {
      default: { configured: true, warnings: [] },
      fast: { configured: true, warnings: [] },
      balanced: { configured: true, warnings: [] },
      deep: { configured: true, warnings: [] },
    };

    for (const modelTierStatuses of [undefined, null, healthyStatuses] as const) {
      const wrapper = mount(ProfileDrawer, {
        props: {
          bot: makeBot('fast'),
          open: true,
          executionTargetStatus: { kind: 'cloud_sandbox', label: 'Cloud Sandbox', status: 'ready' },
          ...(modelTierStatuses !== undefined ? { modelTierStatuses } : {}),
        },
      });

      const badge = wrapper.get('[data-testid="capability-model-tier"]');
      expect(badge.classes()).toContain('border-hairline');
      expect(badge.classes()).toContain('text-ink-secondary');
      expect(badge.classes()).not.toContain('bg-warn-soft');
      expect(badge.classes()).not.toContain('text-warn-foreground');
      expect(wrapper.find('[data-testid="capability-model-tier-warning"]').exists()).toBe(false);
      expect(wrapper.findAll('input, select, textarea')).toHaveLength(0);
    }
  });

  it.each<
    [string, ModelTier | null, ModelTierStatuses, string[]]
  >([
    [
      'unmapped_tier',
      'deep',
      {
        default: { configured: true, warnings: [] },
        fast: { configured: true, warnings: [] },
        balanced: { configured: true, warnings: [] },
        deep: { configured: false, warnings: ['unmapped_tier'] },
      },
      ['默认模型'],
    ],
    [
      'missing_vision',
      'fast',
      {
        default: { configured: true, warnings: [] },
        fast: { configured: true, warnings: ['missing_vision'] },
        balanced: { configured: true, warnings: [] },
        deep: { configured: true, warnings: [] },
      },
      ['图片'],
    ],
    [
      'missing_tool_use',
      'balanced',
      {
        default: { configured: true, warnings: [] },
        fast: { configured: true, warnings: [] },
        balanced: { configured: true, warnings: ['missing_tool_use'] },
        deep: { configured: true, warnings: [] },
      },
      ['工具'],
    ],
    [
      'non_chat_model',
      null,
      {
        default: { configured: true, warnings: ['non_chat_model'] },
        fast: { configured: true, warnings: [] },
        balanced: { configured: true, warnings: [] },
        deep: { configured: true, warnings: [] },
      },
      ['对话'],
    ],
    [
      'unmapped_tier + default warning composition',
      'deep',
      {
        default: { configured: true, warnings: ['missing_vision'] },
        fast: { configured: true, warnings: [] },
        balanced: { configured: true, warnings: [] },
        deep: { configured: false, warnings: ['unmapped_tier'] },
      },
      ['默认模型', '图片'],
    ],
  ])(
    'swaps badge classes and renders read-only warning note for %s with zero form controls',
    (_name, modelTier, modelTierStatuses, expectedSubstrings) => {
      const wrapper = mount(ProfileDrawer, {
        props: {
          bot: makeBot(modelTier),
          open: true,
          executionTargetStatus: { kind: 'cloud_sandbox', label: 'Cloud Sandbox', status: 'ready' },
          modelTierStatuses,
        },
      });

      const badge = wrapper.get('[data-testid="capability-model-tier"]');
      expect(badge.classes()).toContain('border-warn/30');
      expect(badge.classes()).toContain('bg-warn-soft');
      expect(badge.classes()).toContain('text-warn-foreground');
      expect(badge.classes()).not.toContain('border-hairline');
      expect(badge.classes()).not.toContain('bg-ink/[0.03]');
      expect(badge.classes()).not.toContain('text-ink-secondary');

      const note = wrapper.get('[data-testid="capability-model-tier-warning"]');
      for (const substr of expectedSubstrings) {
        expect(note.text()).toContain(substr);
      }
      expect(wrapper.findAll('input, select, textarea')).toHaveLength(0);
    },
  );

  it('threads ClientState.modelTierStatuses through AppShell into ProfileDrawer', async () => {
    const bot = makeBot('deep');
    const state = createTestClientState({
      bots: [bot],
      selectedSessionId: bot.id,
      modelTierStatuses: {
        default: { configured: true, warnings: [] },
        fast: { configured: true, warnings: [] },
        balanced: { configured: true, warnings: [] },
        deep: { configured: false, warnings: ['unmapped_tier'] },
      },
    });
    const wrapper = mount(AppShell, { props: { state } });

    await wrapper.get('[data-testid="open-profile-drawer-btn"]').trigger('click');
    await flushPromises();

    const badge = wrapper.get('[data-testid="capability-model-tier"]');
    expect(badge.classes()).toContain('bg-warn-soft');
    expect(
      wrapper.get('[data-testid="capability-model-tier-warning"]').text(),
    ).toContain('默认模型');
    wrapper.unmount();
  });
});

describe('resolveModelTierWarnings and formatModelTierWarningSummary', () => {
  const statuses: ModelTierStatuses = {
    default: { configured: true, warnings: ['missing_vision'] },
    fast: { configured: true, warnings: [] },
    balanced: { configured: false, warnings: ['unmapped_tier'] },
    deep: { configured: true, warnings: ['non_chat_model', 'missing_tool_use'] },
  };

  it('returns empty array when statuses are null or undefined', () => {
    expect(resolveModelTierWarnings('fast', null)).toEqual([]);
    expect(resolveModelTierWarnings(null, undefined)).toEqual([]);
  });

  it('returns default warnings when tier is null or undefined', () => {
    expect(resolveModelTierWarnings(null, statuses)).toEqual(['missing_vision']);
    expect(resolveModelTierWarnings(undefined, statuses)).toEqual(['missing_vision']);
  });

  it('returns configured tier warnings directly', () => {
    expect(resolveModelTierWarnings('fast', statuses)).toEqual([]);
    expect(resolveModelTierWarnings('deep', statuses)).toEqual([
      'non_chat_model',
      'missing_tool_use',
    ]);
  });

  it('composes unmapped_tier with default warnings without duplicates', () => {
    expect(resolveModelTierWarnings('balanced', statuses)).toEqual([
      'unmapped_tier',
      'missing_vision',
    ]);

    const duplicateStatuses: ModelTierStatuses = {
      default: { configured: true, warnings: ['unmapped_tier', 'missing_vision'] },
      fast: { configured: false, warnings: ['unmapped_tier'] },
      balanced: { configured: true, warnings: [] },
      deep: { configured: true, warnings: [] },
    };
    expect(resolveModelTierWarnings('fast', duplicateStatuses)).toEqual([
      'unmapped_tier',
      'missing_vision',
    ]);
  });

  it('formats concise localized summaries for all warning codes and empty lists', () => {
    expect(formatModelTierWarningSummary([])).toBe('');
    expect(formatModelTierWarningSummary(['unmapped_tier'])).toContain('默认模型');
    expect(formatModelTierWarningSummary(['missing_vision'])).toContain('图片');
    expect(formatModelTierWarningSummary(['missing_tool_use'])).toContain('工具');
    expect(formatModelTierWarningSummary(['non_chat_model'])).toContain('对话');
    const combined = formatModelTierWarningSummary([
      'unmapped_tier',
      'missing_vision',
      'unmapped_tier',
    ]);
    expect(combined).toContain('默认模型');
    expect(combined).toContain('图片');
    expect(combined.split('默认模型')).toHaveLength(2);
  });
});
