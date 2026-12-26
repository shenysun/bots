import { ref } from 'vue';
import type { BotsClient } from '@bots/client-core';

export function useWorkspaceSkills(getClient: () => BotsClient) {
  const skillError = ref<string | null>(null);
  const deletingSkillIds = ref<Readonly<Record<string, boolean>>>({});

  async function handleRefreshSkills(): Promise<void> {
    skillError.value = null;
    try {
      await getClient().refreshSkills();
    } catch (err) {
      skillError.value =
        err instanceof Error ? err.message : '加载技能失败，请稍后重试';
    }
  }

  async function handleDeleteSkill(skillId: string): Promise<void> {
    skillError.value = null;
    deletingSkillIds.value = {
      ...deletingSkillIds.value,
      [skillId]: true,
    };
    try {
      await getClient().deleteSkill(skillId);
    } catch (err) {
      skillError.value =
        err instanceof Error ? err.message : '删除技能失败，请重试';
    } finally {
      const { [skillId]: _removed, ...rest } = deletingSkillIds.value;
      deletingSkillIds.value = rest;
    }
  }

  return {
    skillError,
    deletingSkillIds,
    handleRefreshSkills,
    handleDeleteSkill,
  };
}
