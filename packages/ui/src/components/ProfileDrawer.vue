<script setup lang="ts">
import { computed, ref, watch } from 'vue';
import type {
  BotDto, ExecutionSecretDto, ExecutionTargetStatus, GroupDto, McpConnectorDto, MemoryDto,
  ModelTierStatuses, RoutineDto, SkillDto, TargetPreference,
} from '@bots/protocol';
import { useDialogFocusTrap } from '../composables/useDialogFocusTrap.js';
import { formatModelTier, formatModelTierWarningSummary, resolveModelTierWarnings } from '../utils/formatModelTier.js';
import { formatRunBudgetPills } from '../utils/formatRunBudget.js';
import BotAvatar from './BotAvatar.vue';
import GroupAvatar from './GroupAvatar.vue';
import MemoryListSection from './MemoryListSection.vue';
import ProfileArchiveAction from './ProfileArchiveAction.vue';
import ProfileExportAction from './ProfileExportAction.vue';
import ProfileConnectorsSection from './ProfileConnectorsSection.vue';
import ProfileRoutinesSummary from './ProfileRoutinesSummary.vue';
import ProfileSecretsSection from './ProfileSecretsSection.vue';
import ProfileSkillsSection from './ProfileSkillsSection.vue';
import SkillPreviewModal from './SkillPreviewModal.vue';

const COLLAPSE_CHAR_LIMIT = 220;
const COLLAPSE_LINE_LIMIT = 4;

const props = withDefaults(
  defineProps<{
    bot: BotDto | null;
    group?: GroupDto | null;
    groupMembers?: readonly BotDto[];
    connectors?: readonly McpConnectorDto[];
    secrets?: readonly ExecutionSecretDto[];
    skills?: readonly SkillDto[];
    routines?: readonly RoutineDto[];
    botMemories?: readonly MemoryDto[];
    memoryError?: string | null;
    deletingMemoryIds?: Readonly<Record<string, boolean>>;
    updateBotMemory?: (memoryId: string, content: string) => Promise<boolean>;
    open: boolean;
    canSaveAsSkill?: boolean;
    executionTargetStatus: ExecutionTargetStatus;
    modelTierStatuses?: ModelTierStatuses | null;
  }>(),
  {
    group: null, groupMembers: () => [], connectors: () => [], secrets: () => [],
    skills: () => [], routines: () => [], botMemories: () => [], memoryError: null,
    deletingMemoryIds: () => ({}), canSaveAsSkill: false, modelTierStatuses: null,
  },
);

const emit = defineEmits<{
  close: [];
  editGroup: [group: GroupDto];
  selectSession: [sessionId: string];
  deleteBotMemory: [memoryId: string];
  openConnectors: [];
  openSecrets: [];
  openRoutines: [];
  publishBot: [botId: string];
  exportBot: [botId: string];
  openSkillWorkshop: [];
  archiveSession: [sessionId: string, archived: boolean];
}>();

const drawerRef = ref<HTMLElement | null>(null);
const memorySectionRef = ref<InstanceType<typeof MemoryListSection> | null>(null);
const isPromptExpanded = ref(false);
const isMemoryExpanded = ref(false);
const previewSkillId = ref<string | null>(null);

const isGroupMode = computed(() => Boolean(props.group));
const isDrawerOpen = computed(
  () => props.open && Boolean(props.group || props.bot),
);

const mountedSkills = computed(() => {
  const ids = new Set(props.bot?.skillIds ?? []);
  return props.skills.filter((s) => ids.has(s.id));
});

const activePreviewSkill = computed(
  () => mountedSkills.value.find((s) => s.id === previewSkillId.value) ?? null,
);

const isPreviewOpen = computed(() => activePreviewSkill.value !== null);
const isEditingMemory = computed(() => Boolean(memorySectionRef.value?.isEditing));

useDialogFocusTrap({
  containerRef: drawerRef,
  isOpen: isDrawerOpen,
  onClose: () => emit('close'),
  closeDisabled: isEditingMemory,
  paused: isPreviewOpen,
});

