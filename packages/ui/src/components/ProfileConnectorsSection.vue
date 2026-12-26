<script setup lang="ts">
import { computed } from 'vue';
import type { McpConnectorDto } from '@bots/protocol';
import {
  formatApprovalMode,
  resolveConnectorRuntimeState,
} from '../utils/connectorRuntimeState.js';

const props = defineProps<{
  mountedConnectors: readonly McpConnectorDto[];
  totalCount: number;
}>();

const emit = defineEmits<{
  openConnectors: [];
}>();

const items = computed(() =>
  props.mountedConnectors.map((connector) => ({
    connector,
    state: resolveConnectorRuntimeState(connector),
    approvalLabel: formatApprovalMode(connector.approvalMode),
  })),
);
</script>

<template>
  <section class="space-y-2.5" data-testid="profile-drawer-connectors">
    <div class="flex items-center justify-between gap-2">
      <div class="flex items-center gap-1.5">
        <span class="text-[11px] font-medium uppercase tracking-wider text-ink-muted">
          已挂载连接器
        </span>
        <span
          v-if="props.totalCount > 0"
          data-testid="profile-drawer-connectors-count"
          class="rounded-pill bg-ink/[0.05] px-2 py-0.5 text-[10px] font-medium text-ink-secondary tabular-nums"
        >
          {{ props.mountedConnectors.length }} / {{ props.totalCount }}
        </span>
      </div>
      <button
        type="button"
        data-testid="profile-drawer-manage-connectors-btn"
        class="text-[11px] font-medium text-accent hover:underline"
        @click="emit('openConnectors')"
      >
        管理连接器
      </button>
    </div>

    <div
      v-if="items.length === 0"
      data-testid="profile-drawer-connectors-empty"
      class="rounded-item border border-hairline bg-code p-3 text-xs text-ink-muted italic leading-relaxed"
    >
      暂未挂载连接器，可在管理面板或对话中按 Bot 挂载外部 MCP 服务。
    </div>

    <ul v-else class="space-y-1.5" data-testid="profile-drawer-connectors-list">
      <li
        v-for="{ connector, state, approvalLabel } in items"
        :key="connector.id"
        :data-testid="`bot-connector-badge-${connector.id}`"
        class="rounded-item border border-hairline bg-code px-3 py-2.5 space-y-1.5"
      >
        <div class="flex items-center justify-between gap-2">
          <div class="flex items-center gap-1.5 min-w-0">
            <span
              :data-testid="`bot-connector-status-dot-${connector.id}`"
              class="w-1.5 h-1.5 rounded-pill shrink-0"
              :class="state.dotClass"
              :title="state.label"
            />
            <span class="text-xs font-medium text-ink truncate">
              {{ connector.name }}
            </span>
          </div>
          <span
            :data-testid="`bot-connector-status-${connector.id}`"
            class="rounded-pill px-1.5 py-0.5 text-[10px] font-medium shrink-0"
            :class="state.badgeClass"
          >
            {{ state.label }}
          </span>
        </div>
        <div class="flex items-center justify-between gap-2">
          <span class="text-[10px] font-mono text-ink-muted truncate">
            {{ connector.slug }}
          </span>
          <span
            :data-testid="`bot-connector-approval-${connector.id}`"
            class="rounded-pill border border-hairline bg-ink/[0.03] px-1.5 py-0.5 text-[10px] text-ink-secondary shrink-0"
          >
            {{ approvalLabel }}
          </span>
        </div>
        <p
          v-if="state.detail"
          :data-testid="`bot-connector-detail-${connector.id}`"
          class="text-[11px] text-danger-foreground leading-relaxed"
        >
          {{ state.detail }}
        </p>
      </li>
    </ul>
  </section>
</template>
