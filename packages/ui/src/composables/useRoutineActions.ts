import { computed, onBeforeUnmount, ref } from 'vue';
import type { BotsClient } from '@bots/client-core';
import type { RoutineUiFeedback } from '../components/RoutinesDrawer.vue';

export function useRoutineActions(getClient: () => BotsClient) {
  const routineError = ref<string | null>(null);
  const writeGuardBusy = ref(false);
  const writeGuardError = ref<string | null>(null);
  const busyRoutineIds = ref<Readonly<Record<string, boolean>>>({});
  const routineRunFeedbackById = ref<
    Readonly<Record<string, string | undefined>>
  >({});
  const routineFeedbackTimers = new Map<
    string,
    ReturnType<typeof setTimeout>
  >();

  const routineUi = computed<RoutineUiFeedback>(() => ({
    error: routineError.value,
    busyIds: busyRoutineIds.value,
    runFeedbackById: routineRunFeedbackById.value,
    writeGuardBusy: writeGuardBusy.value,
    writeGuardError: writeGuardError.value,
  }));

  async function runRoutineAction(
    routineId: string,
    fallbackError: string,
    action: () => Promise<void>,
  ): Promise<void> {
    if (busyRoutineIds.value[routineId]) return;
    routineError.value = null;
    busyRoutineIds.value = { ...busyRoutineIds.value, [routineId]: true };
    try {
      await action();
    } catch (err) {
      routineError.value = err instanceof Error ? err.message : fallbackError;
    } finally {
      const { [routineId]: _removed, ...rest } = busyRoutineIds.value;
      busyRoutineIds.value = rest;
    }
  }

  async function handleRefreshRoutines(): Promise<void> {
    routineError.value = null;
    try {
      await getClient().refreshRoutines();
    } catch (err) {
      routineError.value =
        err instanceof Error ? err.message : '加载例程失败，请稍后重试';
    }
  }

  function handleToggleRoutine(
    routineId: string,
    enabled: boolean,
  ): Promise<void> {
    return runRoutineAction(routineId, '更新例程状态失败，请重试', async () => {
      await getClient().toggleRoutine(routineId, enabled);
    });
  }

  function handleRunRoutineNow(routineId: string): Promise<void> {
    return runRoutineAction(routineId, '触发例程失败，请重试', async () => {
      await getClient().runRoutineNow(routineId);
      routineRunFeedbackById.value = {
        ...routineRunFeedbackById.value,
        [routineId]: '已触发',
      };
      const prevTimer = routineFeedbackTimers.get(routineId);
      if (prevTimer) clearTimeout(prevTimer);
      routineFeedbackTimers.set(
        routineId,
        setTimeout(() => {
          routineFeedbackTimers.delete(routineId);
          const { [routineId]: _removed, ...rest } =
            routineRunFeedbackById.value;
          routineRunFeedbackById.value = rest;
        }, 2500),
      );
    });
  }

  function handleRotateRoutineWebhook(routineId: string): Promise<void> {
    return runRoutineAction(
      routineId,
      '轮换 Webhook 密钥失败，请重试',
      async () => {
        await getClient().rotateRoutineWebhookToken(routineId);
      },
    );
  }

  async function handleToggleRoutineWriteGuard(
    enabled: boolean,
  ): Promise<void> {
    if (writeGuardBusy.value) return;
    writeGuardError.value = null;
    writeGuardBusy.value = true;
    try {
      await getClient().setRoutineWriteGuard(enabled);
    } catch (err) {
      writeGuardError.value =
        err instanceof Error && err.message
          ? err.message
          : '更新后台例程写入保护失败，请重试';
    } finally {
      writeGuardBusy.value = false;
    }
  }

  function handleDeleteRoutine(routineId: string): Promise<void> {
    return runRoutineAction(routineId, '删除例程失败，请重试', async () => {
      await getClient().deleteRoutine(routineId);
    });
  }

  onBeforeUnmount(() => {
    for (const timer of routineFeedbackTimers.values()) {
      clearTimeout(timer);
    }
    routineFeedbackTimers.clear();
  });

  return {
    routineUi,
    handleRefreshRoutines,
    handleToggleRoutineWriteGuard,
    handleToggleRoutine,
    handleRunRoutineNow,
    handleRotateRoutineWebhook,
    handleDeleteRoutine,
  };
}
