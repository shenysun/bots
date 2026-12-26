<script setup lang="ts">
import { computed } from 'vue';
import type { DesktopHostDto, TurnOverrides } from '@bots/protocol';
import { formatTurnOverrideTags } from '../utils/slashCommands.js';

const props = withDefaults(
  defineProps<{
    overrides?: TurnOverrides;
    machines?: readonly DesktopHostDto[];
    executionDisabledHint?: boolean;
    showHelp: boolean;
  }>(),
  {
    machines: () => [],
    executionDisabledHint: false,
  },
);

const emit = defineEmits<{
  remove: [kind: 'skill' | 'target' | 'tier'];
  dismissHelp: [];
}>();

const chips = computed(() =>
  props.overrides
    ? formatTurnOverrideTags(props.overrides, props.machines)
    : [],
);
</script>

<template>
  <div v-if="chips.length > 0 || props.showHelp" class="mx-auto max-w-[660px] space-y-1.5">
    <!-- Removable Per-Turn Override Chips -->
    <div
      v-if="chips.length > 0"
      data-testid="composer-slash-chips"
      class="flex flex-wrap items-center gap-1.5"
    >
      <span
        v-for="chip in chips"
        :key="chip.kind"
        :data-testid="`composer-slash-chip-${chip.kind}`"
        class="liquid-glass-pill inline-flex items-center gap-1.5 rounded-pill px-2.5 py-1 text-xs font-medium text-ink ring-1 ring-inset ring-accent/25"
      >
        <span>{{ chip.label }}</span>
        <span
          v-if="chip.kind === 'target' && props.executionDisabledHint"
          data-testid="slash-execution-disabled-hint"
          class="text-[10px] font-normal text-warning-foreground bg-warning-soft rounded-pill px-1.5 py-0.5"
        >
          执行已关闭
        </span>
        <button
          type="button"
          :data-testid="`composer-slash-chip-remove-${chip.kind}`"
          :aria-label="`移除 ${chip.label}`"
          class="ml-0.5 rounded-pill px-1 text-ink-muted hover:text-ink hover:bg-ink/[0.08] transition-colors"
          @click="emit('remove', chip.kind)"
        >
          ×
        </button>
      </span>
    </div>

    <!-- Local Dismissible /help Reference Strip -->
    <div
      v-if="props.showHelp"
      data-testid="composer-slash-help"
      role="status"
      class="liquid-glass rounded-item px-3.5 py-2 text-xs text-ink-secondary ring-1 ring-inset ring-ink/10 flex items-start justify-between gap-3"
    >
      <div class="space-y-1 min-w-0">
        <div class="font-medium text-ink">快捷指令（仅对本轮生效，不修改 Bot 设置）</div>
        <div class="flex flex-wrap gap-x-3 gap-y-0.5 text-[11px]">
          <span><code class="text-ink">/skill &lt;slug&gt;</code> 调用已挂载 Skill</span>
          <span><code class="text-ink">/target &lt;auto|cloud|desktop|宿主&gt;</code> 指定执行环境</span>
          <span><code class="text-ink">/tier &lt;fast|balanced|deep|default&gt;</code> 覆盖模型档位</span>
          <span><code class="text-ink">/help</code> 查看此说明</span>
        </div>
      </div>
      <button
        type="button"
        data-testid="composer-slash-help-dismiss"
        aria-label="关闭指令说明"
        class="shrink-0 rounded-pill px-1.5 py-0.5 text-ink-muted hover:text-ink hover:bg-ink/[0.06] transition-colors"
        @click="emit('dismissHelp')"
      >
        ×
      </button>
    </div>
  </div>
</template>
