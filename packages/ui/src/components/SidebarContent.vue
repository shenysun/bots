<script setup lang="ts">
import { computed, ref } from 'vue';
import type {
  ArtifactSummaryDto,
  BotDto,
  GroupDto,
  UserDto,
} from '@bots/protocol';
import type { WsConnectionStatus } from '@bots/client-core';
import BotAvatar from './BotAvatar.vue';
import GroupAvatar from './GroupAvatar.vue';
import SidebarSpacesSection from './SidebarSpacesSection.vue';
import {
  formatBotStateLabel,
  formatWsStatusLabel,
  type BotVisualState,
} from '../utils/botVisualState.js';

const props = withDefaults(
  defineProps<{
    user: UserDto;
    bots: BotDto[];
    groups?: GroupDto[];
    artifacts?: ArtifactSummaryDto[];
    selectedSessionId: string | null;
    activeSpaceId?: string | null;
    wsStatus: WsConnectionStatus;
    botStates?: Readonly<Record<string, BotVisualState>>;
    activeBotIdBySessionId?: Readonly<Record<string, string | undefined>>;
    connectorCount?: number;
    routineCount?: number;
    showCloseButton?: boolean;
  }>(),
  {
    groups: () => [],
    artifacts: () => [],
    activeSpaceId: null,
    connectorCount: 0,
    routineCount: 0,
  },
);

const emit = defineEmits<{
  selectSession: [sessionId: string];
  selectSpace: [artifactId: string];
  createGroup: [];
  editGroup: [group: GroupDto];
  openConnectors: [];
  openRoutines: [];
  openSettings: [];
  logout: [];
  closeDrawer: [];
}>();

type FilterTab = 'all' | 'groups';

const searchQuery = ref('');
const activeFilter = ref<FilterTab>('all');

const normalizedQuery = computed(() => searchQuery.value.trim().toLowerCase());

const pinnedArtifacts = computed(() =>
  props.artifacts.filter((artifact) => artifact.pinned),
);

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

const hasActiveFilter = computed(
  () => normalizedQuery.value.length > 0 || activeFilter.value !== 'all',
);

