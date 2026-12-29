<script setup lang="ts">
import type {
  ImportPreviewResult,
  ImportRoutineDisabledReason,
} from '@bots/protocol';
import ImportBundleChecklist from './ImportBundleChecklist.vue';

const props = defineProps<{
  preview: ImportPreviewResult;
}>();

const DISABLED_REASON_LABELS: Record<ImportRoutineDisabledReason, string> = {
  new_routine: '新建默认停用',
  past_once: '一次性时间已过期，已停用',
  schedule_to_webhook: '切换为 Webhook，需轮换密钥后启用',
};
</script>

<template>
  <section data-testid="import-diff-summary" class="space-y-3.5">
    <div
      data-testid="import-diff-counts"
      class="grid grid-cols-2 sm:grid-cols-4 gap-2 text-xs"
    >
      <div class="rounded-item border border-hairline bg-code px-3 py-2">
        <div class="text-[11px] text-ink-muted">Bot</div>
        <div class="font-semibold text-ink">
          +{{ props.preview.counts.botsCreated }} / 更新 {{ props.preview.counts.botsUpdated }}
        </div>
      </div>
      <div class="rounded-item border border-hairline bg-code px-3 py-2">
        <div class="text-[11px] text-ink-muted">技能</div>
        <div class="font-semibold text-ink">
          +{{ props.preview.counts.skillsCreated }} / 更新 {{ props.preview.counts.skillsUpdated }}
        </div>
      </div>
      <div class="rounded-item border border-hairline bg-code px-3 py-2">
        <div class="text-[11px] text-ink-muted">群组</div>
        <div class="font-semibold text-ink">
          +{{ props.preview.counts.groupsCreated }} / 更新 {{ props.preview.counts.groupsUpdated }}
        </div>
      </div>
      <div class="rounded-item border border-hairline bg-code px-3 py-2">
        <div class="text-[11px] text-ink-muted">例行任务</div>
        <div class="font-semibold text-ink">
          +{{ props.preview.counts.routinesCreated }} / 更新 {{ props.preview.counts.routinesUpdated }}
        </div>
      </div>
    </div>

    <!-- Bots diff -->
    <div v-if="props.preview.bots.length > 0" data-testid="import-diff-bots" class="space-y-1.5">
      <div class="text-[11px] font-medium uppercase tracking-wider text-ink-muted">
        Bot 变更明细
      </div>
      <div
        v-for="bot in props.preview.bots"
        :key="bot.bundleKey"
        class="rounded-item border border-hairline bg-code px-3 py-2 text-xs space-y-1"
      >
        <div class="flex items-center gap-1.5 flex-wrap">
          <span
            class="rounded-pill px-2 py-0.5 text-[10px] font-medium"
            :class="bot.action === 'create' ? 'bg-ok-soft text-ok-foreground' : 'bg-accent-soft text-accent'"
          >
            {{ bot.action === 'create' ? '新建' : '更新' }}
          </span>
          <span class="font-medium text-ink">
            {{ bot.renamed ? `${bot.sourceName} → ${bot.targetName}` : bot.targetName }}
          </span>
          <span
            v-if="bot.ambiguousFallback"
            class="rounded-pill bg-warn-soft px-2 py-0.5 text-[10px] font-medium text-warn-foreground"
          >
            重名歧义 · 降级新建
          </span>
        </div>
        <div v-if="bot.addedSkills.length > 0" class="text-[11px] text-ok-foreground">
          挂载技能：+{{ bot.addedSkills.join(', ') }}
        </div>
        <div
          v-if="bot.unmountedSkills.length > 0"
          data-testid="import-bot-unmounted-skills"
          class="text-[11px] text-warn-foreground font-medium"
        >
          将卸载既有技能：{{ bot.unmountedSkills.join(', ') }}
        </div>
        <div
          v-if="bot.preservedConnectorsCount > 0 || bot.preservedSecretsCount > 0"
          class="text-[11px] text-ink-muted"
        >
          保留原有挂载：{{ bot.preservedConnectorsCount }} 个连接器 · {{ bot.preservedSecretsCount }} 个密钥
        </div>
      </div>
    </div>

    <!-- Skills diff -->
    <div v-if="props.preview.skills.length > 0" data-testid="import-diff-skills" class="space-y-1.5">
      <div class="text-[11px] font-medium uppercase tracking-wider text-ink-muted">
        技能变更明细
      </div>
      <div
        v-for="skill in props.preview.skills"
        :key="`${skill.sourceSlug}-${skill.targetSlug}`"
        class="rounded-item border border-hairline bg-code px-3 py-2 text-xs flex items-center gap-2 flex-wrap"
      >
        <span
          class="rounded-pill px-2 py-0.5 text-[10px] font-medium"
          :class="skill.action === 'create' ? 'bg-ok-soft text-ok-foreground' : 'bg-accent-soft text-accent'"
        >
          {{ skill.action === 'create' ? '新建' : '更新' }}
        </span>
        <span class="font-medium text-ink">{{ skill.name }}</span>
        <span class="font-mono text-[10px] text-ink-muted">
          {{ skill.renamed ? `${skill.sourceSlug} → ${skill.targetSlug}` : skill.targetSlug }}
        </span>
      </div>
    </div>

    <!-- Groups diff -->
    <div v-if="props.preview.groups.length > 0" data-testid="import-diff-groups" class="space-y-1.5">
      <div class="text-[11px] font-medium uppercase tracking-wider text-ink-muted">
        群组变更明细
      </div>
      <div
        v-for="group in props.preview.groups"
        :key="group.bundleKey"
        class="rounded-item border border-hairline bg-code px-3 py-2 text-xs space-y-1"
      >
        <div class="flex items-center gap-1.5 flex-wrap">
          <span
            class="rounded-pill px-2 py-0.5 text-[10px] font-medium"
            :class="group.action === 'create' ? 'bg-ok-soft text-ok-foreground' : 'bg-accent-soft text-accent'"
          >
            {{ group.action === 'create' ? '新建' : '更新' }}
          </span>
          <span class="font-medium text-ink">
            {{ group.renamed ? `${group.sourceName} → ${group.targetName}` : group.targetName }}
          </span>
          <span
            v-if="group.ambiguousFallback"
            class="rounded-pill bg-warn-soft px-2 py-0.5 text-[10px] font-medium text-warn-foreground"
          >
            重名歧义 · 降级新建
          </span>
        </div>
        <div
          v-if="group.addedMembers.length > 0 || group.removedMembers.length > 0"
          data-testid="import-group-member-diff"
          class="text-[11px] space-y-0.5"
        >
          <div v-if="group.addedMembers.length > 0" class="text-ok-foreground">
            新增成员：+{{ group.addedMembers.join('、') }}
          </div>
          <div v-if="group.removedMembers.length > 0" class="text-warn-foreground">
            移除成员：-{{ group.removedMembers.join('、') }}
          </div>
        </div>
      </div>
    </div>

    <!-- Routines diff -->
    <div v-if="props.preview.routines.length > 0" data-testid="import-diff-routines" class="space-y-1.5">
      <div class="text-[11px] font-medium uppercase tracking-wider text-ink-muted">
        例行任务变更明细
      </div>
      <div
        v-for="(routine, idx) in props.preview.routines"
        :key="`${routine.name}-${idx}`"
        class="rounded-item border border-hairline bg-code px-3 py-2 text-xs space-y-1"
      >
        <div class="flex items-center gap-1.5 flex-wrap">
          <span
            class="rounded-pill px-2 py-0.5 text-[10px] font-medium"
            :class="routine.action === 'create' ? 'bg-ok-soft text-ok-foreground' : 'bg-accent-soft text-accent'"
          >
            {{ routine.action === 'create' ? '新建' : '更新' }}
          </span>
          <span class="font-medium text-ink">{{ routine.name }}</span>
          <span class="text-[11px] text-ink-muted">
            → {{ routine.targetName }} ({{ routine.triggerKind }})
          </span>
          <span
            v-if="!routine.resultingEnabled"
            class="rounded-pill bg-warn-soft px-2 py-0.5 text-[10px] font-medium text-warn-foreground"
          >
            {{
              routine.disabledReason
                ? DISABLED_REASON_LABELS[routine.disabledReason]
                : '已停用'
            }}
          </span>
        </div>
      </div>
    </div>

    <!-- Dependency checklist preview -->
    <ImportBundleChecklist
      v-if="
        props.preview.connectors.length > 0 ||
        props.preview.secrets.length > 0 ||
        props.preview.webhookChecklist.length > 0
      "
      :connectors="props.preview.connectors"
      :secrets="props.preview.secrets"
      :webhook-checklist="props.preview.webhookChecklist"
      test-id-prefix="import-preview-checklist"
    />
  </section>
</template>
