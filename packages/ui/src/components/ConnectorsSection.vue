<script setup lang="ts">
import { ref } from 'vue';
import type {
  McpConnectorApprovalMode,
  McpConnectorDto,
  McpConnectorTransport,
} from '@bots/protocol';

const props = withDefaults(
  defineProps<{
    connectors?: readonly McpConnectorDto[];
    connectorError?: string | null;
  }>(),
  {
    connectors: () => [],
    connectorError: null,
  },
);

const emit = defineEmits<{
  createConnector: [
    payload: {
      name: string;
      transport: McpConnectorTransport;
      url: string;
      headers?: Record<string, string>;
      approvalMode: McpConnectorApprovalMode;
    },
  ];
  updateConnector: [
    payload: {
      connectorId: string;
      enabled?: boolean;
      approvalMode?: McpConnectorApprovalMode;
    },
  ];
  deleteConnector: [connectorId: string];
}>();

const isAdding = ref(false);
const name = ref('');
const transport = ref<McpConnectorTransport>('http');
const url = ref('');
const headerKey = ref('Authorization');
const headerValue = ref('');
const approvalMode = ref<McpConnectorApprovalMode>('write_only');
const formError = ref<string | null>(null);

function resetForm(): void {
  name.value = '';
  transport.value = 'http';
  url.value = '';
  headerKey.value = 'Authorization';
  headerValue.value = '';
  approvalMode.value = 'write_only';
  formError.value = null;
}

function submitConnector(): void {
  const trimmedName = name.value.trim();
  const trimmedUrl = url.value.trim();
  if (!trimmedName || !trimmedUrl) {
    formError.value = '请填写连接器名称与服务地址';
    return;
  }
  formError.value = null;
  const headers: Record<string, string> = {};
  if (headerKey.value.trim() && headerValue.value.trim()) {
    headers[headerKey.value.trim()] = headerValue.value.trim();
  }
  emit('createConnector', {
    name: trimmedName,
    transport: transport.value,
    url: trimmedUrl,
    ...(Object.keys(headers).length > 0 ? { headers } : {}),
    approvalMode: approvalMode.value,
  });
  resetForm();
  isAdding.value = false;
}
</script>

