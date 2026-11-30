<script setup lang="ts">
import { computed, ref } from 'vue';
import type { BotDto, GroupDto, UserDto } from '@bots/protocol';
import type { WsConnectionStatus } from '@bots/client-core';
import BotAvatar from './BotAvatar.vue';
import GroupAvatar from './GroupAvatar.vue';
import {
  formatBotStateLabel,
  type BotVisualState,
} from '../utils/botVisualState.js';

const props = withDefaults(
  defineProps<{
    user: UserDto;
    bots: BotDto[];
    groups?: GroupDto[];
    selectedSessionId: string | null;
    wsStatus: WsConnectionStatus;
    botStates?: Readonly<Record<string, BotVisualState>>;
    activeBotIdBySessionId?: Readonly<Record<string, string | undefined>>;
    showCloseButton?: boolean;
  }>(),
  {
    groups: () => [],
  },
);

const emit = defineEmits<{
  selectSession: [sessionId: string];
  createGroup: [];
  editGroup: [group: GroupDto];
  logout: [];
  closeDrawer: [];
}>();

type FilterTab = 'all' | 'groups';

const searchQuery = ref('');
const activeFilter = ref<FilterTab>('all');

const normalizedQuery = computed(() => searchQuery.value.trim().toLowerCase());

const botById = computed(() => {
  const map = new Map<string, BotDto>();
  for (const bot of props.bots) {
    map.set(bot.id, bot);
  }
  return map;
});

function resolveGroupMembers(group: GroupDto): BotDto[] {
  const members: BotDto[] = [];
  for (const id of group.memberBotIds) {
    const bot = botById.value.get(id);
    if (bot) {
      members.push(bot);
    }
  }
  return members;
}

type FlatSessionItem =
  | { readonly kind: 'bot'; readonly id: string; readonly bot: BotDto }
  | {
      readonly kind: 'group';
      readonly id: string;
      readonly group: GroupDto;
      readonly members: BotDto[];
    };

const filteredSessions = computed<FlatSessionItem[]>(() => {
  const q = normalizedQuery.value;
  const items: FlatSessionItem[] = [];

  if (activeFilter.value === 'all') {
    for (const bot of props.bots) {
      if (
        !q ||
        bot.name.toLowerCase().includes(q) ||
        bot.description.toLowerCase().includes(q)
      ) {
        items.push({ kind: 'bot', id: bot.id, bot });
      }
    }
  }

  for (const group of props.groups) {
    const members = resolveGroupMembers(group);
    const matchesQuery =
      !q ||
      group.name.toLowerCase().includes(q) ||
      group.description.toLowerCase().includes(q) ||
      members.some((m) => m.name.toLowerCase().includes(q));
    if (matchesQuery) {
      items.push({ kind: 'group', id: group.id, group, members });
    }
  }

  return items;
});

const userInitial = computed(() => {
  const source =
    props.user.displayName?.trim() || props.user.email?.trim() || 'U';
  return source.charAt(0).toUpperCase();
});

function sessionStateOf(sessionId: string): BotVisualState {
  return props.botStates?.[sessionId] ?? 'idle';
}

function statusDotClass(status: WsConnectionStatus): string {
  switch (status) {
    case 'connected':
      return 'bg-ok shadow-[0_0_8px_var(--ok)]';
    case 'connecting':
    case 'reconnecting':
      return 'bg-warn animate-pulse';
    default:
      return 'bg-ink-muted';
  }
}

function stateBadgeClass(state: BotVisualState): string {
  switch (state) {
    case 'awaiting_approval':
      return 'bg-warn-soft text-warn-foreground';
    case 'working':
    case 'thinking':
      return 'bg-accent-soft text-accent';
    case 'error':
      return 'bg-danger-soft text-danger-foreground';
    default:
      return '';
  }
}
</script>

