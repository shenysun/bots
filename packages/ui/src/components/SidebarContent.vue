<script setup lang="ts">
import { computed, onBeforeUnmount, ref, watch } from 'vue';
import type {
  ArtifactSummaryDto,
  BotDto,
  GroupDto,
  SessionSearchHitDto,
  SessionsSearchResult,
  UserDto,
} from '@bots/protocol';
import type { WsConnectionStatus } from '@bots/client-core';
import SidebarFooter from './SidebarFooter.vue';
import SidebarSearchHits from './SidebarSearchHits.vue';
import SidebarSessionRow, { type SidebarSessionItem } from './SidebarSessionRow.vue';
import SidebarSpacesSection from './SidebarSpacesSection.vue';
import type { BotVisualState } from '../utils/botVisualState.js';

const props = withDefaults(
  defineProps<{
    user: UserDto;
    bots: BotDto[];
    groups?: GroupDto[];
    artifacts?: ArtifactSummaryDto[];
    selectedSessionId: string | null;
    activeSpaceId?: string | null;
    isGalleryOpen?: boolean;
    wsStatus: WsConnectionStatus;
    botStates?: Readonly<Record<string, BotVisualState>>;
    activeBotIdBySessionId?: Readonly<Record<string, string | undefined>>;
    connectorCount?: number;
    routineCount?: number;
    attentionCount?: number;
    showCloseButton?: boolean;
    searchSessions?: (query: string) => Promise<SessionsSearchResult>;
  }>(),
  {
    groups: () => [],
    artifacts: () => [],
    activeSpaceId: null,
    isGalleryOpen: false,
    connectorCount: 0,
    routineCount: 0,
    attentionCount: 0,
  },
);

const emit = defineEmits<{
  selectSession: [sessionId: string];
  selectSearchHit: [payload: { sessionId: string; messageId: string }];
  selectSpace: [artifactId: string];
  openArtifactGallery: [];
  createGroup: [];
  editGroup: [group: GroupDto];
  archiveSession: [sessionId: string, archived: boolean];
  openMarketplace: [];
  openConnectors: [];
  openRoutines: [];
  openActivity: [];
  openSettings: [];
  logout: [];
  closeDrawer: [];
}>();

type FilterTab = 'all' | 'groups' | 'archived';

const SEARCH_DEBOUNCE_MS = 250;

const searchQuery = ref('');
const activeFilter = ref<FilterTab>('all');
const messageHits = ref<SessionSearchHitDto[]>([]);
const isSearchingMessages = ref(false);
const searchTruncated = ref(false);
const searchError = ref<string | null>(null);

let searchTimer: ReturnType<typeof setTimeout> | null = null;
let searchRequestSeq = 0;

function clearSearchTimer(): void {
  if (searchTimer !== null) {
    clearTimeout(searchTimer);
    searchTimer = null;
  }
}

function resetMessageSearch(): void {
  clearSearchTimer();
  searchRequestSeq += 1;
  messageHits.value = [];
  isSearchingMessages.value = false;
  searchTruncated.value = false;
  searchError.value = null;
}

watch(searchQuery, (raw) => {
  const trimmed = raw.trim();
  if (!trimmed || !props.searchSessions) {
    resetMessageSearch();
    return;
  }
  clearSearchTimer();
  searchRequestSeq += 1;
  const seq = searchRequestSeq;
  isSearchingMessages.value = true;
  searchError.value = null;

  const runSearch = props.searchSessions;
  searchTimer = setTimeout(() => {
    searchTimer = null;
    void runSearch(trimmed)
      .then((res) => {
        if (seq !== searchRequestSeq) return;
        messageHits.value = res.results;
        searchTruncated.value = res.truncated;
        isSearchingMessages.value = false;
      })
      .catch((err) => {
        if (seq !== searchRequestSeq) return;
        messageHits.value = [];
        searchTruncated.value = false;
        searchError.value =
          err instanceof Error && err.message ? err.message : '搜索消息失败';
        isSearchingMessages.value = false;
      });
  }, SEARCH_DEBOUNCE_MS);
});

onBeforeUnmount(() => {
  clearSearchTimer();
  searchRequestSeq += 1;
});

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

const activeBots = computed(() => props.bots.filter((bot) => !bot.archivedAt));
const archivedBots = computed(() => props.bots.filter((bot) => Boolean(bot.archivedAt)));
const activeGroups = computed(() => props.groups.filter((group) => !group.archivedAt));
const archivedGroups = computed(() => props.groups.filter((group) => Boolean(group.archivedAt)));
const archivedCount = computed(() => archivedBots.value.length + archivedGroups.value.length);