function resetFilters(): void {
  searchQuery.value = '';
  activeFilter.value = 'all';
}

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
          aria-label="新建群组"
          class="w-11 h-11 md:w-8 md:h-8 rounded-pill inline-flex items-center justify-center text-ink-secondary hover:bg-[var(--glass-item-hover)] hover:text-ink transition-colors duration-200 ease-liquid"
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
          aria-label="关闭导航栏"
          class="w-11 h-11 md:w-8 md:h-8 rounded-pill inline-flex items-center justify-center text-ink-secondary hover:bg-[var(--glass-item-hover)] hover:text-ink transition-colors duration-200 ease-liquid"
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
          data-testid="sidebar-search-input"
          type="search"
          placeholder="搜索 Bot 或群组…"
          aria-label="搜索 Bot 或群组"
          class="w-full min-w-0 bg-transparent text-xs text-ink placeholder:text-ink-muted focus:outline-none"
        />
        <button
          v-if="searchQuery.length > 0"
          type="button"
          data-testid="sidebar-search-clear-btn"
          aria-label="清空搜索"
          class="w-5 h-5 rounded-pill inline-flex items-center justify-center text-ink-muted hover:text-ink hover:bg-ink/[0.08] transition-colors shrink-0"
          @click="searchQuery = ''"
        >
          <svg
            class="w-3 h-3"
            viewBox="0 0 24 24"
            fill="none"
            stroke="currentColor"
            stroke-width="2.2"
          >
            <path stroke-linecap="round" stroke-linejoin="round" d="M6 18L18 6M6 6l12 12" />
          </svg>
        </button>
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
      <SidebarSpacesSection
        v-if="pinnedArtifacts.length > 0"
        :artifacts="pinnedArtifacts"
        :active-space-id="props.activeSpaceId"
        @select-space="(id) => emit('selectSpace', id)"
      />
      <section class="space-y-1.5">
        <div
          class="px-2 text-[11px] font-medium uppercase tracking-wider text-ink-muted"
        >
          会话
        </div>
        <div
          v-if="filteredSessions.length === 0"
          data-testid="sidebar-empty-state"
          class="px-2 py-4 space-y-2.5 text-center rounded-item bg-ink/[0.025] border border-hairline"
        >
          <p class="text-xs text-ink-muted">
            {{ hasActiveFilter ? '未找到匹配的会话' : '暂无会话' }}
          </p>
          <button
            v-if="hasActiveFilter"
            type="button"
            data-testid="sidebar-reset-filter-btn"
            class="inline-flex items-center justify-center rounded-pill bg-accent-soft px-3 py-1 text-[11px] font-medium text-accent hover:opacity-85 transition-opacity"
            @click="resetFilters"
          >
            清空筛选
          </button>
        </div>
        <div v-else class="space-y-1">
          <template v-for="item in filteredSessions" :key="item.id">
            <!-- Single Bot Row -->
            <button
              v-if="item.kind === 'bot'"
              type="button"
              data-testid="bot-item"
              class="liquid-interactive w-full flex items-center justify-between gap-2 rounded-item px-2.5 py-2 text-left text-sm transition-[background-color,color,box-shadow] duration-200 ease-liquid"
              :class="
                !props.activeSpaceId && item.id === props.selectedSessionId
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
                  主 Bot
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
                class="liquid-interactive w-full flex items-center justify-between gap-2 rounded-item pl-2.5 pr-12 md:pr-2.5 py-2 text-left text-sm transition-[background-color,color,box-shadow] duration-200 ease-liquid"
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
                    class="hidden md:inline-flex [@media(hover:none)]:hidden md:group-hover/row:hidden md:group-focus-within/row:hidden rounded-pill bg-ink/[0.06] px-1.5 py-0.5 text-[10px] font-medium text-ink-muted"
                  >
                    {{ item.members.length }}
                  </span>
                </div>
              </button>
              <button
                type="button"
                data-testid="edit-group-btn"
                title="编辑群组"
                aria-label="编辑群组"
                class="inline-flex absolute right-1 md:right-2 w-11 h-11 md:w-7 md:h-7 rounded-pill items-center justify-center text-ink-muted hover:text-ink hover:bg-ink/[0.08] transition-all md:opacity-0 md:group-hover/row:opacity-100 md:group-focus-within/row:opacity-100 md:focus-visible:opacity-100 [@media(hover:none)]:opacity-100"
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
      class="border-t border-hairline px-3 py-3 pb-[max(0.75rem,env(safe-area-inset-bottom))] space-y-1.5 shrink-0"
    >
      <button
        type="button"
        data-testid="open-routines-drawer-btn"
        aria-label="打开例程总览"
        title="查看并管理定时与 Webhook 例程"
        class="liquid-interactive w-full min-h-[40px] flex items-center justify-between gap-2 rounded-item px-2.5 py-1.5 text-left hover:bg-[var(--glass-item-hover)] transition-colors duration-200 ease-liquid"
        @click="emit('openRoutines')"
      >
        <span class="inline-flex items-center gap-2 text-xs font-medium text-ink">
          <svg class="w-4 h-4 text-ink-secondary shrink-0" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8">
            <circle cx="12" cy="12" r="9" />
            <path stroke-linecap="round" stroke-linejoin="round" d="M12 7v5l3 2" />
          </svg>
          <span>例程</span>
        </span>
        <span
          v-if="props.routineCount > 0"
          data-testid="sidebar-routine-count"
          class="rounded-pill bg-accent-soft px-2 py-0.5 text-[10px] font-semibold text-accent"
        >
          {{ props.routineCount }}
        </span>
      </button>

      <button
        type="button"
        data-testid="open-connectors-modal-btn"
        aria-label="打开外部连接器"
        title="连接外部 MCP 服务与凭据"
        class="liquid-interactive w-full min-h-[40px] flex items-center justify-between gap-2 rounded-item px-2.5 py-1.5 text-left hover:bg-[var(--glass-item-hover)] transition-colors duration-200 ease-liquid"
        @click="emit('openConnectors')"
      >
        <span class="inline-flex items-center gap-2 text-xs font-medium text-ink">
          <svg class="w-4 h-4 text-ink-secondary shrink-0" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8">
            <path stroke-linecap="round" stroke-linejoin="round" d="M13.828 10.172a4 4 0 00-5.656 0l-4 4a4 4 0 105.656 5.656l1.102-1.101m-.758-4.899a4 4 0 005.656 0l4-4a4 4 0 00-5.656-5.656l-1.1 1.1" />
          </svg>
          <span>连接器</span>
        </span>
        <span
          v-if="props.connectorCount > 0"
          data-testid="sidebar-connector-count"
          class="rounded-pill bg-accent-soft px-2 py-0.5 text-[10px] font-semibold text-accent"
        >
          {{ props.connectorCount }}
        </span>
      </button>

      <button
        type="button"
        data-testid="open-settings-drawer-btn"
        aria-label="打开账号与设备设置"
        title="账号、桌面宿主与外观设置"
        class="liquid-interactive w-full min-h-[44px] flex items-center justify-between gap-2 rounded-item px-2 py-1.5 text-left hover:bg-[var(--glass-item-hover)] transition-colors duration-200 ease-liquid"
        @click="emit('openSettings')"
      >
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
          role="status"
          aria-live="polite"
          class="flex items-center gap-1.5 shrink-0"
          :title="`实时连接：${formatWsStatusLabel(props.wsStatus)}`"
        >
          <span
            class="w-2 h-2 rounded-pill"
            :class="statusDotClass(props.wsStatus)"
          />
          <span class="text-[10px] text-ink-secondary">
            {{ formatWsStatusLabel(props.wsStatus) }}
          </span>
          <svg
            class="w-3.5 h-3.5 text-ink-muted shrink-0"
            viewBox="0 0 24 24"
            fill="none"
            stroke="currentColor"
            stroke-width="1.9"
            aria-hidden="true"
          >
            <path
              stroke-linecap="round"
              stroke-linejoin="round"
              d="M10.325 4.317a1.724 1.724 0 0 1 3.35 0 1.724 1.724 0 0 0 2.573 1.066 1.724 1.724 0 0 1 2.37 2.37 1.724 1.724 0 0 0 1.065 2.572 1.724 1.724 0 0 1 0 3.35 1.724 1.724 0 0 0-1.066 2.573 1.724 1.724 0 0 1-2.37 2.37 1.724 1.724 0 0 0-2.572 1.065 1.724 1.724 0 0 1-3.35 0 1.724 1.724 0 0 0-2.573-1.066 1.724 1.724 0 0 1-2.37-2.37 1.724 1.724 0 0 0-1.065-2.572 1.724 1.724 0 0 1 0-3.35 1.724 1.724 0 0 0 1.066-2.573 1.724 1.724 0 0 1 2.37-2.37c.996.608 2.296.07 2.572-1.065Z"
            />
            <circle cx="12" cy="12" r="3" />
          </svg>
        </div>
      </button>

      <button
        type="button"
        data-testid="logout-btn"
        class="w-full min-h-[44px] md:min-h-0 rounded-control border border-hairline bg-ink/[0.035] py-1.5 text-xs font-medium text-ink-secondary hover:bg-[var(--glass-item-hover)] hover:text-ink transition-colors duration-200 ease-liquid"
        @click="emit('logout')"
      >
        退出登录
      </button>
    </div>
  </div>
</template>
