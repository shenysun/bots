import { mount } from '@vue/test-utils';
import { describe, expect, it } from 'vitest';
import type { ModelTier, RoutineDto } from '@bots/protocol';
import RoutinesDrawer from '../src/components/RoutinesDrawer.vue';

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
});
