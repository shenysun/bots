<script setup lang="ts">
import { computed } from 'vue';
import type { BotDto, ConnectorsTestResult, McpConnectorDto } from '@bots/protocol';
import {
  resolveBotsMountingConnector,
  resolveConnectorRuntimeState,
} from '../utils/connectorRuntimeState.js';

const props = withDefaults(
  defineProps<{
    connector: McpConnectorDto;
    bots?: readonly BotDto[];
    busyBotIds?: Readonly<Record<string, boolean>>;
    canTest: boolean;
    isTesting: boolean;
    testResult?: ConnectorsTestResult;
    toolsExpanded: boolean;
    confirmingDelete: boolean;
    canStartOAuth: boolean;
    canRevokeOAuth: boolean;
  }>(),
  {
    bots: () => [],
    busyBotIds: () => ({}),
    testResult: undefined,
  },
);

const emit = defineEmits<{
  test: [];
  edit: [];
  toggleEnabled: [];
  requestDelete: [];
  cancelDelete: [];
  confirmDelete: [];
  reauthorize: [];
  revokeOAuth: [];
  toggleTools: [];
  toggleBotMount: [botId: string];
}>();

const runtimeState = computed(() =>
  resolveConnectorRuntimeState(props.connector),
);
const mountedBots = computed(() =>
  resolveBotsMountingConnector(props.connector.id, props.bots),
);
const mountedBotIdSet = computed(
  () => new Set(mountedBots.value.map((bot) => bot.id)),
);
</script>