<template>
  <div class="flex h-full flex-col text-ink select-none">
    <!-- Top Brand Bar -->
    <div class="flex items-center justify-between px-4 pt-4 pb-3 shrink-0">
      <div class="flex items-center gap-2.5 min-w-0">
        <div
          class="w-7 h-7 rounded-control bg-accent-soft text-accent flex items-center justify-center text-xs font-semibold shrink-0"
        >
          B
        </div>
        <span class="text-sm font-semibold tracking-tight text-ink truncate">
          Bots
        </span>
      </div>
      <div class="flex items-center gap-1.5">
        <button
          type="button"
          data-testid="create-group-btn"
          title="新建群组"
          aria-label="Create group"
          class="w-8 h-8 rounded-pill inline-flex items-center justify-center text-ink-secondary hover:bg-[var(--glass-item-hover)] hover:text-ink transition-colors duration-200 ease-liquid"
          @click="emit('createGroup')"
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
              d="M12 5v14M5 12h14"
            />
          </svg>
        </button>
        <button
          v-if="props.showCloseButton"
          type="button"
          data-testid="mobile-drawer-close"
          aria-label="Close navigation"
          class="w-8 h-8 rounded-pill inline-flex items-center justify-center text-ink-secondary hover:bg-[var(--glass-item-hover)] hover:text-ink transition-colors duration-200 ease-liquid"
          @click="emit('closeDrawer')"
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
    </div>

    <!-- Search Input & Lightweight Filter Strip -->
    <div class="px-3 pb-3 space-y-2 shrink-0">
      <label
        class="flex items-center gap-2 px-2.5 py-1.5 rounded-control bg-ink/[0.045] ring-1 ring-inset ring-hairline focus-within:bg-[image:var(--glass-item-active)] focus-within:shadow-glass-sm transition-all duration-200 ease-liquid"
      >
        <svg
          class="w-3.5 h-3.5 text-ink-muted shrink-0"
          viewBox="0 0 24 24"
          fill="none"
          stroke="currentColor"
          stroke-width="2"
          aria-hidden="true"
        >
          <circle cx="11" cy="11" r="7" />
          <path stroke-linecap="round" d="m20 20-3.5-3.5" />
        </svg>
        <input
          v-model="searchQuery"
          type="search"
          placeholder="搜索 Bot 或群组…"
          aria-label="Search bots and groups"
          class="w-full min-w-0 bg-transparent text-xs text-ink placeholder:text-ink-muted focus:outline-none"
        />
      </label>

      <div v-if="props.groups.length > 0" class="flex items-center gap-1.5 px-0.5">
        <button
          type="button"
          data-testid="filter-all-btn"
          class="rounded-pill px-2.5 py-1 text-[11px] font-medium transition-colors duration-150 ease-liquid"
          :class="
            activeFilter === 'all'
              ? 'bg-[image:var(--glass-item-active)] text-ink shadow-glass-sm ring-1 ring-inset ring-white/40 dark:ring-white/10'
              : 'text-ink-secondary hover:bg-[var(--glass-item-hover)] hover:text-ink'
          "
          @click="activeFilter = 'all'"
        >
          全部
        </button>
        <button
          type="button"
          data-testid="filter-groups-btn"
          class="rounded-pill px-2.5 py-1 text-[11px] font-medium transition-colors duration-150 ease-liquid inline-flex items-center gap-1"
          :class="
            activeFilter === 'groups'
              ? 'bg-[image:var(--glass-item-active)] text-ink shadow-glass-sm ring-1 ring-inset ring-white/40 dark:ring-white/10'
              : 'text-ink-secondary hover:bg-[var(--glass-item-hover)] hover:text-ink'
          "
          @click="activeFilter = 'groups'"
        >
          <span>群组</span>
          <span class="text-[10px] opacity-75">{{ props.groups.length }}</span>
        </button>
      </div>
    </div>

    <!-- Unified Flat Session List (Bots + Groups side-by-side) -->
    <div class="flex-1 overflow-y-auto px-3 pb-4">
      <section class="space-y-1.5">
        <div
          class="px-2 text-[11px] font-medium uppercase tracking-wider text-ink-muted"
        >
          Chats
        </div>
        <div
          v-if="filteredSessions.length === 0"
          class="px-2 py-2 text-xs text-ink-muted"
        >
          No matching chats
        </div>
        <div v-else class="space-y-1">
          <template v-for="item in filteredSessions" :key="item.id">
            <!-- Single Bot Row -->
            <button
              v-if="item.kind === 'bot'"
              type="button"
              data-testid="bot-item"
              class="w-full flex items-center justify-between gap-2 rounded-item px-2.5 py-2 text-left text-sm transition-all duration-200 ease-liquid"
              :class="
                item.id === props.selectedSessionId
                  ? 'bg-[image:var(--glass-item-active)] text-ink shadow-glass-sm ring-1 ring-inset ring-white/40 dark:ring-white/10'
                  : 'text-ink-secondary hover:bg-[var(--glass-item-hover)] hover:text-ink'
              "
              @click="emit('selectSession', item.id)"
            >
              <div class="flex items-center gap-2.5 min-w-0">
                <BotAvatar
                  :bot-id="item.bot.id"
                  :name="item.bot.name"
                  :state="sessionStateOf(item.bot.id)"
                  size="sm"
                />
                <span class="truncate font-medium text-[13px]">
                  {{ item.bot.name }}
                </span>
              </div>
              <div class="flex items-center gap-1.5 shrink-0">
                <span
                  v-if="sessionStateOf(item.bot.id) !== 'idle'"
                  class="rounded-pill px-1.5 py-0.5 text-[10px] font-medium"
                  :class="stateBadgeClass(sessionStateOf(item.bot.id))"
                >
                  {{ formatBotStateLabel(sessionStateOf(item.bot.id)) }}
                </span>
                <span
                  v-if="item.bot.isDefault"
                  class="rounded-pill bg-accent-soft px-1.5 py-0.5 text-[10px] font-medium text-accent"
                >
                  Main
                </span>
              </div>
            </button>

            <!-- Group Row -->
            <div
              v-else
              class="group/row relative flex items-center"
            >
              <button
                type="button"
                data-testid="group-item"
                class="w-full flex items-center justify-between gap-2 rounded-item px-2.5 py-2 text-left text-sm transition-all duration-200 ease-liquid"
                :class="
                  item.id === props.selectedSessionId
                    ? 'bg-[image:var(--glass-item-active)] text-ink shadow-glass-sm ring-1 ring-inset ring-white/40 dark:ring-white/10'
                    : 'text-ink-secondary hover:bg-[var(--glass-item-hover)] hover:text-ink'
                "
                @click="emit('selectSession', item.id)"
              >
                <div class="flex items-center gap-2.5 min-w-0">
                  <GroupAvatar
                    :name="item.group.name"
                    :members="item.members"
                    :active-bot-id="props.activeBotIdBySessionId?.[item.group.id] ?? null"
                    :state="sessionStateOf(item.group.id)"
                    size="sm"
                  />
                  <span class="truncate font-medium text-[13px]">
                    {{ item.group.name }}
                  </span>
                </div>
                <div class="flex items-center gap-1.5 shrink-0">
                  <span
                    v-if="sessionStateOf(item.group.id) !== 'idle'"
                    class="rounded-pill px-1.5 py-0.5 text-[10px] font-medium"
                    :class="stateBadgeClass(sessionStateOf(item.group.id))"
                  >
                    {{ formatBotStateLabel(sessionStateOf(item.group.id)) }}
                  </span>
                  <span
                    class="rounded-pill bg-ink/[0.06] px-1.5 py-0.5 text-[10px] font-medium text-ink-muted group-hover/row:hidden"
                  >
                    {{ item.members.length }}
                  </span>
                </div>
              </button>
              <button
                type="button"
                data-testid="edit-group-btn"
                title="编辑群组"
                aria-label="Edit group"
                class="hidden group-hover/row:inline-flex absolute right-2 w-6 h-6 rounded-pill items-center justify-center text-ink-muted hover:text-ink hover:bg-ink/[0.08] transition-colors"
                @click.stop="emit('editGroup', item.group)"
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
            </div>
          </template>
        </div>
      </section>
    </div>

    <!-- Bottom User & Connection Footer -->
    <div
      class="border-t border-hairline px-3 py-3 pb-[max(0.75rem,env(safe-area-inset-bottom))] space-y-2.5 shrink-0"
    >
      <div class="flex items-center justify-between gap-2 px-1">
        <div class="flex items-center gap-2.5 min-w-0">
          <span
            class="w-7 h-7 rounded-pill bg-accent-soft text-accent text-xs font-semibold flex items-center justify-center shrink-0"
          >
            {{ userInitial }}
          </span>
          <div class="min-w-0">
            <div class="text-xs font-medium text-ink truncate">
              {{ props.user.displayName }}
            </div>
            <div class="text-[11px] text-ink-muted truncate">
              {{ props.user.email }}
            </div>
          </div>
        </div>
        <div
          class="flex items-center gap-1.5 shrink-0"
          :title="`WS: ${props.wsStatus}`"
        >
          <span
            class="w-2 h-2 rounded-pill"
            :class="statusDotClass(props.wsStatus)"
          />
          <span class="text-[10px] text-ink-secondary capitalize">
            {{ props.wsStatus }}
          </span>
        </div>
      </div>

      <button
        type="button"
        data-testid="logout-btn"
        class="w-full rounded-control border border-hairline bg-ink/[0.035] py-1.5 text-xs font-medium text-ink-secondary hover:bg-[var(--glass-item-hover)] hover:text-ink transition-colors duration-200 ease-liquid"
        @click="emit('logout')"
      >
        Sign Out
      </button>
    </div>
  </div>
</template>
