<script setup lang="ts">
import { computed, ref } from 'vue';
import type { BotDto, SkillDto } from '@bots/protocol';
import { useDialogFocusTrap } from '../composables/useDialogFocusTrap.js';
import MarkdownContent from './MarkdownContent.vue';

const props = withDefaults(
  defineProps<{
    skill: SkillDto | null;
    mountedBots?: readonly BotDto[];
  }>(),
  {
    mountedBots: () => [],
  },
);

const emit = defineEmits<{
  close: [];
}>();

const dialogRef = ref<HTMLElement | null>(null);
const isOpen = computed(() => props.skill !== null);

useDialogFocusTrap({
  containerRef: dialogRef,
  isOpen,
  onClose: () => emit('close'),
});
</script>

<template>
  <Teleport to="body">
    <Transition name="bots-modal">
      <div
        v-if="props.skill"
        data-testid="skill-preview-backdrop"
        class="fixed inset-0 z-[60] flex items-center justify-center p-4 bg-black/40 backdrop-blur-xs"
        @click.self="emit('close')"
      >
        <div
          ref="dialogRef"
          role="dialog"
          aria-modal="true"
          :aria-label="`技能详情：${props.skill.name}`"
          tabindex="-1"
          data-testid="skill-preview-modal"
          class="bots-modal-panel liquid-glass-strong rounded-modal w-full max-w-[680px] max-h-[85dvh] flex flex-col overflow-hidden text-ink shadow-glass-lg focus:outline-none"
        >
          <!-- Header -->
          <div
            class="flex items-start justify-between gap-3 px-5 py-4 border-b border-hairline shrink-0"
          >
            <div class="min-w-0 space-y-1.5">
              <div class="flex items-center gap-2 flex-wrap">
                <h2
                  data-testid="skill-preview-name"
                  class="font-editorial text-lg tracking-tight text-ink truncate"
                >
                  {{ props.skill.name }}
                </h2>
                <span
                  data-testid="skill-preview-slug"
                  class="rounded-pill bg-ink/[0.06] px-2 py-0.5 text-[11px] font-mono text-ink-secondary"
                >
                  {{ props.skill.slug }}
                </span>
              </div>
              <p
                v-if="props.skill.description"
                data-testid="skill-preview-description"
                class="text-xs text-ink-secondary leading-relaxed"
              >
                {{ props.skill.description }}
              </p>
              <div
                v-if="props.mountedBots.length > 0"
                data-testid="skill-preview-mounted-bots"
                class="flex items-center gap-1.5 flex-wrap pt-0.5"
              >
                <span class="text-[11px] text-ink-muted">已挂载：</span>
                <span
                  v-for="bot in props.mountedBots"
                  :key="bot.id"
                  class="rounded-pill bg-accent-soft px-2 py-0.5 text-[10px] font-medium text-accent"
                >
                  {{ bot.name }}
                </span>
              </div>
            </div>

            <button
              type="button"
              data-testid="skill-preview-close-btn"
              aria-label="关闭技能预览"
              class="w-11 h-11 md:w-8 md:h-8 shrink-0 rounded-pill inline-flex items-center justify-center text-ink-secondary hover:bg-[var(--glass-item-hover)] hover:text-ink transition-colors"
              @click="emit('close')"
            >
              <svg
                class="w-4 h-4"
                viewBox="0 0 24 24"
                fill="none"
                stroke="currentColor"
                stroke-width="2"
              >
                <path
                  stroke-linecap="round"
                  stroke-linejoin="round"
                  d="M6 18L18 6M6 6l12 12"
                />
              </svg>
            </button>
          </div>

          <!-- Rendered Markdown Body -->
          <div
            data-testid="skill-preview-content"
            class="flex-1 min-h-0 overflow-y-auto px-5 py-4 text-sm text-ink leading-relaxed"
          >
            <MarkdownContent :content="props.skill.content" />
          </div>
        </div>
      </div>
    </Transition>
  </Teleport>
</template>
