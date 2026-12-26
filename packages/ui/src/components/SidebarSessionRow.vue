<script setup lang="ts">
import { computed } from 'vue';
import type { BotDto, GroupDto } from '@bots/protocol';
import BotAvatar from './BotAvatar.vue';
import GroupAvatar from './GroupAvatar.vue';
import {
  formatBotStateLabel,
  type BotVisualState,
} from '../utils/botVisualState.js';

export type SidebarSessionItem =
  | { readonly kind: 'bot'; readonly id: string; readonly bot: BotDto }
  | {
      readonly kind: 'group';
      readonly id: string;
      readonly group: GroupDto;
      readonly members: BotDto[];
    };

const props = defineProps<{
  item: SidebarSessionItem;
  selected: boolean;
  visualState: BotVisualState;
  activeBotId?: string | null;
  showArchivedBadge?: boolean;
}>();

const emit = defineEmits<{
  select: [sessionId: string];
  editGroup: [group: GroupDto];
  toggleArchive: [sessionId: string, archived: boolean];
}>();

const isArchived = computed(() =>
  props.item.kind === 'bot'
    ? Boolean(props.item.bot.archivedAt)
    : Boolean(props.item.group.archivedAt),
);

const canArchive = computed(
  () => props.item.kind === 'group' || !props.item.bot.isDefault,
);

const hasTrailingActions = computed(
  () => props.item.kind === 'group' || canArchive.value,
);

const primaryPaddingClass = computed(() => {
  if (props.item.kind === 'group') {
    return isArchived.value ? 'pl-2.5 pr-24 md:pr-16' : 'pl-2.5 pr-24 md:pr-2.5';
  }
  if (canArchive.value) {
    return isArchived.value ? 'pl-2.5 pr-12 md:pr-9' : 'pl-2.5 pr-12 md:pr-2.5';
  }
  return 'px-2.5';
});

function stateBadgeClass(state: BotVisualState): string {
  switch (state) {
    case 'awaiting_approval':
      return 'bg-warn-soft text-warn-foreground';
    case 'working':
    case 'thinking':
      return 'bg-accent-soft text-accent';
    case 'done':
      return 'bg-ok-soft text-ok-foreground';
    case 'error':
      return 'bg-danger-soft text-danger-foreground';
    default:
      return '';
  }
}
</script>

