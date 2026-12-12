<script setup lang="ts">
import { computed, nextTick, onMounted, ref, watch } from 'vue';
import type {
  ConnectorsSetupRequestedPayload,
  ConnectorsTestResult,
  McpConnectorApprovalMode,
  McpConnectorTransport,
} from '@bots/protocol';
import { CONNECTOR_CATALOG } from '../utils/connectorCatalog.js';

export interface InlineConnectorSavePayload {
  name: string;
  slug?: string;
  transport: McpConnectorTransport;
  url: string;
  headers?: Record<string, string>;
  approvalMode: McpConnectorApprovalMode;
  mountBotId: string;
}

const props = withDefaults(
  defineProps<{
    setup: ConnectorsSetupRequestedPayload;
    error?: string | null;
    testConnector?: (input: {
      transport: McpConnectorTransport;
      url: string;
      headers?: Record<string, string>;
    }) => Promise<ConnectorsTestResult>;
    onSave: (payload: InlineConnectorSavePayload) => Promise<boolean>;
  }>(),
  {
    error: null,
    testConnector: undefined,
  },
);

const emit = defineEmits<{
  dismiss: [];
}>();

const cardRef = ref<HTMLElement | null>(null);
const tokenInputRef = ref<HTMLInputElement | null>(null);

const preset = computed(() =>
  props.setup.templateId
    ? CONNECTOR_CATALOG.find((t) => t.id === props.setup.templateId)
    : undefined,
);

const name = ref('');
const slug = ref('');
const transport = ref<McpConnectorTransport>('http');
const url = ref('');
const headerKey = ref('Authorization');
const tokenValue = ref('');
const approvalMode = ref<McpConnectorApprovalMode>('write_only');
const showDetails = ref(false);

const localError = ref<string | null>(null);
const isTesting = ref(false);
const testResult = ref<ConnectorsTestResult | null>(null);
const isSaving = ref(false);
const settledName = ref<string | null>(null);

const hasPrefilledEndpoint = computed(() =>
  Boolean(preset.value?.url || props.setup.url),
);

const displayEndpoint = computed(() => {
  try {
    const parsed = new URL(url.value);
    return `${parsed.host}${parsed.pathname === '/' ? '' : parsed.pathname}`;
  } catch {
    return url.value;
  }
});

watch(
  () => props.setup.requestId,
  () => {
    const tpl = preset.value;
    name.value = props.setup.name ?? tpl?.name ?? '';
    slug.value = props.setup.slug ?? tpl?.slug ?? '';
    transport.value = props.setup.transport ?? tpl?.transport ?? 'http';
    url.value = props.setup.url ?? tpl?.url ?? '';
    headerKey.value = tpl?.defaultHeaderKey ?? 'Authorization';
    tokenValue.value = '';
    approvalMode.value = 'write_only';
    showDetails.value = !hasPrefilledEndpoint.value;
    localError.value = null;
    testResult.value = null;
    settledName.value = null;
    void nextTick(() => {
      tokenInputRef.value?.focus();
    });
  },
  { immediate: true },
);

onMounted(() => {
  void nextTick(() => {
    tokenInputRef.value?.focus();
  });
});

function normalizeHeaderValue(key: string, raw: string): string {
  const trimmed = raw.trim();
  if (!trimmed) return '';
  if (key.trim().toLowerCase() === 'authorization' && !/\s/.test(trimmed)) {
    return `Bearer ${trimmed}`;
  }
  return trimmed;
}

function buildHeaders(): Record<string, string> | undefined {
  const k = headerKey.value.trim();
  const v = normalizeHeaderValue(k, tokenValue.value);
  if (!k || !v) return undefined;
  return { [k]: v };
}

async function handleTest(): Promise<void> {
  if (!props.testConnector || isTesting.value) return;
  const trimmedUrl = url.value.trim();
  if (!trimmedUrl) {
    localError.value = '请先填写远程 MCP 地址';
    return;
  }
  localError.value = null;
  isTesting.value = true;
  testResult.value = null;
  try {
    const headers = buildHeaders();
    testResult.value = await props.testConnector({
      transport: transport.value,
      url: trimmedUrl,
      ...(headers ? { headers } : {}),
    });
  } catch (err) {
    testResult.value = {
      ok: false,
      latencyMs: 0,
      tools: [],
      error: err instanceof Error ? err.message : '测试连接失败',
    };
  } finally {
    isTesting.value = false;
  }
}

