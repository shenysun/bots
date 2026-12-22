<script setup lang="ts">
import { computed, ref, watch } from 'vue';
import type { BotDto, SkillDto } from '@bots/protocol';

const props = withDefaults(
  defineProps<{
    skills?: readonly SkillDto[];
    bots?: readonly BotDto[];
    deletingIds?: Readonly<Record<string, boolean>>;
    error?: string | null;
  }>(),
  {
    skills: () => [],
    bots: () => [],
    deletingIds: () => ({}),
    error: null,
  },
);

const emit = defineEmits<{
  previewSkill: [skill: SkillDto];
  deleteSkill: [skillId: string];
}>();

const confirmingDeleteSkillId = ref<string | null>(null);

const botById = computed(() => {
  const map = new Map<string, BotDto>();
  for (const bot of props.bots) {
    map.set(bot.id, bot);
  }
  return map;
});

watch(
  () => props.skills,
  (skills) => {
    if (
      confirmingDeleteSkillId.value &&
      !skills.some((s) => s.id === confirmingDeleteSkillId.value)
    ) {
      confirmingDeleteSkillId.value = null;
    }
  },
);

function resolveMountedBots(skill: SkillDto): BotDto[] {
  const result: BotDto[] = [];
  for (const id of skill.mountedBotIds) {
    const bot = botById.value.get(id);
    if (bot) {
      result.push(bot);
    }
  }
  return result;
}

function handleConfirmDelete(skillId: string): void {
  confirmingDeleteSkillId.value = null;
  emit('deleteSkill', skillId);
}
</script>

<template>
  <section class="space-y-2.5" data-testid="account-skills-section">
    <div class="flex items-center justify-between gap-2">
      <div class="text-[11px] font-medium uppercase tracking-wider text-ink-muted">
        技能（可复用工作流）
      </div>
      <span
        v-if="props.skills.length > 0"
        data-testid="account-skills-count"
        class="rounded-pill bg-ink/[0.05] px-2 py-0.5 text-[10px] font-medium text-ink-secondary tabular-nums"
      >
        {{ props.skills.length }}
      </span>
    </div>

    <div
      v-if="props.error"
      data-testid="account-skills-error"
      role="alert"
      aria-live="assertive"
      class="rounded-item bg-danger-soft px-3 py-2 text-xs text-danger-foreground ring-1 ring-inset ring-danger/25"
    >
      {{ props.error }}
    </div>

    <div
      v-if="props.skills.length === 0"
      data-testid="account-skills-empty"
      class="rounded-item border border-hairline bg-code p-3 text-xs text-ink-muted italic leading-relaxed"
    >
      暂无技能，可在对话中让任意 Bot 创建并沉淀可复用工作流技能。
    </div>

    <ul v-else class="space-y-2" data-testid="account-skills-list">
      <li
        v-for="skill in props.skills"
        :key="skill.id"
        :data-testid="`account-skill-item-${skill.id}`"
        class="rounded-item border border-hairline bg-code p-3 space-y-2 transition-colors duration-150 ease-liquid hover:border-ink/15"
      >
        <div class="flex items-start justify-between gap-2">
          <button
            type="button"
            :data-testid="`account-skill-preview-${skill.id}`"
            class="min-w-0 flex-1 text-left space-y-1 group"
            @click="emit('previewSkill', skill)"
          >
            <div class="flex items-center gap-1.5 flex-wrap">
              <span class="text-xs font-medium text-ink group-hover:text-accent transition-colors truncate">
                {{ skill.name }}
              </span>
              <span class="rounded-pill bg-ink/[0.05] px-1.5 py-0.5 text-[10px] font-mono text-ink-muted shrink-0">
                {{ skill.slug }}
              </span>
            </div>
            <p
              v-if="skill.description"
              class="text-[11px] text-ink-secondary leading-relaxed line-clamp-2"
            >
              {{ skill.description }}
            </p>
            <div class="flex items-center gap-1 flex-wrap pt-0.5">
              <template v-if="resolveMountedBots(skill).length > 0">
                <span
                  v-for="bot in resolveMountedBots(skill)"
                  :key="bot.id"
                  :data-testid="`account-skill-bot-badge-${skill.id}-${bot.id}`"
                  class="rounded-pill bg-accent-soft px-1.5 py-0.5 text-[10px] font-medium text-accent"
                >
                  {{ bot.name }}
                </span>
              </template>
              <span
                v-else
                class="rounded-pill bg-ink/[0.045] px-1.5 py-0.5 text-[10px] text-ink-muted"
              >
                未挂载
              </span>
            </div>
          </button>

          <button
            type="button"
            :disabled="Boolean(props.deletingIds[skill.id])"
            :data-testid="`account-skill-delete-${skill.id}`"
            aria-label="删除技能"
            title="删除技能"
            class="shrink-0 min-h-[32px] md:min-h-0 rounded-pill px-2 py-1 text-[11px] text-ink-secondary hover:bg-danger-soft hover:text-danger-foreground transition-colors disabled:opacity-40 disabled:cursor-not-allowed"
            @click="confirmingDeleteSkillId = skill.id"
          >
            {{ props.deletingIds[skill.id] ? '…' : '删除' }}
          </button>
        </div>

        <div
          v-if="confirmingDeleteSkillId === skill.id"
          :data-testid="`account-skill-delete-confirm-bar-${skill.id}`"
          role="alert"
          class="rounded-item bg-danger-soft/75 px-2.5 py-2 space-y-2 ring-1 ring-inset ring-danger/25"
        >
          <div class="text-[11px] text-danger-foreground leading-relaxed">
            {{
              skill.mountedBotIds.length > 0
                ? `确认删除「${skill.name}」？删除后将自动从 ${skill.mountedBotIds.length} 个已挂载 Bot 卸载。`
                : `确认删除「${skill.name}」？此操作不可撤销。`
            }}
          </div>
          <div class="flex items-center justify-end gap-1.5">
            <button
              type="button"
              :data-testid="`account-skill-delete-cancel-${skill.id}`"
              class="min-h-[32px] md:min-h-0 rounded-pill px-2.5 py-1 text-[11px] text-ink-secondary hover:bg-ink/[0.06] transition-colors"
              @click="confirmingDeleteSkillId = null"
            >
              取消
            </button>
            <button
              type="button"
              :disabled="Boolean(props.deletingIds[skill.id])"
              :data-testid="`account-skill-delete-confirm-${skill.id}`"
              class="min-h-[32px] md:min-h-0 rounded-pill bg-danger px-2.5 py-1 text-[11px] font-medium text-white hover:opacity-90 transition-opacity disabled:opacity-40"
              @click="handleConfirmDelete(skill.id)"
            >
              确认删除
            </button>
          </div>
        </div>
      </li>
    </ul>
  </section>
</template>