watch(
  () => [props.bot?.id, props.group?.id, props.open],
  () => {
    isPromptExpanded.value = false;
    isMemoryExpanded.value = false;
    previewSkillId.value = null;
  },
);

function isLongText(text: string): boolean {
  const trimmed = text.trim();
  if (trimmed.length > COLLAPSE_CHAR_LIMIT) return true;
  return trimmed.split('\n').length > COLLAPSE_LINE_LIMIT;
}

const isSystemPromptLong = computed(() =>
  props.bot ? isLongText(props.bot.systemPrompt) : false,
);

const isMemoryNotesLong = computed(() =>
  props.bot ? isLongText(props.bot.memoryNotes) : false,
);

const modelTierWarningText = computed(() =>
  props.bot
    ? formatModelTierWarningSummary(resolveModelTierWarnings(props.bot.modelTier, props.modelTierStatuses))
    : '',
);

const TARGET_PREF_LABELS: Record<TargetPreference, string> = {
  auto: '自动选择',
  cloud_only: '仅云端',
  prefer_desktop: '优先桌面',
};
const formatTargetPreference = (pref: TargetPreference): string => TARGET_PREF_LABELS[pref];

const mountedConnectors = computed(() => {
  const ids = new Set(props.bot?.connectorIds ?? []);
  return props.connectors.filter((c) => ids.has(c.id));
});
const mountedSecrets = computed(() => props.secrets.filter((s) => props.bot?.secretIds.includes(s.id)));

const scopedRoutines = computed(() => {
  if (props.group) {
    const groupId = props.group.id;
    return props.routines.filter(
      (r) => r.target.type === 'group' && r.target.id === groupId,
    );
  }
  if (props.bot) {
    const botId = props.bot.id;
    return props.routines.filter(
      (r) => r.target.type === 'bot' && r.target.id === botId,
    );
  }
  return [];
});

const TARGET_STATUS_DOT: Record<string, string> = {
  ready: 'bg-ok shadow-[0_0_8px_var(--ok)]',
  connected: 'bg-ok shadow-[0_0_8px_var(--ok)]',
  sleeping: 'bg-accent',
  waking: 'bg-warn animate-pulse',
  recreating: 'bg-accent animate-pulse',
  offline: 'bg-danger',
  unavailable: 'bg-danger',
};
const TARGET_STATUS_LABEL: Record<string, string> = {
  ready: '就绪',
  connected: '已连接',
  sleeping: '休眠中',
  waking: '唤醒中…',
  recreating: '重建中…',
  offline: '已离线',
  unavailable: '暂不可用',
};
const targetStatusDotClass = computed(
  () => TARGET_STATUS_DOT[props.executionTargetStatus.status] ?? 'bg-ink-muted',
);
const targetStatusLabel = computed(
  () => TARGET_STATUS_LABEL[props.executionTargetStatus.status] ?? '待启动',
);
</script>