async function handleSubmit(): Promise<void> {
  if (isSaving.value) return;
  const trimmedName = name.value.trim();
  const trimmedUrl = url.value.trim();
  if (!trimmedName || !trimmedUrl) {
    localError.value = '请填写连接器名称与远程 MCP 地址';
    showDetails.value = true;
    return;
  }
  localError.value = null;
  isSaving.value = true;
  try {
    const headers = buildHeaders();
    const ok = await props.onSave({
      name: trimmedName,
      ...(slug.value.trim() ? { slug: slug.value.trim() } : {}),
      transport: transport.value,
      url: trimmedUrl,
      ...(headers ? { headers } : {}),
      approvalMode: approvalMode.value,
      mountBotId: props.setup.botId,
    });
    if (ok) {
      settledName.value = trimmedName;
    }
  } finally {
    isSaving.value = false;
  }
}
</script>

<template>
  <div
    ref="cardRef"
    data-testid="connector-setup-card"
    class="connector-setup-card shrink-0 mx-auto w-full max-w-[660px] px-4 md:px-0 pt-2 pb-2"
    @keydown.esc="emit('dismiss')"
  >
    <!-- Settled 1-line Confirmation Pill -->
    <div
      v-if="settledName"
      data-testid="connector-setup-settled"
      role="status"
      aria-live="polite"
      class="liquid-glass rounded-card px-4 py-3 flex items-center justify-between gap-3 ring-1 ring-inset ring-ok/30 bg-ok-soft/35 text-xs shadow-glass-sm"
    >
      <div class="flex items-center gap-2 min-w-0 text-ok-foreground">
        <span class="w-2 h-2 rounded-pill bg-ok shrink-0" />
        <span class="font-medium truncate">
          {{ settledName }} 已加密保存并挂载，下一轮对话即可调用
        </span>
      </div>
      <button
        type="button"
        data-testid="connector-setup-settled-dismiss"
        aria-label="关闭提示"
        class="rounded-pill px-2.5 py-1 text-[11px] text-ink-secondary hover:text-ink transition-transform duration-150 ease-out active:scale-[0.97]"
        @click="emit('dismiss')"
      >
        知道了
      </button>
    </div>

    <!-- Active Inline Setup Card -->
    <form
      v-else
      data-testid="connector-setup-form"
      class="liquid-glass-strong rounded-card p-4 sm:p-5 space-y-3.5 text-xs shadow-glass ring-1 ring-inset ring-hairline"
      @submit.prevent="handleSubmit"
    >
      <!-- Header -->
      <div class="flex items-start justify-between gap-2">
        <div class="min-w-0 space-y-0.5">
          <div class="flex items-center gap-2 flex-wrap">
            <span class="w-2 h-2 rounded-pill bg-accent shrink-0" />
            <span class="font-semibold text-ink">
              连接 {{ name || '远程 MCP' }}
            </span>
            <span
              v-if="hasPrefilledEndpoint"
              class="rounded-pill bg-ink/[0.05] px-2 py-0.5 text-[10px] font-mono text-ink-secondary truncate max-w-[260px]"
            >
              {{ transport.toUpperCase() }} · {{ displayEndpoint }}
            </span>
          </div>
          <p class="text-[11px] text-ink-muted">
            AES-256-GCM 加密保存，凭据不进对话历史 · 保存后自动挂载给当前 Bot
          </p>
        </div>
        <button
          type="button"
          data-testid="connector-setup-dismiss"
          aria-label="暂不配置"
          class="w-7 h-7 rounded-pill inline-flex items-center justify-center text-ink-muted hover:bg-[var(--glass-item-hover)] hover:text-ink transition-transform duration-150 ease-out active:scale-[0.97] shrink-0"
          @click="emit('dismiss')"
        >
          <svg class="w-3.5 h-3.5" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2">
            <path stroke-linecap="round" stroke-linejoin="round" d="M6 18L18 6M6 6l12 12" />
          </svg>
        </button>
      </div>

      <!-- Focused Single Token Input -->
      <div class="space-y-1.5">
        <input
          ref="tokenInputRef"
          v-model="tokenValue"
          data-testid="connector-inline-token-input"
          type="password"
          autocomplete="off"
          :placeholder="
            preset
              ? `粘贴 ${preset.name} 访问令牌（直接粘贴即可，自动补 Bearer）`
              : '粘贴访问令牌 / Header 值（可选，自动补 Bearer）'
          "
          class="w-full rounded-control border border-hairline bg-panel px-3 py-2 text-xs text-ink placeholder:text-ink-muted font-mono focus:outline-none focus:ring-1 focus:ring-accent"
        />
      </div>

      <!-- Optional Endpoint / Advanced Disclosure -->
      <div v-if="showDetails" class="space-y-2 pt-1 border-t border-hairline">
        <div class="grid grid-cols-1 sm:grid-cols-2 gap-2">
          <input
            v-model="name"
            data-testid="connector-inline-name-input"
            type="text"
            placeholder="连接器名称"
            class="rounded-control border border-hairline bg-panel px-2.5 py-1.5 text-xs text-ink focus:outline-none focus:ring-1 focus:ring-accent"
          />
          <input
            v-model="headerKey"
            data-testid="connector-inline-header-key-input"
            type="text"
            placeholder="Header 键名（如 Authorization）"
            class="rounded-control border border-hairline bg-panel px-2.5 py-1.5 text-xs text-ink font-mono focus:outline-none"
          />
        </div>
        <div class="grid grid-cols-4 gap-2">
          <select
            v-model="transport"
            data-testid="connector-inline-transport-select"
            class="rounded-control border border-hairline bg-panel px-2 py-1.5 text-xs text-ink focus:outline-none"
          >
            <option value="http">HTTP</option>
            <option value="sse">SSE</option>
          </select>
          <input
            v-model="url"
            data-testid="connector-inline-url-input"
            type="url"
            placeholder="https://mcp.example.com/mcp"
            class="col-span-3 rounded-control border border-hairline bg-panel px-2.5 py-1.5 text-xs text-ink font-mono focus:outline-none focus:ring-1 focus:ring-accent"
          />
        </div>
        <select
          v-model="approvalMode"
          data-testid="connector-inline-approval-select"
          class="w-full rounded-control border border-hairline bg-panel px-2.5 py-1.5 text-xs text-ink focus:outline-none"
        >
          <option value="write_only">审批策略：写操作需审批（推荐）</option>
          <option value="always_ask">审批策略：每次均需审批</option>
          <option value="auto_allow">审批策略：自动放行</option>
        </select>
      </div>

      <!-- Error / Probe Status -->
      <div
        v-if="localError || props.error"
        data-testid="connector-inline-error"
        role="alert"
        class="rounded-item bg-danger-soft px-3 py-2 text-[11.5px] text-danger-foreground ring-1 ring-inset ring-danger/25"
      >
        {{ localError || props.error }}
      </div>

      <div
        v-if="testResult"
        data-testid="connector-inline-test-result"
        class="rounded-item px-3 py-2 text-[11.5px] transition-[opacity,filter] duration-200 ease-out"
        :class="
          testResult.ok
            ? 'bg-ok-soft text-ok-foreground'
            : 'bg-danger-soft text-danger-foreground'
        "
      >
        <template v-if="testResult.ok">
          已连接 · 发现 {{ testResult.tools.length }} 个工具 ({{ testResult.latencyMs }}ms)
        </template>
        <template v-else>
          连接失败：{{ testResult.error }}
        </template>
      </div>

      <!-- Footer Actions -->
      <div class="flex flex-wrap items-center justify-between gap-2 pt-0.5">
        <button
          type="button"
          data-testid="connector-inline-toggle-details"
          class="text-[11px] text-ink-muted hover:text-ink transition-colors"
          @click="showDetails = !showDetails"
        >
          {{ showDetails ? '▾ 收起配置' : '▸ 调整名称、地址或审批策略' }}
        </button>

        <div class="flex items-center gap-2">
          <button
            v-if="props.testConnector"
            type="button"
            :disabled="isTesting || isSaving"
            data-testid="connector-inline-test-btn"
            class="min-h-[34px] md:min-h-0 rounded-pill border border-hairline px-3 py-1.5 text-[11.5px] text-ink-secondary hover:text-ink disabled:opacity-45 transition-transform duration-150 ease-out active:scale-[0.97]"
            @click="handleTest"
          >
            {{ isTesting ? '探测中…' : '测试连接' }}
          </button>
          <button
            type="submit"
            :disabled="isSaving"
            data-testid="connector-inline-save-btn"
            class="min-h-[34px] md:min-h-0 rounded-pill bg-accent px-3.5 py-1.5 text-[11.5px] font-medium text-accent-foreground hover:opacity-90 disabled:opacity-45 transition-transform duration-150 ease-out active:scale-[0.97]"
          >
            {{ isSaving ? '保存中…' : '保存并挂载' }}
          </button>
        </div>
      </div>
    </form>
  </div>
</template>

<style scoped>
.connector-setup-card {
  animation: connector-card-in 220ms cubic-bezier(0.23, 1, 0.32, 1) both;
}

@keyframes connector-card-in {
  from {
    opacity: 0;
    transform: translateY(8px) scale(0.98);
  }
  to {
    opacity: 1;
    transform: translateY(0) scale(1);
  }
}

@media (prefers-reduced-motion: reduce) {
  .connector-setup-card {
    animation: connector-card-fade 200ms ease both;
  }
  @keyframes connector-card-fade {
    from {
      opacity: 0;
    }
    to {
      opacity: 1;
    }
  }
}
</style>
