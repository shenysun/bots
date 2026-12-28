<script setup lang="ts">
import type { BotDto, GroupDto } from '@bots/protocol';
import { useTheme } from '../composables/useTheme.js';
import {
  formatBotStateLabel,
  type BotVisualState,
} from '../utils/botVisualState.js';
import BotAvatar from './BotAvatar.vue';
import GroupAvatar from './GroupAvatar.vue';

const props = defineProps<{
  activeBot: BotDto | null;
  activeGroup: GroupDto | null;
  activeGroupMembers: readonly BotDto[];
  activeRunBotId: string | null;
  activeSessionVisualState: BotVisualState;
  isDesktopSidebarCollapsed: boolean;
  isContextDrawerOpen?: boolean;
  attentionCount?: number;
  canSaveAsSkill?: boolean;
}>();

const emit = defineEmits<{
  toggleMobileDrawer: [];
  toggleDesktopSidebar: [];
  openPresence: [];
  openActivity: [];
  openSkillWorkshop: [];
}>();

const { resolvedTheme, toggleTheme } = useTheme();
</script>

<template>
  <!-- Mobile Floating Top Bar -->
  <header
    class="md:hidden grid grid-cols-[auto_1fr_auto] items-center gap-2 px-3 pt-[max(0.75rem,env(safe-area-inset-top))] pb-2.5 shrink-0"
  >
    <button
      type="button"
      data-testid="mobile-drawer-toggle"
      aria-label="打开导航栏"
      class="liquid-glass-pill w-11 h-11 rounded-pill inline-flex items-center justify-center text-ink-secondary hover:text-ink transition-transform active:scale-95"
      @click="emit('toggleMobileDrawer')"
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
          d="M4 6h16M4 12h16M4 18h16"
        />
      </svg>
    </button>

    <div class="flex justify-center min-w-0">
      <button
        type="button"
        data-testid="mobile-open-profile-drawer-btn"
        :aria-expanded="props.isContextDrawerOpen ? 'true' : 'false'"
        :aria-label="
          props.activeGroup
            ? `查看 ${props.activeGroup.name} 群组上下文`
            : props.activeBot
              ? `查看 ${props.activeBot.name} 名片`
              : '查看会话详情'
        "
        class="liquid-glass-strong liquid-interactive min-h-[44px] max-w-full inline-flex items-center gap-2 px-3 py-1.5 rounded-pill text-xs font-medium text-ink transition-transform active:scale-[0.98]"
        @click="emit('openPresence')"
      >
        <GroupAvatar
          v-if="props.activeGroup"
          :name="props.activeGroup.name"
          :members="props.activeGroupMembers"
          :active-bot-id="props.activeRunBotId"
          :state="props.activeSessionVisualState"
          size="xs"
        />
        <BotAvatar
          v-else-if="props.activeBot"
          :bot-id="props.activeBot.id"
          :name="props.activeBot.name"
          :state="props.activeSessionVisualState"
          size="xs"
        />
        <span class="truncate">
          {{ props.activeGroup?.name ?? props.activeBot?.name ?? 'Bots' }}
        </span>
        <svg
          class="w-3.5 h-3.5 text-ink-muted shrink-0 transition-transform duration-200 ease-liquid"
          :class="props.isContextDrawerOpen ? 'rotate-180 text-ink' : ''"
          viewBox="0 0 24 24"
          fill="none"
          stroke="currentColor"
          stroke-width="2"
          aria-hidden="true"
        >
          <path stroke-linecap="round" stroke-linejoin="round" d="m6 9 6 6 6-6" />
        </svg>
      </button>
    </div>

    <button
      type="button"
      aria-label="切换明暗主题"
      class="liquid-glass-pill w-11 h-11 rounded-pill inline-flex items-center justify-center text-ink-secondary hover:text-ink transition-transform active:scale-95"
      @click="toggleTheme"
    >
      <svg
        v-if="resolvedTheme === 'dark'"
        class="w-4 h-4"
        viewBox="0 0 24 24"
        fill="none"
        stroke="currentColor"
        stroke-width="1.9"
      >
        <circle cx="12" cy="12" r="4" />
        <path
          stroke-linecap="round"
          d="M12 2v2m0 16v2M4.93 4.93l1.41 1.41m11.32 11.32 1.41 1.41M2 12h2m16 0h2M4.93 19.07l1.41-1.41m11.32-11.32 1.41-1.41"
        />
      </svg>
      <svg
        v-else
        class="w-4 h-4"
        viewBox="0 0 24 24"
        fill="none"
        stroke="currentColor"
        stroke-width="1.9"
      >
        <path
          stroke-linecap="round"
          stroke-linejoin="round"
          d="M21 12.79A9 9 0 1 1 11.21 3 7 7 0 0 0 21 12.79Z"
        />
      </svg>
    </button>
  </header>

  <!-- Desktop Symmetric 3-Column Floating Header (Presence Island) -->
  <header
    class="hidden md:grid grid-cols-[1fr_auto_1fr] items-center gap-3 px-5 pt-3.5 pb-2 shrink-0"
  >
    <div class="flex items-center justify-start">
      <button
        type="button"
        data-testid="desktop-sidebar-toggle"
        :aria-label="
          props.isDesktopSidebarCollapsed ? '展开侧边栏' : '收起侧边栏'
        "
        :title="props.isDesktopSidebarCollapsed ? '展开侧边栏' : '收起侧边栏'"
        class="liquid-glass-pill liquid-interactive w-9 h-9 rounded-pill inline-flex items-center justify-center text-ink-secondary hover:text-ink transition-transform duration-200 ease-liquid active:scale-95"
        @click="emit('toggleDesktopSidebar')"
      >
        <svg
          class="w-4 h-4"
          viewBox="0 0 24 24"
          fill="none"
          stroke="currentColor"
          stroke-width="1.8"
        >
          <rect x="3" y="4" width="18" height="16" rx="3" />
          <path stroke-linecap="round" d="M9 4v16" />
        </svg>
      </button>
    </div>

    <!-- Center Presence Island -->
    <div class="flex items-center justify-center min-w-0">
      <button
        type="button"
        data-testid="open-profile-drawer-btn"
        :aria-expanded="props.isContextDrawerOpen ? 'true' : 'false'"
        :title="props.activeGroup ? '查看群组上下文与成员' : '查看 Bot 名片与运行状态'"
        class="liquid-glass-strong liquid-interactive inline-flex items-center gap-2.5 max-w-[460px] pl-2 pr-3.5 py-1.5 rounded-pill text-left transition-transform duration-200 ease-liquid active:scale-[0.985]"
        @click="emit('openPresence')"
      >
        <GroupAvatar
          v-if="props.activeGroup"
          :name="props.activeGroup.name"
          :members="props.activeGroupMembers"
          :active-bot-id="props.activeRunBotId"
          :state="props.activeSessionVisualState"
          size="sm"
        />
        <BotAvatar
          v-else-if="props.activeBot"
          :bot-id="props.activeBot.id"
          :name="props.activeBot.name"
          :state="props.activeSessionVisualState"
          size="sm"
        />
        <div class="flex items-center gap-2 min-w-0">
          <span class="text-sm font-semibold text-ink truncate">
            {{ props.activeGroup?.name ?? props.activeBot?.name ?? 'Bots' }}
          </span>
          <span
            v-if="props.activeGroup"
            class="rounded-pill bg-ink/[0.06] px-2 py-0.5 text-[10px] font-medium text-ink-secondary shrink-0"
          >
            {{ props.activeGroupMembers.length }} 位成员
          </span>
          <span
            v-else-if="props.activeBot?.isDefault"
            class="rounded-pill bg-accent-soft px-2 py-0.5 text-[10px] font-medium text-accent shrink-0"
          >
            主 Bot
          </span>
          <Transition name="bots-status" mode="out-in">
            <span
              :key="props.activeSessionVisualState"
              data-testid="topbar-session-state"
              class="text-xs truncate"
              :class="
                props.activeSessionVisualState === 'done'
                  ? 'text-ok-foreground font-medium'
                  : props.activeSessionVisualState === 'error'
                    ? 'text-danger-foreground font-medium'
                    : 'text-ink-muted'
              "
            >
              {{ formatBotStateLabel(props.activeSessionVisualState) }}
            </span>
          </Transition>
        </div>
        <svg
          class="w-3.5 h-3.5 text-ink-muted shrink-0 transition-transform duration-200 ease-liquid"
          :class="props.isContextDrawerOpen ? 'rotate-180 text-ink' : ''"
          viewBox="0 0 24 24"
          fill="none"
          stroke="currentColor"
          stroke-width="2"
          aria-hidden="true"
        >
          <path stroke-linecap="round" stroke-linejoin="round" d="m6 9 6 6 6-6" />
        </svg>
      </button>
    </div>

    <!-- Right Quick Controls -->
    <div class="flex items-center justify-end gap-2">
      <button
        type="button"
        data-testid="topbar-save-skill-btn"
        :disabled="!props.canSaveAsSkill"
        :title="
          props.canSaveAsSkill
            ? '将当前对话存为可复用技能'
            : '完成至少一轮对话后即可存为技能'
        "
        class="liquid-glass-pill liquid-interactive h-9 px-3 rounded-pill inline-flex items-center gap-1.5 text-xs font-medium text-ink-secondary hover:text-ink disabled:opacity-45 disabled:pointer-events-none transition-transform duration-200 ease-liquid active:scale-95"
        @click="emit('openSkillWorkshop')"
      >
        <svg class="w-3.5 h-3.5 shrink-0" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.9" aria-hidden="true">
          <path stroke-linecap="round" stroke-linejoin="round" d="M12 3l1.9 5.3L19 10l-5.1 1.7L12 17l-1.9-5.3L5 10l5.1-1.7L12 3z" />
        </svg>
        <span>存为技能</span>
      </button>
      <button
        type="button"
        data-testid="topbar-activity-btn"
        aria-label="打开动态与待处理"
        title="待审批与例程动态"
        class="liquid-glass-pill liquid-interactive relative w-9 h-9 rounded-pill inline-flex items-center justify-center text-ink-secondary hover:text-ink transition-transform duration-200 ease-liquid active:scale-95"
        @click="emit('openActivity')"
      >
        <svg class="w-4 h-4" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.9">
          <path stroke-linecap="round" stroke-linejoin="round" d="M15 17h5l-1.4-1.4A2 2 0 0 1 18 14.2V11a6 6 0 1 0-12 0v3.2a2 2 0 0 1-.6 1.4L4 17h5m6 0a3 3 0 1 1-6 0m6 0H9" />
        </svg>
        <span
          v-if="(props.attentionCount ?? 0) > 0"
          data-testid="topbar-attention-count"
          class="absolute -top-1 -right-1 min-w-[16px] h-4 rounded-pill bg-warn px-1 text-[10px] font-semibold leading-4 text-ink text-center tabular-nums"
        >
          {{ props.attentionCount }}
        </span>
      </button>
      <button
        type="button"
        data-testid="theme-toggle-btn"
        :aria-label="
          resolvedTheme === 'dark'
            ? '切换暖玉亮色'
            : '切换暖玉暗色'
        "
        :title="resolvedTheme === 'dark' ? '切换暖玉亮色' : '切换暖玉暗色'"
        class="liquid-glass-pill liquid-interactive w-9 h-9 rounded-pill inline-flex items-center justify-center text-ink-secondary hover:text-ink transition-transform duration-200 ease-liquid active:scale-95"
        @click="toggleTheme"
      >
        <svg
          v-if="resolvedTheme === 'dark'"
          class="w-4 h-4"
          viewBox="0 0 24 24"
          fill="none"
          stroke="currentColor"
          stroke-width="1.9"
        >
          <circle cx="12" cy="12" r="4" />
          <path
            stroke-linecap="round"
            d="M12 2v2m0 16v2M4.93 4.93l1.41 1.41m11.32 11.32 1.41 1.41M2 12h2m16 0h2M4.93 19.07l1.41-1.41m11.32-11.32 1.41-1.41"
          />
        </svg>
        <svg
          v-else
          class="w-4 h-4"
          viewBox="0 0 24 24"
          fill="none"
          stroke="currentColor"
          stroke-width="1.9"
        >
          <path
            stroke-linecap="round"
            stroke-linejoin="round"
            d="M21 12.79A9 9 0 1 1 11.21 3 7 7 0 0 0 21 12.79Z"
          />
        </svg>
      </button>
    </div>
  </header>
</template>