<template>
  <div class="group/row relative flex items-center">
    <button
      type="button"
      :data-testid="props.item.kind === 'bot' ? 'bot-item' : 'group-item'"
      class="liquid-interactive w-full flex items-center justify-between gap-2 rounded-item py-2 text-left text-sm transition-[background-color,color,box-shadow] duration-200 ease-liquid"
      :class="[
        primaryPaddingClass,
        props.selected
          ? 'bg-[image:var(--glass-item-active)] text-ink shadow-glass-sm ring-1 ring-inset ring-white/40 dark:ring-white/10'
          : 'text-ink-secondary hover:bg-[var(--glass-item-hover)] hover:text-ink',
      ]"
      @click="emit('select', props.item.id)"
    >
      <div class="flex items-center gap-2.5 min-w-0">
        <BotAvatar
          v-if="props.item.kind === 'bot'"
          :bot-id="props.item.bot.id"
          :name="props.item.bot.name"
          :state="props.visualState"
          size="sm"
        />
        <GroupAvatar
          v-else
          :name="props.item.group.name"
          :members="props.item.members"
          :active-bot-id="props.activeBotId ?? null"
          :state="props.visualState"
          size="sm"
        />
        <span class="truncate font-medium text-[13px]">
          {{ props.item.kind === 'bot' ? props.item.bot.name : props.item.group.name }}
        </span>
      </div>
      <div class="flex items-center gap-1.5 shrink-0">
        <span
          v-if="props.visualState !== 'idle'"
          class="rounded-pill px-1.5 py-0.5 text-[10px] font-medium"
          :class="stateBadgeClass(props.visualState)"
        >
          {{ formatBotStateLabel(props.visualState) }}
        </span>
        <span
          v-if="props.showArchivedBadge && isArchived"
          data-testid="session-archived-badge"
          class="rounded-pill bg-ink/[0.06] px-1.5 py-0.5 text-[10px] font-medium text-ink-muted"
        >
          已归档
        </span>
        <span
          v-if="props.item.kind === 'bot' && props.item.bot.isDefault"
          class="rounded-pill bg-accent-soft px-1.5 py-0.5 text-[10px] font-medium text-accent"
        >
          主 Bot
        </span>
        <span
          v-else-if="props.item.kind === 'group'"
          class="hidden md:inline-flex [@media(hover:none)]:hidden md:group-hover/row:hidden md:group-focus-within/row:hidden rounded-pill bg-ink/[0.06] px-1.5 py-0.5 text-[10px] font-medium text-ink-muted"
        >
          {{ props.item.members.length }}
        </span>
      </div>
    </button>

    <div
      v-if="hasTrailingActions"
      class="absolute right-1 md:right-1.5 flex items-center gap-0.5"
    >
      <button
        v-if="props.item.kind === 'group'"
        type="button"
        data-testid="edit-group-btn"
        title="编辑群组"
        aria-label="编辑群组"
        class="inline-flex w-11 h-11 md:w-7 md:h-7 rounded-pill items-center justify-center text-ink-muted hover:text-ink hover:bg-ink/[0.08] transition-all md:opacity-0 md:group-hover/row:opacity-100 md:group-focus-within/row:opacity-100 md:focus-visible:opacity-100 [@media(hover:none)]:opacity-100"
        @click.stop="emit('editGroup', props.item.group)"
      >
        <svg
          class="w-3.5 h-3.5"
          viewBox="0 0 24 24"
          fill="none"
          stroke="currentColor"
          stroke-width="2"
        >
          <path
            stroke-linecap="round"
            stroke-linejoin="round"
            d="M16.862 4.487a2.25 2.25 0 1 1 3.182 3.182L7.5 20.213 3 21l.787-4.5L16.862 4.487Z"
          />
        </svg>
      </button>
      <button
        v-if="canArchive"
        type="button"
        :data-testid="isArchived ? 'unarchive-session-btn' : 'archive-session-btn'"
        :title="isArchived ? '取消归档' : '归档会话'"
        :aria-label="isArchived ? '取消归档' : '归档会话'"
        class="inline-flex w-11 h-11 md:w-7 md:h-7 rounded-pill items-center justify-center text-ink-muted hover:text-ink hover:bg-ink/[0.08] transition-all [@media(hover:none)]:opacity-100"
        :class="
          isArchived
            ? 'opacity-100'
            : 'md:opacity-0 md:group-hover/row:opacity-100 md:group-focus-within/row:opacity-100 md:focus-visible:opacity-100'
        "
        @click.stop="emit('toggleArchive', props.item.id, !isArchived)"
      >
        <svg
          v-if="isArchived"
          class="w-3.5 h-3.5"
          viewBox="0 0 24 24"
          fill="none"
          stroke="currentColor"
          stroke-width="2"
        >
          <path
            stroke-linecap="round"
            stroke-linejoin="round"
            d="M3 7h18M5 7v11a2 2 0 0 0 2 2h10a2 2 0 0 0 2-2V7M9 14l3-3 3 3M12 11v6"
          />
        </svg>
        <svg
          v-else
          class="w-3.5 h-3.5"
          viewBox="0 0 24 24"
          fill="none"
          stroke="currentColor"
          stroke-width="2"
        >
          <path
            stroke-linecap="round"
            stroke-linejoin="round"
            d="M3 7h18M5 7v11a2 2 0 0 0 2 2h10a2 2 0 0 0 2-2V7M9 12h6"
          />
        </svg>
      </button>
    </div>
  </div>
</template>
