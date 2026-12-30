<script setup lang="ts">
import type {
  ExecutionSecretTargetScope,
  ImportConnectorChecklistItem,
  ImportSecretChecklistItem,
  ImportWebhookChecklistItem,
} from '@bots/protocol';

const props = defineProps<{
  connectors: readonly ImportConnectorChecklistItem[];
  secrets: readonly ImportSecretChecklistItem[];
  webhookChecklist: readonly ImportWebhookChecklistItem[];
  testIdPrefix?: string;
}>();

const SCOPE_LABELS: Record<ExecutionSecretTargetScope, string> = {
  both: '云端 + 桌面',
  cloud_sandbox: '仅云端',
  desktop_host: '仅桌面',
};
</script>

<template>
  <div
    :data-testid="props.testIdPrefix ?? 'import-post-checklist'"
    class="space-y-3"
  >
    <!-- Connectors -->
    <section
      v-if="props.connectors.length > 0"
      data-testid="import-checklist-connectors"
      class="space-y-1.5"
    >
      <div class="text-[11px] font-medium uppercase tracking-wider text-ink-muted">
        MCP 连接器（需人工核对与挂载 · {{ props.connectors.length }}）
      </div>
      <div class="space-y-1.5">
        <div
          v-for="item in props.connectors"
          :key="item.slug"
          class="rounded-item border border-hairline bg-code px-3 py-2 text-xs space-y-1"
        >
          <div class="flex items-center justify-between gap-2 flex-wrap">
            <div class="flex items-center gap-1.5 min-w-0">
              <span class="font-medium text-ink truncate">{{ item.name }}</span>
              <span class="font-mono text-[10px] text-ink-muted">{{ item.slug }}</span>
            </div>
            <span
              class="rounded-pill px-2 py-0.5 text-[10px] font-medium shrink-0"
              :class="
                item.status === 'existing'
                  ? 'bg-ok-soft text-ok-foreground'
                  : 'bg-warn-soft text-warn-foreground'
              "
            >
              {{ item.status === 'existing' ? '账号已存在 · 需手动挂载' : '账号缺失 · 需新建并挂载' }}
            </span>
          </div>
          <div class="text-[11px] text-ink-secondary">
            {{ item.transport }} · {{ item.authType }}
            <span v-if="item.url"> · {{ item.url }}</span>
            <span v-else> · （地址已脱敏）</span>
          </div>
          <div v-if="item.referencedByBots.length > 0" class="text-[11px] text-ink-muted">
            关联 Bot：{{ item.referencedByBots.join('、') }}
          </div>
        </div>
      </div>
    </section>

    <!-- Execution Secrets -->
    <section
      v-if="props.secrets.length > 0"
      data-testid="import-checklist-secrets"
      class="space-y-1.5"
    >
      <div class="text-[11px] font-medium uppercase tracking-wider text-ink-muted">
        执行密钥（永不自动挂载 · {{ props.secrets.length }}）
      </div>
      <div class="space-y-1.5">
        <div
          v-for="item in props.secrets"
          :key="item.name"
          class="rounded-item border border-hairline bg-code px-3 py-2 text-xs space-y-1"
        >
          <div class="flex items-center justify-between gap-2 flex-wrap">
            <span class="font-mono font-medium text-ink">{{ item.name }}</span>
            <span
              class="rounded-pill px-2 py-0.5 text-[10px] font-medium shrink-0"
              :class="
                item.status === 'existing'
                  ? 'bg-ok-soft text-ok-foreground'
                  : 'bg-warn-soft text-warn-foreground'
              "
            >
              {{ item.status === 'existing' ? '账号已存在 · 需手动挂载' : '账号缺失 · 需录入密钥值' }}
            </span>
          </div>
          <div class="text-[11px] text-ink-secondary">
            作用域：{{ SCOPE_LABELS[item.targetScope] ?? item.targetScope }}
            <span v-if="item.description"> · {{ item.description }}</span>
          </div>
          <div v-if="item.referencedByBots.length > 0" class="text-[11px] text-ink-muted">
            关联 Bot：{{ item.referencedByBots.join('、') }}
          </div>
        </div>
      </div>
    </section>

    <!-- Webhook Routines -->
    <section
      v-if="props.webhookChecklist.length > 0"
      data-testid="import-checklist-webhooks"
      class="space-y-1.5"
    >
      <div class="text-[11px] font-medium uppercase tracking-wider text-ink-muted">
        Webhook 例行任务（已默认停用 · {{ props.webhookChecklist.length }}）
      </div>
      <div class="space-y-1.5">
        <div
          v-for="(item, idx) in props.webhookChecklist"
          :key="`${item.routineName}-${idx}`"
          class="rounded-item border border-warn/25 bg-warn-soft/50 px-3 py-2 text-xs space-y-0.5"
        >
          <div class="font-medium text-warn-foreground">
            {{ item.routineName }}（目标：{{ item.targetName }}）
          </div>
          <div class="text-[11px] text-warn-foreground/90">
            {{
              item.reason === 'schedule_to_webhook'
                ? '已从定时触发切换为 Webhook，请前往「例行任务」抽屉轮换 Token 并手动启用。'
                : '新建 Webhook 例行任务默认处于停用状态，请前往「例行任务」抽屉轮换 Token 并手动启用。'
            }}
          </div>
        </div>
      </div>
    </section>

    <div
      v-if="
        props.connectors.length === 0 &&
        props.secrets.length === 0 &&
        props.webhookChecklist.length === 0
      "
      class="rounded-item border border-hairline bg-code px-3 py-2 text-xs text-ink-muted"
    >
      本次导入无需额外的连接器、执行密钥或 Webhook 后续配置。
    </div>
  </div>
</template>
