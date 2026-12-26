import { flushPromises, mount } from '@vue/test-utils';
import { describe, expect, it } from 'vitest';
import type { ModelTier, ModelTierStatuses, RoutineDto } from '@bots/protocol';
import AppShell from '../src/components/AppShell.vue';
import RoutinesDrawer from '../src/components/RoutinesDrawer.vue';
import { createTestClientState } from './support/test-client-state.js';

function makeRoutine(
  id: string,
  modelTier: ModelTier | null | undefined,
): RoutineDto {
  const now = '2026-12-23T00:00:00.000Z';
  return {
    id,
    userId: 'user-1',
    name: `Routine ${id}`,
    prompt: 'Check status',
    target: { type: 'bot', id: 'bot-1' },
    modelTier,
    trigger: {
      kind: 'schedule',
      scheduleKind: 'cron',
      cron: '0 9 * * *',
      timezone: 'UTC',
    },
    enabled: true,
    nextRunAt: now,
    lastRunAt: null,
    lastRunStatus: null,
    lastError: null,
    consecutiveFailures: 0,
    createdAt: now,
    updatedAt: now,
  };
}

describe('RoutinesDrawer model tier override badge', () => {
  it.each<[ModelTier, string]>([
    ['fast', 'Fast'],
    ['balanced', 'Balanced'],
    ['deep', 'Deep'],
  ])(
    'renders read-only %s override badge when routine.modelTier is set',
    (modelTier, expectedLabel) => {
      const routine = makeRoutine(`rt-${modelTier}`, modelTier);
      const wrapper = mount(RoutinesDrawer, {
        props: {
          open: true,
          routines: [routine],
        },
      });

      const badge = wrapper.get(`[data-testid="routine-model-tier-${routine.id}"]`);
      expect(badge.text()).toContain(expectedLabel);
      expect(wrapper.findAll('input, select, textarea')).toHaveLength(0);
    },
  );

  it.each<[ModelTier | null | undefined]>([[null], [undefined]])(
    'omits model tier badge when routine.modelTier is %s',
    (modelTier) => {
      const routine = makeRoutine('rt-inherit', modelTier);
      const wrapper = mount(RoutinesDrawer, {
        props: {
          open: true,
          routines: [routine],
        },
      });

      expect(
        wrapper.find(`[data-testid="routine-model-tier-${routine.id}"]`).exists(),
      ).toBe(false);
    },
  );

  it('omits badge and warning when routine.modelTier is null even if default has warnings', () => {
    const routine = makeRoutine('rt-inherit-warn', null);
    const modelTierStatuses: ModelTierStatuses = {
      default: { configured: true, warnings: ['missing_vision', 'missing_tool_use'] },
      fast: { configured: false, warnings: ['unmapped_tier'] },
      balanced: { configured: false, warnings: ['unmapped_tier'] },
      deep: { configured: false, warnings: ['unmapped_tier'] },
    };
    const wrapper = mount(RoutinesDrawer, {
      props: {
        open: true,
        routines: [routine],
        modelTierStatuses,
      },
    });

    expect(wrapper.find(`[data-testid="routine-model-tier-${routine.id}"]`).exists()).toBe(false);
    expect(wrapper.find(`[data-testid="routine-model-tier-warning-${routine.id}"]`).exists()).toBe(false);
    expect(wrapper.findAll('input, select, textarea')).toHaveLength(0);
  });

  it('stays neutral without warning note when modelTierStatuses is omitted, null, or healthy', () => {
    const routine = makeRoutine('rt-healthy', 'fast');
    const healthyStatuses: ModelTierStatuses = {
      default: { configured: true, warnings: [] },
      fast: { configured: true, warnings: [] },
      balanced: { configured: true, warnings: [] },
      deep: { configured: true, warnings: [] },
    };

    for (const modelTierStatuses of [undefined, null, healthyStatuses] as const) {
      const wrapper = mount(RoutinesDrawer, {
        props: {
          open: true,
          routines: [routine],
          ...(modelTierStatuses !== undefined ? { modelTierStatuses } : {}),
        },
      });

      const badge = wrapper.get(`[data-testid="routine-model-tier-${routine.id}"]`);
      expect(badge.classes()).toContain('border-hairline');
      expect(badge.classes()).toContain('text-ink-secondary');
      expect(badge.classes()).not.toContain('bg-warn-soft');
      expect(badge.classes()).not.toContain('text-warn-foreground');
      expect(badge.attributes('title')).toBeUndefined();
      expect(
        wrapper.find(`[data-testid="routine-model-tier-warning-${routine.id}"]`).exists(),
      ).toBe(false);
      expect(wrapper.findAll('input, select, textarea')).toHaveLength(0);
    }
  });

  it.each<
    [string, ModelTier, ModelTierStatuses, string[]]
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
      'deep',
      {
        default: { configured: true, warnings: [] },
        fast: { configured: true, warnings: [] },
        balanced: { configured: true, warnings: [] },
        deep: { configured: true, warnings: ['non_chat_model'] },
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
    'swaps badge classes, sets title, and renders read-only warning note for %s with zero form controls',
    (_name, modelTier, modelTierStatuses, expectedSubstrings) => {
      const routine = makeRoutine(`rt-${modelTier}`, modelTier);
      const wrapper = mount(RoutinesDrawer, {
        props: {
          open: true,
          routines: [routine],
          modelTierStatuses,
        },
      });

      const badge = wrapper.get(`[data-testid="routine-model-tier-${routine.id}"]`);
      expect(badge.classes()).toContain('border-warn/30');
      expect(badge.classes()).toContain('bg-warn-soft');
      expect(badge.classes()).toContain('text-warn-foreground');
      expect(badge.classes()).not.toContain('border-hairline');
      expect(badge.classes()).not.toContain('bg-ink/[0.03]');
      expect(badge.classes()).not.toContain('text-ink-secondary');

      const title = badge.attributes('title') ?? '';
      const note = wrapper.get(`[data-testid="routine-model-tier-warning-${routine.id}"]`);
      for (const substr of expectedSubstrings) {
        expect(title).toContain(substr);
        expect(note.text()).toContain(substr);
      }
      expect(wrapper.findAll('input, select, textarea')).toHaveLength(0);
    },
  );

  it('threads ClientState.modelTierStatuses through AppShell into RoutinesDrawer', async () => {
    const routine = makeRoutine('rt-shell', 'fast');
    const state = createTestClientState({
      user: {
        id: 'user-1',
        email: 'dev@bots.local',
        displayName: 'Dev User',
        createdAt: '2026-12-23T00:00:00.000Z',
      },
      routines: [routine],
      modelTierStatuses: {
        default: { configured: true, warnings: [] },
        fast: { configured: true, warnings: ['missing_vision'] },
        balanced: { configured: true, warnings: [] },
        deep: { configured: true, warnings: [] },
      },
    });
    const wrapper = mount(AppShell, { props: { state } });

    await wrapper.get('[data-testid="open-routines-drawer-btn"]').trigger('click');
    await flushPromises();

    const badge = wrapper.get(`[data-testid="routine-model-tier-${routine.id}"]`);
    expect(badge.classes()).toContain('bg-warn-soft');
    expect(
      wrapper.get(`[data-testid="routine-model-tier-warning-${routine.id}"]`).text(),
    ).toContain('图片');
    wrapper.unmount();
  });
});
