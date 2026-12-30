<script setup lang="ts">
import { ref, toRef } from 'vue';
import type { ClientState } from '@bots/client-core';
import type { GroupDto, SessionsSearchResult } from '@bots/protocol';
import { useDialogFocusTrap } from '../composables/useDialogFocusTrap.js';
import type { BotVisualState } from '../utils/botVisualState.js';
import SidebarContent from './SidebarContent.vue';

const props = defineProps<{
  state: ClientState;
  isDesktopCollapsed: boolean;
  isMobileOpen: boolean;
  activeSpaceId?: string | null;
  isGalleryOpen?: boolean;
  sessionVisualStatesById: Readonly<Record<string, BotVisualState>>;
  activeBotIdBySessionId: Readonly<Record<string, string | undefined>>;
  connectorCount: number;
  routineCount: number;
  attentionCount?: number;
  searchSessions?: (query: string) => Promise<SessionsSearchResult>;
}>();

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
  closeMobile: [];
}>();

const mobileDrawerRef = ref<HTMLElement | null>(null);

useDialogFocusTrap({
  containerRef: mobileDrawerRef,
  isOpen: toRef(props, 'isMobileOpen'),
  onClose: () => emit('closeMobile'),
});
</script>

<template>
  <!-- Desktop Floating Liquid Glass Sidebar (GPU transform-only collapse, zero reflow) -->
  <aside
    data-testid="desktop-sidebar"
    :data-collapsed="props.isDesktopCollapsed ? 'true' : 'false'"
    :inert="props.isDesktopCollapsed ? true : undefined"
    :aria-hidden="props.isDesktopCollapsed ? 'true' : undefined"
    class="hidden md:flex md:fixed md:inset-y-0 md:left-0 md:z-20 md:w-[280px] md:p-3.5 md:pr-0 flex-col will-change-transform transition-[transform,opacity] duration-300 ease-liquid"
    :class="
      props.isDesktopCollapsed
        ? '-translate-x-full opacity-0 pointer-events-none'
        : 'translate-x-0 opacity-100'
    "
  >
    <div
      class="liquid-glass rounded-sheet flex-1 min-h-0 flex flex-col overflow-hidden"
    >
      <SidebarContent
        v-if="props.state.user"
        :user="props.state.user"
        :bots="props.state.bots"
        :groups="props.state.groups"
        :artifacts="props.state.artifacts"
        :selected-session-id="props.state.selectedSessionId"
        :active-space-id="props.activeSpaceId ?? null"
        :is-gallery-open="props.isGalleryOpen ?? false"
        :ws-status="props.state.wsStatus"
        :bot-states="props.sessionVisualStatesById"
        :active-bot-id-by-session-id="props.activeBotIdBySessionId"
        :connector-count="props.connectorCount"
        :routine-count="props.routineCount"
        :attention-count="props.attentionCount ?? 0"
        :search-sessions="props.searchSessions"
        @select-session="(id) => emit('selectSession', id)"
        @select-search-hit="(p) => emit('selectSearchHit', p)"
        @select-space="(id) => emit('selectSpace', id)"
        @open-artifact-gallery="emit('openArtifactGallery')"
        @create-group="emit('createGroup')"
        @edit-group="(g) => emit('editGroup', g)"
        @archive-session="(id, archived) => emit('archiveSession', id, archived)"
        @open-marketplace="emit('openMarketplace')"
        @open-connectors="emit('openConnectors')"
        @open-routines="emit('openRoutines')"
        @open-activity="emit('openActivity')"
        @open-settings="emit('openSettings')"
        @logout="emit('logout')"
      />
    </div>
  </aside>

  <!-- Mobile Slide-Over Liquid Glass Drawer -->
  <Transition name="bots-backdrop">
    <div
      v-if="props.isMobileOpen"
      data-testid="mobile-drawer-backdrop"
      class="fixed inset-0 z-40 bg-black/35 backdrop-blur-xs md:hidden"
      @click="emit('closeMobile')"
    />
  </Transition>
  <aside
    ref="mobileDrawerRef"
    role="dialog"
    aria-modal="true"
    aria-label="导航栏"
    tabindex="-1"
    data-testid="mobile-drawer"
    :data-open="props.isMobileOpen ? 'true' : 'false'"
    :inert="!props.isMobileOpen ? true : undefined"
    :aria-hidden="!props.isMobileOpen ? 'true' : undefined"
    class="fixed inset-y-2.5 left-2.5 z-50 w-[280px] max-w-[calc(100vw-1.25rem)] liquid-glass-strong rounded-sheet overflow-hidden transform transition-[transform,visibility] duration-300 ease-liquid md:hidden pt-[env(safe-area-inset-top)] focus:outline-none"
    :class="
      props.isMobileOpen
        ? 'translate-x-0 visible'
        : '-translate-x-[calc(100%+1.5rem)] invisible pointer-events-none'
    "
  >
    <SidebarContent
      v-if="props.state.user"
      :user="props.state.user"
      :bots="props.state.bots"
      :groups="props.state.groups"
      :artifacts="props.state.artifacts"
      :selected-session-id="props.state.selectedSessionId"
      :active-space-id="props.activeSpaceId ?? null"
      :is-gallery-open="props.isGalleryOpen ?? false"
      :ws-status="props.state.wsStatus"
      :bot-states="props.sessionVisualStatesById"
      :active-bot-id-by-session-id="props.activeBotIdBySessionId"
      :connector-count="props.connectorCount"
      :routine-count="props.routineCount"
      :attention-count="props.attentionCount ?? 0"
      :show-close-button="true"
      :search-sessions="props.searchSessions"
      @select-session="(id) => emit('selectSession', id)"
      @select-search-hit="(p) => emit('selectSearchHit', p)"
      @select-space="(id) => emit('selectSpace', id)"
      @open-artifact-gallery="emit('openArtifactGallery')"
      @create-group="emit('createGroup')"
      @edit-group="(g) => emit('editGroup', g)"
      @archive-session="(id, archived) => emit('archiveSession', id, archived)"
      @open-marketplace="emit('openMarketplace')"
      @open-connectors="emit('openConnectors')"
      @open-routines="emit('openRoutines')"
      @open-activity="emit('openActivity')"
      @open-settings="emit('openSettings')"
      @logout="emit('logout')"
      @close-drawer="emit('closeMobile')"
    />
  </aside>
</template>