<template>
  <div
    :data-testid="`connector-card-${props.connector.id}`"
    class="rounded-item border border-hairline bg-code p-3 space-y-2"
  >
    <div class="flex items-start justify-between gap-2">
      <div class="min-w-0">
        <div class="flex items-center gap-1.5 flex-wrap">
          <span
            :data-testid="`connector-status-dot-${props.connector.id}`"
            class="w-2 h-2 rounded-pill shrink-0"
            :class="runtimeState.dotClass"
            :title="runtimeState.label"
          />
          <span class="text-xs font-semibold text-ink truncate">
            {{ props.connector.name }}
          </span>
          <span class="rounded-pill bg-ink/[0.06] px-1.5 py-0.5 text-[10px] font-mono text-ink-secondary">
            {{ props.connector.transport.toUpperCase() }}
          </span>
          <span
            :data-testid="`connector-status-badge-${props.connector.id}`"
            class="rounded-pill px-1.5 py-0.5 text-[10px] font-medium"
            :class="runtimeState.badgeClass"
          >
            <span
              v-if="props.connector.authType === 'oauth2'"
              :data-testid="`connector-oauth-badge-${props.connector.id}`"
            >
              {{ runtimeState.label }}
            </span>
            <template v-else>
              {{ runtimeState.label }}
            </template>
          </span>
          <span
            v-if="props.connector.authType !== 'oauth2' && props.connector.headerKeys.length > 0"
            class="rounded-pill bg-ink/[0.05] px-1.5 py-0.5 text-[10px] text-ink-muted"
          >
            已加密凭据 ({{ props.connector.headerKeys.join(', ') }})
          </span>
        </div>
        <div class="text-[11px] text-ink-muted truncate font-mono mt-0.5">
          {{ props.connector.url }}
        </div>
        <p
          v-if="runtimeState.detail"
          :data-testid="`connector-status-detail-${props.connector.id}`"
          class="text-[11px] text-danger-foreground leading-relaxed mt-1"
        >
          {{ runtimeState.detail }}
        </p>
      </div>

      <div class="flex items-center gap-1.5 shrink-0">
        <button
          v-if="props.canTest"
          type="button"
          :disabled="props.isTesting"
          :data-testid="`connector-test-${props.connector.id}`"
          class="rounded-pill border border-hairline px-2 py-1 text-[11px] text-ink-secondary hover:text-ink disabled:opacity-50 transition-colors"
          @click="emit('test')"
        >
          {{ props.isTesting ? '探测中…' : '测试连接' }}
        </button>
        <button
          type="button"
          :data-testid="`connector-edit-${props.connector.id}`"
          class="rounded-pill px-2 py-1 text-[11px] text-ink-secondary hover:bg-[var(--glass-item-hover)] hover:text-ink transition-colors"
          @click="emit('edit')"
        >
          编辑
        </button>
        <button
          type="button"
          role="switch"
          :aria-checked="props.connector.enabled"
          :data-testid="`connector-enable-toggle-${props.connector.id}`"
          class="relative inline-flex h-5 w-9 shrink-0 cursor-pointer rounded-pill border-2 border-transparent transition-colors duration-200 ease-liquid"
          :class="props.connector.enabled ? 'bg-ok' : 'bg-ink/20'"
          @click="emit('toggleEnabled')"
        >
          <span
            class="pointer-events-none inline-block h-4 w-4 transform rounded-pill bg-white shadow-xs transition-transform duration-200 ease-out-expo"
            :class="props.connector.enabled ? 'translate-x-4' : 'translate-x-0'"
          />
        </button>
        <button
          type="button"
          :data-testid="`connector-delete-${props.connector.id}`"
          class="rounded-pill px-2 py-1 text-[11px] text-ink-secondary hover:bg-danger-soft hover:text-danger-foreground transition-colors"
          @click="emit('requestDelete')"
        >
          删除
        </button>
      </div>
    </div>

    <div
      :data-testid="`connector-bot-scope-${props.connector.id}`"
      class="pt-2 border-t border-hairline space-y-1.5"
    >
      <div class="flex items-center justify-between gap-2 text-[11px]">
        <span class="text-ink-muted shrink-0">已挂载 Bot</span>
        <span
          v-if="mountedBots.length === 0"
          :data-testid="`connector-mounted-empty-${props.connector.id}`"
          class="text-ink-muted italic"
        >
          未挂载
        </span>
        <div
          v-else
          :data-testid="`connector-mounted-bots-${props.connector.id}`"
          class="flex items-center gap-1 flex-wrap justify-end"
        >
          <span
            v-for="bot in mountedBots"
            :key="bot.id"
            :data-testid="`connector-mounted-bot-badge-${props.connector.id}-${bot.id}`"
            class="rounded-pill bg-ok-soft px-1.5 py-0.5 text-[10px] font-medium text-ok-foreground"
          >
            {{ bot.name }}
          </span>
        </div>
      </div>

      <div
        v-if="props.bots.length > 0"
        class="flex items-center gap-1.5 flex-wrap"
      >
        <button
          v-for="bot in props.bots"
          :key="bot.id"
          type="button"
          :aria-pressed="mountedBotIdSet.has(bot.id)"
          :disabled="Boolean(props.busyBotIds[bot.id])"
          :data-testid="`connector-bot-toggle-${props.connector.id}-${bot.id}`"
          class="rounded-pill px-2 py-0.5 text-[11px] font-medium border transition-colors disabled:opacity-50 disabled:cursor-not-allowed"
          :class="
            mountedBotIdSet.has(bot.id)
              ? 'border-accent/40 bg-accent-soft text-accent'
              : 'border-hairline bg-panel text-ink-secondary hover:text-ink'
          "
          @click="emit('toggleBotMount', bot.id)"
        >
          {{ mountedBotIdSet.has(bot.id) ? '✓ ' : '+ ' }}{{ bot.name }}
        </button>
      </div>
    </div>

    <div
      v-if="props.confirmingDelete"
      :data-testid="`connector-delete-confirm-bar-${props.connector.id}`"
      class="flex items-center justify-between gap-2 rounded-control bg-danger-soft px-2.5 py-1.5 text-[11px] text-danger-foreground"
    >
      <span>确认删除「{{ props.connector.name }}」并从所有 Bot 卸载？</span>
      <div class="flex items-center gap-1.5 shrink-0">
        <button
          type="button"
          :data-testid="`connector-delete-cancel-${props.connector.id}`"
          class="rounded-pill px-2 py-0.5 text-[11px] text-ink-secondary hover:text-ink"
          @click="emit('cancelDelete')"
        >
          取消
        </button>
        <button
          type="button"
          :data-testid="`connector-delete-confirm-${props.connector.id}`"
          class="rounded-pill bg-danger px-2.5 py-0.5 text-[11px] font-medium text-white hover:opacity-90"
          @click="emit('confirmDelete')"
        >
          确认删除
        </button>
      </div>
    </div>

    <div
      v-if="props.connector.authType === 'oauth2' && (props.canStartOAuth || props.canRevokeOAuth)"
      class="flex items-center gap-2 pt-1.5 border-t border-hairline"
    >
      <button
        v-if="props.canStartOAuth"
        type="button"
        :data-testid="`connector-reauth-${props.connector.id}`"
        class="rounded-pill border border-hairline px-2.5 py-1 text-[11px] text-accent hover:bg-accent-soft transition-colors"
        @click="emit('reauthorize')"
      >
        {{ props.connector.oauthStatus === 'connected' ? '重新授权' : '去授权' }}
      </button>
      <button
        v-if="props.canRevokeOAuth && (props.connector.oauthStatus === 'connected' || props.connector.oauthStatus === 'expired')"
        type="button"
        :data-testid="`connector-revoke-${props.connector.id}`"
        class="rounded-pill px-2.5 py-1 text-[11px] text-ink-secondary hover:bg-danger-soft hover:text-danger-foreground transition-colors"
        @click="emit('revokeOAuth')"
      >
        取消授权
      </button>
    </div>

    <div
      v-if="props.testResult"
      :data-testid="`connector-test-result-${props.connector.id}`"
      class="rounded-control px-2.5 py-1.5 text-[11px]"
      :class="
        props.testResult.ok
          ? 'bg-ok-soft text-ok-foreground'
          : 'bg-danger-soft text-danger-foreground'
      "
    >
      <div class="flex items-center justify-between gap-2">
        <span v-if="props.testResult.ok">
          已连接 · 发现 {{ props.testResult.tools.length }} 个工具 ({{ props.testResult.latencyMs }}ms)
        </span>
        <span v-else class="break-all">
          连接失败：{{ props.testResult.error }}
        </span>
        <button
          v-if="props.testResult.ok && props.testResult.tools.length > 0"
          type="button"
          class="underline shrink-0"
          @click="emit('toggleTools')"
        >
          {{ props.toolsExpanded ? '收起' : '查看工具' }}
        </button>
      </div>
      <div
        v-if="props.toolsExpanded && props.testResult.tools.length > 0"
        class="mt-1.5 flex flex-wrap gap-1 pt-1.5 border-t border-current/15"
      >
        <span
          v-for="tool in props.testResult.tools"
          :key="tool.name"
          class="rounded-pill bg-black/10 px-1.5 py-0.5 font-mono text-[10px]"
        >
          {{ tool.name }}
        </span>
      </div>
    </div>
  </div>
</template>
