<script setup lang="ts">
import type { SkillDto } from '@bots/protocol';

const props = defineProps<{
  skills: readonly SkillDto[];
  canSaveAsSkill?: boolean;
}>();

const emit = defineEmits<{
  previewSkill: [skillId: string];
  openSkillWorkshop: [];
}>();
</script>

<template>
  <section class="space-y-2" data-testid="profile-drawer-skills">
    <div class="flex items-center justify-between gap-2">
      <div class="text-[11px] font-medium uppercase tracking-wider text-ink-muted">
        已挂载技能
      </div>
      <div class="flex items-center gap-2">
        <span
          v-if="props.skills.length > 0"
          data-testid="profile-drawer-skills-count"
          class="rounded-pill bg-ink/[0.05] px-2 py-0.5 text-[10px] font-medium text-ink-secondary tabular-nums"
        >
          {{ props.skills.length }}
        </span>
        <button
          type="button"
          data-testid="profile-save-skill-btn"
          :disabled="!props.canSaveAsSkill"
          :title="props.canSaveAsSkill ? '从当前对话提取可复用技能' : '完成至少一轮对话后即可提取技能'"
          class="text-[11px] font-medium text-accent hover:underline disabled:opacity-45 disabled:no-underline disabled:cursor-not-allowed"
          @click="emit('openSkillWorkshop')"
        >
          从当前对话提取技能
        </button>
      </div>
    </div>
    <div
      v-if="props.skills.length === 0"
      data-testid="profile-drawer-skills-empty"
      class="rounded-item border border-hairline bg-code px-3 py-2.5 text-xs text-ink-muted italic"
    >
      暂未挂载技能，可在对话中让 Bot 创建或挂载工作流技能。
    </div>
    <div v-else class="space-y-1.5">
      <button
        v-for="skill in skills"
        :key="skill.id"
        type="button"
        :data-testid="`profile-skill-item-${skill.id}`"
        class="w-full rounded-item border border-hairline bg-code px-3 py-2 text-left hover:bg-[var(--glass-item-hover)] hover:border-ink/15 transition-colors duration-150 ease-liquid space-y-1"
        @click="emit('previewSkill', skill.id)"
      >
        <div class="flex items-center justify-between gap-2">
          <span class="text-xs font-medium text-ink truncate">{{ skill.name }}</span>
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
      </button>
    </div>
  </section>
</template>