watch(
  () => activeGroups.value.length,
  (count) => {
    if (count === 0 && activeFilter.value === 'groups') {
      activeFilter.value = 'all';
    }
  },
);

const showFilterStrip = computed(
  () => activeGroups.value.length > 0 || archivedCount.value > 0 || activeFilter.value === 'archived',
);

const filteredSessions = computed<SidebarSessionItem[]>(() => {
  const q = normalizedQuery.value;
  const items: SidebarSessionItem[] = [];
  const botsPool = q
    ? props.bots
    : activeFilter.value === 'archived'
      ? archivedBots.value
      : activeFilter.value === 'all'
        ? activeBots.value
        : [];
  const groupsPool = q
    ? props.groups
    : activeFilter.value === 'archived'
      ? archivedGroups.value
      : activeGroups.value;

  for (const bot of botsPool) {
    if (
      !q ||
      bot.name.toLowerCase().includes(q) ||
      bot.description.toLowerCase().includes(q)
    ) {
      items.push({ kind: 'bot', id: bot.id, bot });
    }
  }

  for (const group of groupsPool) {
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

const showMessageHitsSection = computed(
  () =>
    normalizedQuery.value.length > 0 &&
    Boolean(props.searchSessions) &&
    (isSearchingMessages.value ||
      messageHits.value.length > 0 ||
      Boolean(searchError.value)),
);

const hasActiveFilter = computed(
  () => normalizedQuery.value.length > 0 || activeFilter.value !== 'all',
);

function resetFilters(): void {
  searchQuery.value = '';
  activeFilter.value = 'all';
}

function handleSelectHit(hit: SessionSearchHitDto): void {
  emit('selectSearchHit', {
    sessionId: hit.sessionId,
    messageId: hit.messageId,
  });
}

function sessionStateOf(sessionId: string): BotVisualState {
  return props.botStates?.[sessionId] ?? 'idle';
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
          placeholder="搜索会话或消息…"
          aria-label="搜索会话或消息"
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

      <div v-if="showFilterStrip" class="flex items-center gap-1.5 px-0.5 flex-wrap">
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
          v-if="activeGroups.length > 0"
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
          <span class="text-[10px] opacity-75">{{ activeGroups.length }}</span>
        </button>
        <button
          v-if="archivedCount > 0 || activeFilter === 'archived'"
          type="button"
          data-testid="filter-archived-btn"
          class="rounded-pill px-2.5 py-1 text-[11px] font-medium transition-colors duration-150 ease-liquid inline-flex items-center gap-1"
          :class="
            activeFilter === 'archived'
              ? 'bg-[image:var(--glass-item-active)] text-ink shadow-glass-sm ring-1 ring-inset ring-white/40 dark:ring-white/10'
              : 'text-ink-secondary hover:bg-[var(--glass-item-hover)] hover:text-ink'
          "
          @click="activeFilter = 'archived'"
        >
          <span>已归档</span>
          <span class="text-[10px] opacity-75">{{ archivedCount }}</span>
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
      <section
        v-if="filteredSessions.length > 0 || !showMessageHitsSection"
        class="space-y-1.5"
      >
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
          <SidebarSessionRow
            v-for="item in filteredSessions"
            :key="item.id"
            :item="item"
            :selected="
              !props.activeSpaceId &&
              !props.isGalleryOpen &&
              item.id === props.selectedSessionId
            "
            :visual-state="sessionStateOf(item.id)"
            :active-bot-id="
              item.kind === 'group'
                ? (props.activeBotIdBySessionId?.[item.id] ?? null)
                : null
            "
            :show-archived-badge="normalizedQuery.length > 0"
            @select="(id) => emit('selectSession', id)"
            @edit-group="(g) => emit('editGroup', g)"
            @toggle-archive="(id, archived) => emit('archiveSession', id, archived)"
          />
        </div>
      </section>

      <SidebarSearchHits
        v-if="showMessageHitsSection"
        :hits="messageHits"
        :loading="isSearchingMessages"
        :truncated="searchTruncated"
        :error="searchError"
        @select-hit="handleSelectHit"
      />
    </div>

    <SidebarFooter
      :user="props.user"
      :ws-status="props.wsStatus"
      :artifact-count="props.artifacts.length"
      :is-gallery-open="props.isGalleryOpen"
      :connector-count="props.connectorCount"
      :routine-count="props.routineCount"
      :attention-count="props.attentionCount"
      @open-artifact-gallery="emit('openArtifactGallery')"
      @open-marketplace="emit('openMarketplace')"
      @open-routines="emit('openRoutines')"
      @open-activity="emit('openActivity')"
      @open-connectors="emit('openConnectors')"
      @open-settings="emit('openSettings')"
      @logout="emit('logout')"
    />
  </div>
</template>