<template>
  <section
    class="space-y-2.5 pt-2 border-t border-hairline"
    data-testid="settings-drawer-connectors"
  >
    <div class="flex items-center justify-between gap-2">
      <div class="text-[11px] font-medium uppercase tracking-wider text-ink-muted">
        外部连接器 (MCP)
      </div>
      <button
        type="button"
        data-testid="connector-add-toggle-btn"
        class="rounded-pill bg-accent-soft px-2.5 py-1 text-[11px] font-medium text-accent hover:opacity-90 transition-opacity"
        @click="isAdding = !isAdding"
      >
        {{ isAdding ? '取消' : '+ 添加' }}
      </button>
    </div>

    <div
      v-if="props.connectorError || formError"
      data-testid="connector-error-banner"
      class="rounded-item bg-danger-soft px-3 py-2 text-xs text-danger-foreground ring-1 ring-inset ring-danger/25"
    >
      {{ formError || props.connectorError }}
    </div>

    <!-- Create Form -->
    <form
      v-if="isAdding"
      data-testid="connector-create-form"
      class="rounded-item border border-hairline bg-code p-3 space-y-2.5"
      @submit.prevent="submitConnector"
    >
      <input
        v-model="name"
        data-testid="connector-name-input"
        type="text"
        placeholder="名称（如 GitHub / Notion）"
        class="w-full rounded-control border border-hairline bg-panel px-2.5 py-1.5 text-xs text-ink placeholder:text-ink-muted focus:outline-none focus:ring-1 focus:ring-accent"
      />
      <div class="grid grid-cols-3 gap-1.5">
        <select
          v-model="transport"
          data-testid="connector-transport-select"
          class="rounded-control border border-hairline bg-panel px-2 py-1.5 text-xs text-ink focus:outline-none"
        >
          <option value="http">HTTP</option>
          <option value="sse">SSE</option>
        </select>
        <select
          v-model="approvalMode"
          data-testid="connector-approval-select"
          class="col-span-2 rounded-control border border-hairline bg-panel px-2 py-1.5 text-xs text-ink focus:outline-none"
        >
          <option value="write_only">写操作需审批</option>
          <option value="always_ask">每次均需审批</option>
          <option value="auto_allow">自动放行</option>
        </select>
      </div>
      <input
        v-model="url"
        data-testid="connector-url-input"
        type="url"
        placeholder="https://mcp.example.com/sse"
        class="w-full rounded-control border border-hairline bg-panel px-2.5 py-1.5 text-xs text-ink placeholder:text-ink-muted focus:outline-none focus:ring-1 focus:ring-accent font-mono"
      />
      <div class="grid grid-cols-5 gap-1.5">
        <input
          v-model="headerKey"
          data-testid="connector-header-key-input"
          type="text"
          placeholder="Header 名"
          class="col-span-2 rounded-control border border-hairline bg-panel px-2 py-1.5 text-xs text-ink placeholder:text-ink-muted focus:outline-none font-mono"
        />
        <input
          v-model="headerValue"
          data-testid="connector-header-value-input"
          type="password"
          placeholder="Bearer token（可选，加密保存）"
          class="col-span-3 rounded-control border border-hairline bg-panel px-2 py-1.5 text-xs text-ink placeholder:text-ink-muted focus:outline-none font-mono"
        />
      </div>
      <button
        type="submit"
        data-testid="connector-submit-btn"
        class="w-full rounded-pill bg-accent py-1.5 text-xs font-medium text-accent-foreground hover:opacity-90 transition-opacity"
      >
        保存连接器
      </button>
    </form>

    <!-- List -->
    <div
      v-if="props.connectors.length === 0 && !isAdding"
      data-testid="connectors-empty"
      class="rounded-item border border-hairline bg-code p-3 text-xs text-ink-muted leading-relaxed"
    >
      尚未添加外部 MCP 连接器。添加后可在各 Bot 名片中按需挂载。
    </div>

    <div v-else class="space-y-2">
      <div
        v-for="connector in props.connectors"
        :key="connector.id"
        :data-testid="`connector-card-${connector.id}`"
        class="rounded-item border border-hairline bg-code p-3 space-y-2"
      >
        <div class="flex items-start justify-between gap-2">
          <div class="min-w-0">
            <div class="flex items-center gap-1.5">
              <span
                class="w-2 h-2 rounded-pill shrink-0"
                :class="connector.enabled ? 'bg-ok' : 'bg-ink-muted'"
              />
              <span class="text-xs font-medium text-ink truncate">
                {{ connector.name }}
              </span>
              <span class="rounded-pill bg-ink/[0.06] px-1.5 py-0.5 text-[10px] font-mono text-ink-secondary">
                {{ connector.transport.toUpperCase() }}
              </span>
            </div>
            <div class="text-[11px] text-ink-muted truncate font-mono mt-0.5">
              {{ connector.url }}
            </div>
            <div
              v-if="connector.headerKeys.length > 0"
              class="text-[10.5px] text-ink-secondary mt-0.5"
            >
              已加密凭据：{{ connector.headerKeys.join(', ') }}
            </div>
          </div>
          <button
            type="button"
            :data-testid="`connector-delete-${connector.id}`"
            class="rounded-pill px-2 py-1 text-[11px] text-ink-secondary hover:bg-danger-soft hover:text-danger-foreground transition-colors"
            @click="emit('deleteConnector', connector.id)"
          >
            删除
          </button>
        </div>

        <div class="flex items-center justify-between gap-2 pt-2 border-t border-hairline">
          <select
            :value="connector.approvalMode"
            :data-testid="`connector-approval-mode-${connector.id}`"
            class="rounded-control border border-hairline bg-panel px-2 py-1 text-[11px] text-ink focus:outline-none"
            @change="
              emit('updateConnector', {
                connectorId: connector.id,
                approvalMode: ($event.target as HTMLSelectElement).value as McpConnectorApprovalMode,
              })
            "
          >
            <option value="write_only">写操作需审批</option>
            <option value="always_ask">每次均需审批</option>
            <option value="auto_allow">自动放行</option>
          </select>

          <button
            type="button"
            role="switch"
            :aria-checked="connector.enabled"
            :data-testid="`connector-enable-toggle-${connector.id}`"
            class="relative inline-flex h-5 w-9 shrink-0 cursor-pointer rounded-pill border-2 border-transparent transition-colors duration-200 ease-liquid"
            :class="connector.enabled ? 'bg-ok' : 'bg-ink/20'"
            @click="
              emit('updateConnector', {
                connectorId: connector.id,
                enabled: !connector.enabled,
              })
            "
          >
            <span
              class="pointer-events-none inline-block h-4 w-4 transform rounded-pill bg-white shadow-xs transition-transform duration-200 ease-out-expo"
              :class="connector.enabled ? 'translate-x-4' : 'translate-x-0'"
            />
          </button>
        </div>
      </div>
    </div>
  </section>
</template>
