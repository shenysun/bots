<script setup lang="ts">
import { computed, ref, watch } from 'vue';
import type { BotDto, GroupDto } from '@bots/protocol';
import BotAvatar from './BotAvatar.vue';

const props = defineProps<{
  open: boolean;
  bots: readonly BotDto[];
  editingGroup?: GroupDto | null;
  error?: string | null;
  submitting?: boolean;
}>();

const emit = defineEmits<{
  close: [];
  submit: [
    payload: {
      groupId?: string;
      name: string;
      description: string;
      memberBotIds: string[];
    },
  ];
  delete: [groupId: string];
}>();

const name = ref('');
const description = ref('');
const selectedIds = ref<string[]>([]);

const isEditing = computed(() => Boolean(props.editingGroup));

watch(
  () => [props.open, props.editingGroup] as const,
  ([isOpen, group]) => {
    if (!isOpen) return;
    if (group) {
      name.value = group.name;
      description.value = group.description;
      selectedIds.value = [...group.memberBotIds];
    } else {
      name.value = '';
      description.value = '';
      selectedIds.value = props.bots.slice(0, Math.min(2, props.bots.length)).map((b) => b.id);
    }
  },
  { immediate: true },
);

const canSubmit = computed(
  () =>
    !props.submitting &&
    name.value.trim().length > 0 &&
    selectedIds.value.length > 0,
);

function toggleMember(botId: string): void {
  if (selectedIds.value.includes(botId)) {
    selectedIds.value = selectedIds.value.filter((id) => id !== botId);
  } else {
    selectedIds.value = [...selectedIds.value, botId];
  }
}

function handleSubmit(): void {
  if (!canSubmit.value) return;
  emit('submit', {
    ...(props.editingGroup ? { groupId: props.editingGroup.id } : {}),
    name: name.value.trim(),
    description: description.value.trim(),
    memberBotIds: [...selectedIds.value],
  });
}

function handleDelete(): void {
  if (!props.editingGroup || props.submitting) return;
  emit('delete', props.editingGroup.id);
}
</script>

<template>
  <Teleport to="body">
    <div
      v-if="props.open"
      data-testid="group-modal-backdrop"
      class="fixed inset-0 z-50 flex items-center justify-center p-4 bg-black/35 backdrop-blur-xs"
      @click.self="emit('close')"
    >
      <div
        role="dialog"
        aria-modal="true"
        :aria-label="isEditing ? '编辑群组' : '新建群组'"
        data-testid="group-modal"
        class="liquid-glass-strong rounded-modal w-full max-w-[440px] p-5 space-y-4 text-ink shadow-glass-lg"
      >
        <div class="flex items-center justify-between gap-2">
          <h2 class="font-editorial text-xl tracking-tight text-ink">
            {{ isEditing ? '编辑群组' : '新建群组' }}
          </h2>
          <button
            type="button"
            aria-label="Close"
            class="w-8 h-8 rounded-pill inline-flex items-center justify-center text-ink-secondary hover:bg-[var(--glass-item-hover)] hover:text-ink transition-colors"
            @click="emit('close')"
          >
            <svg class="w-4 h-4" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2">
              <path stroke-linecap="round" stroke-linejoin="round" d="M6 18L18 6M6 6l12 12" />
            </svg>
          </button>
        </div>

        <form class="space-y-4" @submit.prevent="handleSubmit">
          <div class="space-y-1.5">
            <label class="block text-xs font-medium text-ink-secondary">
              群组名称
            </label>
            <input
              v-model="name"
              data-testid="group-name-input"
              type="text"
              maxlength="100"
              placeholder="例如：架构评审组"
              class="w-full rounded-control bg-ink/[0.045] ring-1 ring-inset ring-hairline px-3 py-2 text-sm text-ink placeholder:text-ink-muted focus:outline-none focus:ring-accent/50"
            />
          </div>

          <div class="space-y-1.5">
            <label class="block text-xs font-medium text-ink-secondary">
              群组简介（可选）
            </label>
            <input
              v-model="description"
              data-testid="group-description-input"
              type="text"
              maxlength="500"
              placeholder="描述群组协作场景，帮助未 @ 时路由选择合适成员"
              class="w-full rounded-control bg-ink/[0.045] ring-1 ring-inset ring-hairline px-3 py-2 text-sm text-ink placeholder:text-ink-muted focus:outline-none focus:ring-accent/50"
            />
          </div>

          <div class="space-y-2">
            <div class="flex items-center justify-between">
              <span class="text-xs font-medium text-ink-secondary">
                选择成员 Bot（已选 {{ selectedIds.length }}）
              </span>
            </div>
            <div class="max-h-52 overflow-y-auto space-y-1.5 pr-1">
              <button
                v-for="bot in props.bots"
                :key="bot.id"
                type="button"
                data-testid="group-member-option"
                :aria-pressed="selectedIds.includes(bot.id)"
                class="w-full flex items-center justify-between gap-2.5 rounded-item px-3 py-2 text-left transition-all duration-150 ease-liquid"
                :class="
                  selectedIds.includes(bot.id)
                    ? 'bg-[image:var(--glass-item-active)] ring-1 ring-inset ring-accent/40 text-ink'
                    : 'bg-ink/[0.03] hover:bg-[var(--glass-item-hover)] text-ink-secondary'
                "
                @click="toggleMember(bot.id)"
              >
                <div class="flex items-center gap-2.5 min-w-0">
                  <BotAvatar :bot-id="bot.id" :name="bot.name" size="sm" />
                  <div class="min-w-0">
                    <div class="text-xs font-medium text-ink truncate">
                      {{ bot.name }}
                    </div>
                    <div
                      v-if="bot.description"
                      class="text-[11px] text-ink-muted truncate"
                    >
                      {{ bot.description }}
                    </div>
                  </div>
                </div>
                <span
                  class="w-4 h-4 rounded-pill border flex items-center justify-center shrink-0 text-[10px]"
                  :class="
                    selectedIds.includes(bot.id)
                      ? 'bg-accent border-accent text-accent-foreground'
                      : 'border-hairline'
                  "
                >
                  <template v-if="selectedIds.includes(bot.id)">✓</template>
                </span>
              </button>
            </div>
          </div>

          <div
            v-if="props.error"
            class="rounded-item bg-danger-soft px-3 py-2 text-xs text-danger-foreground"
          >
            {{ props.error }}
          </div>

          <div class="flex items-center justify-between gap-2 pt-1">
            <button
              v-if="isEditing"
              type="button"
              data-testid="group-delete-btn"
              :disabled="props.submitting"
              class="rounded-pill px-3.5 py-2 text-xs font-medium text-danger-foreground bg-danger-soft hover:opacity-90 disabled:opacity-40 transition-opacity"
              @click="handleDelete"
            >
              删除群组
            </button>
            <div v-else />
            <div class="flex items-center gap-2">
              <button
                type="button"
                class="rounded-pill px-4 py-2 text-xs font-medium text-ink-secondary hover:bg-[var(--glass-item-hover)] transition-colors"
                @click="emit('close')"
              >
                取消
              </button>
              <button
                type="submit"
                data-testid="group-submit-btn"
                :disabled="!canSubmit"
                class="rounded-pill bg-accent text-accent-foreground px-4 py-2 text-xs font-medium shadow-glass-sm hover:opacity-90 disabled:opacity-40 disabled:pointer-events-none transition-all"
              >
                {{ isEditing ? '保存修改' : '创建群组' }}
              </button>
            </div>
          </div>
        </form>
      </div>
    </div>
  </Teleport>
</template>