<template>
  <!-- Mobile / Tablet Backdrop -->
  <Transition name="bots-backdrop">
    <div
      v-if="isDrawerOpen"
      data-testid="profile-drawer-backdrop"
      class="fixed inset-0 z-40 bg-black/35 backdrop-blur-xs lg:hidden"
      @click="emit('close')"
    />
  </Transition>

  <Transition name="bots-drawer-right">
    <aside
      v-if="isDrawerOpen"
      ref="drawerRef"
      role="dialog"
      aria-modal="true"
      :aria-label="isGroupMode ? '群组上下文' : 'Bot 名片'"
      tabindex="-1"
      data-testid="profile-drawer"
      class="fixed inset-y-2.5 right-2.5 z-50 w-[340px] max-w-[calc(100vw-1.25rem)] liquid-glass-strong rounded-sheet overflow-hidden flex flex-col text-ink lg:static lg:z-20 lg:my-3.5 lg:mr-3.5 lg:w-[340px] lg:shrink-0 lg:liquid-glass pt-[env(safe-area-inset-top)] lg:pt-0 focus:outline-none"
    >
    <!-- Header -->
    <div
      class="flex items-center justify-between px-4 h-14 border-b border-hairline shrink-0"
    >
      <span class="text-xs font-semibold tracking-wide text-ink-muted">
        {{ isGroupMode ? '群组上下文' : 'Bot 名片' }}
      </span>
      <button
        type="button"
        data-testid="close-profile-drawer-btn"
        :aria-label="isGroupMode ? '关闭群组上下文' : '关闭 Bot 名片'"
        class="w-11 h-11 md:w-8 md:h-8 rounded-pill inline-flex items-center justify-center text-ink-secondary hover:bg-[var(--glass-item-hover)] hover:text-ink transition-colors duration-200 ease-liquid"
        @click="emit('close')"
      >
        <svg class="w-4 h-4" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2">
          <path stroke-linecap="round" stroke-linejoin="round" d="M6 18L18 6M6 6l12 12" />
        </svg>
      </button>
    </div>

    <!-- Group Context Body -->
    <div
      v-if="props.group"
      data-testid="group-context-body"
      class="flex-1 overflow-y-auto px-4 py-5 space-y-6 pb-[max(1.25rem,env(safe-area-inset-bottom))]"
    >
      <!-- Group Identity -->
      <section class="flex items-start gap-3">
        <GroupAvatar
          :name="props.group.name"
          :members="props.groupMembers"
          size="lg"
        />
        <div class="min-w-0 flex-1 space-y-1">
          <div class="flex items-center gap-2 flex-wrap">
            <h3
              data-testid="group-drawer-name"
              class="text-sm font-semibold text-ink truncate"
            >
              {{ props.group.name }}
            </h3>
            <span class="rounded-pill bg-accent-soft px-2 py-0.5 text-[10px] font-medium text-accent">
              {{ props.groupMembers.length }} 位成员
            </span>
          </div>
          <p
            data-testid="group-drawer-description"
            class="text-xs text-ink-secondary leading-relaxed"
          >
            {{ props.group.description || '多 Bot 协作讨论组，支持 @提及 指定发言或自动路由协同。' }}
          </p>
        </div>
      </section>

      <!-- Group Routing Note -->
      <section class="space-y-2" data-testid="group-drawer-routing-note">
        <div class="text-[11px] font-medium uppercase tracking-wider text-ink-muted">
          发言路由规则
        </div>
        <div class="rounded-item border border-hairline bg-code p-3 text-xs text-ink-secondary leading-relaxed space-y-1.5">
          <p>
            <strong class="font-medium text-ink">无 @ 自动路由：</strong>未指定成员时，系统会根据问题语境自动调度最合适的成员回复。
          </p>
          <p>
            <strong class="font-medium text-ink">定向协作：</strong>点击输入框上方 <span class="font-mono text-ink">@全员</span> 或成员胶囊即可指定单人或全体接力回答。
          </p>
        </div>
      </section>

      <!-- Group Members List -->
      <section class="space-y-2" data-testid="group-drawer-members">
        <div class="text-[11px] font-medium uppercase tracking-wider text-ink-muted">
          群组成员
        </div>
        <div class="space-y-1.5">
          <button
            v-for="member in props.groupMembers"
            :key="member.id"
            type="button"
            :data-testid="`group-drawer-member-${member.id}`"
            class="w-full flex items-center gap-2.5 rounded-item border border-hairline bg-code px-3 py-2 text-left hover:bg-[var(--glass-item-hover)] transition-colors duration-150 ease-liquid"
            @click="emit('selectSession', member.id)"
          >
            <BotAvatar :bot-id="member.id" :name="member.name" size="sm" />
            <div class="min-w-0 flex-1">
              <div class="flex items-center gap-1.5">
                <span class="text-xs font-medium text-ink truncate">{{ member.name }}</span>
                <span
                  v-if="member.isDefault"
                  class="rounded-pill bg-accent-soft px-1.5 py-0.5 text-[10px] font-medium text-accent shrink-0"
                >
                  主 Bot
                </span>
              </div>
              <div class="text-[11px] text-ink-secondary truncate">
                {{ member.description || '专项 Bot' }}
              </div>
            </div>
          </button>
        </div>
      </section>

      <!-- Scoped Group Routines Summary (Read-only) -->
      <ProfileRoutinesSummary
        :routines="scopedRoutines"
        @open-routines="emit('openRoutines')"
      />

      <!-- Edit & Archive Group Actions -->
      <section class="pt-2 border-t border-hairline space-y-2">
        <button
          type="button"
          data-testid="group-drawer-save-skill-btn"
          :disabled="!props.canSaveAsSkill"
          :title="props.canSaveAsSkill ? '从当前对话提取可复用技能' : '完成至少一轮对话后即可提取技能'"
          class="w-full min-h-[44px] md:min-h-0 rounded-pill border border-hairline bg-ink/[0.035] px-4 py-2 text-xs font-medium text-ink hover:bg-[var(--glass-item-hover)] disabled:opacity-45 disabled:cursor-not-allowed transition-colors duration-200 ease-liquid"
          @click="emit('openSkillWorkshop')"
        >
          从当前对话提取技能
        </button>
        <button
          type="button"
          data-testid="group-drawer-edit-btn"
          class="w-full min-h-[44px] md:min-h-0 rounded-pill bg-accent text-accent-foreground px-4 py-2 text-xs font-medium shadow-glass-sm hover:opacity-92 transition-all duration-200 ease-liquid active:scale-[0.98]"
          @click="emit('editGroup', props.group)"
        >
          编辑群组与成员
        </button>
        <ProfileArchiveAction
          :archived="Boolean(props.group.archivedAt)"
          @toggle="emit('archiveSession', props.group.id, !Boolean(props.group.archivedAt))"
        />
      </section>
    </div>

    <!-- Single Bot Profile Body -->
    <div
      v-else-if="props.bot"
      class="flex-1 overflow-y-auto px-4 py-5 space-y-6 pb-[max(1.25rem,env(safe-area-inset-bottom))]"
    >
      <!-- Identity -->
      <section class="flex items-start gap-3">
        <div
          data-testid="profile-drawer-avatar"
          class="shrink-0"
        >
          <BotAvatar
            :bot-id="props.bot.id"
            :name="props.bot.name"
            size="lg"
          />
        </div>
        <div class="min-w-0 flex-1 space-y-1">
          <div class="flex items-center gap-2 flex-wrap">
            <h3
              data-testid="profile-drawer-name"
              class="text-sm font-semibold text-ink truncate"
            >
              {{ props.bot.name }}
            </h3>
            <span
              data-testid="profile-drawer-role"
              class="rounded-pill bg-accent-soft px-2 py-0.5 text-[10px] font-medium text-accent"
            >
              {{ props.bot.isDefault ? '主 Bot' : '专项 Bot' }}
            </span>
          </div>
          <p
            data-testid="profile-drawer-description"
            class="text-xs text-ink-secondary leading-relaxed"
          >
            {{ props.bot.description || '暂未设置简介。' }}
          </p>
        </div>
      </section>

      <!-- Capabilities -->
      <section class="space-y-2" data-testid="profile-drawer-capabilities">
        <div class="text-[11px] font-medium uppercase tracking-wider text-ink-muted">
          能力配置
        </div>
        <div class="flex flex-wrap gap-1.5">
          <span
            data-testid="capability-execution"
            class="inline-flex items-center gap-1.5 rounded-pill px-2.5 py-1 text-[11px] font-medium"
            :class="
              props.bot.executionEnabled
                ? 'bg-ok-soft text-ok-foreground'
                : 'bg-ink/[0.05] text-ink-secondary'
            "
          >
            远程执行：{{ props.bot.executionEnabled ? '开启' : '关闭' }}
          </span>
          <span
            data-testid="capability-web-search"
            class="inline-flex items-center gap-1.5 rounded-pill px-2.5 py-1 text-[11px] font-medium"
            :class="
              props.bot.webSearchEnabled
                ? 'bg-accent-soft text-accent'
                : 'bg-ink/[0.05] text-ink-secondary'
            "
          >
            联网搜索：{{ props.bot.webSearchEnabled ? '开启' : '关闭' }}
          </span>
          <span
            data-testid="capability-target-preference"
            class="inline-flex items-center gap-1.5 rounded-pill border border-hairline bg-ink/[0.03] px-2.5 py-1 text-[11px] font-medium text-ink-secondary"
          >
            运行环境：{{ formatTargetPreference(props.bot.targetPreference) }}
          </span>
          <span
            data-testid="capability-model-tier"
            :title="modelTierWarningText || undefined"
            class="inline-flex items-center gap-1.5 rounded-pill border px-2.5 py-1 text-[11px] font-medium"
            :class="modelTierWarningText ? 'border-warn/30 bg-warn-soft text-warn-foreground' : 'border-hairline bg-ink/[0.03] text-ink-secondary'"
          >
            模型档位：{{ formatModelTier(props.bot.modelTier) }}
          </span>
          <span
            v-for="pill in formatRunBudgetPills(props.bot)"
            :key="pill.key"
            :data-testid="`capability-${pill.key}`"
            class="inline-flex items-center gap-1.5 rounded-pill border border-hairline bg-ink/[0.03] px-2.5 py-1 text-[11px] font-medium text-ink-secondary"
          >
            {{ pill.label }}
          </span>
        </div>
        <p
          v-if="modelTierWarningText"
          data-testid="capability-model-tier-warning"
          class="rounded-control border border-warn/30 bg-warn-soft px-2.5 py-1.5 text-[11px] text-warn-foreground leading-relaxed"
        >
          {{ modelTierWarningText }}
        </p>
      </section>

      <!-- Execution Target Status Slot -->
      <section class="space-y-2">
        <div class="text-[11px] font-medium uppercase tracking-wider text-ink-muted">
          执行环境
        </div>
        <div
          data-testid="profile-drawer-execution-target"
          class="rounded-item border border-hairline bg-code p-3 flex items-center justify-between gap-2"
        >
          <span class="text-xs font-medium text-ink truncate">
            {{ props.executionTargetStatus.label }}
          </span>
          <span class="inline-flex items-center gap-1.5 shrink-0 text-[11px] text-ink-secondary">
            <span
              data-testid="profile-drawer-target-dot"
              class="w-2 h-2 rounded-pill"
              :class="targetStatusDotClass"
            />
            <span data-testid="profile-drawer-target-status">{{ targetStatusLabel }}</span>
          </span>
        </div>
      </section>

      <!-- Mounted External MCP Connectors (Read-only) -->
      <ProfileConnectorsSection
        :mounted-connectors="mountedConnectors"
        :total-count="props.connectors.length"
        @open-connectors="emit('openConnectors')"
      />

      <ProfileSecretsSection :mounted-secrets="mountedSecrets" :total-count="props.secrets.length" @open-secrets="emit('openSecrets')" />

      <!-- Mounted Reusable Skills (Read-only, click to preview Markdown) -->
      <ProfileSkillsSection
        :skills="mountedSkills"
        :can-save-as-skill="props.canSaveAsSkill"
        @preview-skill="(id) => (previewSkillId = id)"
        @open-skill-workshop="emit('openSkillWorkshop')"
      />

      <!-- Scoped Bot Routines Summary (Read-only) -->
      <ProfileRoutinesSummary
        :routines="scopedRoutines"
        @open-routines="emit('openRoutines')"
      />

      <!-- Persona / System Prompt (Progressive Disclosure) -->
      <section class="space-y-2">
        <div class="flex items-center justify-between gap-2">
          <div class="text-[11px] font-medium uppercase tracking-wider text-ink-muted">
            角色指令
          </div>
          <button
            v-if="isSystemPromptLong"
            type="button"
            data-testid="toggle-system-prompt-btn"
            :aria-expanded="isPromptExpanded ? 'true' : 'false'"
            class="text-[11px] font-medium text-accent hover:underline"
            @click="isPromptExpanded = !isPromptExpanded"
          >
            {{ isPromptExpanded ? '收起' : '展开全部' }}
          </button>
        </div>
        <div
          data-testid="profile-drawer-system-prompt"
          class="rounded-item border border-hairline bg-code p-3 text-xs text-ink-secondary leading-relaxed whitespace-pre-wrap"
          :class="isSystemPromptLong && !isPromptExpanded ? 'line-clamp-4' : ''"
        >
          {{ props.bot.systemPrompt }}
        </div>
      </section>

      <!-- Bot Memory (Private to this Bot) -->
      <MemoryListSection
        :key="props.bot.id"
        ref="memorySectionRef"
        title="Bot 记忆"
        empty-text="暂无专属记忆，可在对话中让该 Bot 记住项目约定或偏好。"
        :memories="props.botMemories"
        :deleting-ids="props.deletingMemoryIds"
        :update-memory="props.updateBotMemory"
        :error="props.memoryError"
        test-id-prefix="bot-memory"
        @delete-memory="(id) => emit('deleteBotMemory', id)"
      />

      <!-- Legacy Memory Notes (Shown when populated or before structured memories exist) -->
      <section
        v-if="props.bot.memoryNotes.trim() || props.botMemories.length === 0"
        class="space-y-2"
      >
        <div class="flex items-center justify-between gap-2">
          <div class="text-[11px] font-medium uppercase tracking-wider text-ink-muted">
            记忆笔记
          </div>
          <button
            v-if="isMemoryNotesLong"
            type="button"
            data-testid="toggle-memory-notes-btn"
            :aria-expanded="isMemoryExpanded ? 'true' : 'false'"
            class="text-[11px] font-medium text-accent hover:underline"
            @click="isMemoryExpanded = !isMemoryExpanded"
          >
            {{ isMemoryExpanded ? '收起' : '展开全部' }}
          </button>
        </div>
        <div
          data-testid="profile-drawer-memory-notes"
          class="rounded-item border border-hairline bg-code p-3 text-xs leading-relaxed whitespace-pre-wrap"
          :class="[
            props.bot.memoryNotes.trim() ? 'text-ink-secondary' : 'text-ink-muted italic',
            isMemoryNotesLong && !isMemoryExpanded ? 'line-clamp-4' : '',
          ]"
        >
          {{
            props.bot.memoryNotes.trim()
              ? props.bot.memoryNotes
              : '暂无记忆笔记，可在对话中让 Bot 记住你的偏好。'
          }}
        </div>
      </section>

      <!-- Publish & Archive Bot Actions -->
      <section class="pt-2 border-t border-hairline space-y-2">
        <button
          type="button"
          data-testid="publish-listing-btn"
          class="w-full min-h-[44px] md:min-h-0 rounded-pill border border-hairline bg-ink/[0.035] px-4 py-2 text-xs font-medium text-ink hover:bg-[var(--glass-item-hover)] transition-colors duration-200 ease-liquid"
          @click="emit('publishBot', props.bot.id)"
        >
          发布为模板
        </button>
        <ProfileExportAction
          :archived="Boolean(props.bot.archivedAt)"
          @export="emit('exportBot', props.bot.id)"
        />
        <ProfileArchiveAction
          v-if="!props.bot.isDefault"
          :archived="Boolean(props.bot.archivedAt)"
          @toggle="emit('archiveSession', props.bot.id, !Boolean(props.bot.archivedAt))"
        />
      </section>
    </div>
    </aside>
  </Transition>

  <SkillPreviewModal
    :skill="activePreviewSkill"
    @close="previewSkillId = null"
  />
</template>
