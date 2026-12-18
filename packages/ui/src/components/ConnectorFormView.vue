<script setup lang="ts">
import { computed, ref, watch } from 'vue';
import type {
  ConnectorsOAuthStartParams,
  ConnectorsOAuthStartResult,
  ConnectorsTestResult,
  McpConnectorApprovalMode,
  McpConnectorAuthType,
  McpConnectorDto,
  McpConnectorTransport,
} from '@bots/protocol';
import type { ConnectorCatalogTemplate } from '../utils/connectorCatalog.js';
import type { ParsedMcpConnectorEntry } from '../utils/parseMcpJson.js';
import ConnectorJsonImport from './ConnectorJsonImport.vue';

interface HeaderRow {
  key: string;
  value: string;
}

const props = defineProps<{
  editingConnector?: McpConnectorDto | null;
  template?: ConnectorCatalogTemplate | null;
  testConnector?: (
    input: {
      transport: McpConnectorTransport;
      url: string;
      headers?: Record<string, string>;
    },
  ) => Promise<ConnectorsTestResult>;
  startOAuth?: (
    input: ConnectorsOAuthStartParams,
  ) => Promise<ConnectorsOAuthStartResult>;
}>();

const emit = defineEmits<{
  submit: [
    payload: {
      connectorId?: string;
      name: string;
      slug?: string;
      transport: McpConnectorTransport;
      url: string;
      headers?: Record<string, string>;
      approvalMode: McpConnectorApprovalMode;
    },
  ];
  oauthStarted: [connector: McpConnectorDto];
  importJson: [entries: ParsedMcpConnectorEntry[]];
}>();

const inputTab = ref<'form' | 'json'>('form');
const canUseJsonTab = computed(
  () => !props.editingConnector && !props.template,
);

const name = ref('');
const slug = ref('');
const transport = ref<McpConnectorTransport>('http');
const url = ref('');
const approvalMode = ref<McpConnectorApprovalMode>('write_only');
const authType = ref<McpConnectorAuthType>('headers');
const oauthClientId = ref('');
const oauthClientSecret = ref('');
const isStartingOAuth = ref(false);
const showAdvanced = ref(false);
const headerRows = ref<HeaderRow[]>([]);
const formError = ref<string | null>(null);
const isTesting = ref(false);
const testResult = ref<ConnectorsTestResult | null>(null);

watch(
  () => [props.editingConnector, props.template] as const,
  ([editing, tpl]) => {
    inputTab.value = 'form';
    formError.value = null;
    testResult.value = null;
    if (editing) {
      name.value = editing.name;
      slug.value = editing.slug;
      transport.value = editing.transport;
      url.value = editing.url;
      authType.value = editing.authType;
      approvalMode.value = editing.approvalMode;
      showAdvanced.value = editing.approvalMode !== 'write_only';
      headerRows.value = [];
    } else {
      name.value = tpl?.name ?? '';
      slug.value = tpl?.slug ?? '';
      transport.value = tpl?.transport ?? 'http';
      url.value = tpl?.url ?? '';
      authType.value = tpl?.authType ?? 'headers';
      approvalMode.value = 'write_only';
      showAdvanced.value = false;
      headerRows.value =
        tpl?.requiresAuth && tpl.authType !== 'oauth2'
          ? [{ key: tpl.defaultHeaderKey ?? 'Authorization', value: '' }]
          : [];
    }
    oauthClientId.value = '';
    oauthClientSecret.value = '';
    isStartingOAuth.value = false;
  },
  { immediate: true },
);

function buildHeadersMap(): Record<string, string> {
  const result: Record<string, string> = {};
  for (const row of headerRows.value) {
    const k = row.key.trim();
    const v = row.value.trim();
    if (k && v) result[k] = v;
  }
  return result;
}

function addHeaderRow(): void {
  headerRows.value = [...headerRows.value, { key: '', value: '' }];
}

function removeHeaderRow(index: number): void {
  headerRows.value = headerRows.value.filter((_, i) => i !== index);
}

async function handleOAuthStart(): Promise<void> {
  if (!props.startOAuth || isStartingOAuth.value) return;
  const trimmedName = name.value.trim();
  const trimmedUrl = url.value.trim();
  if (!trimmedName || !trimmedUrl) {
    formError.value = '请填写连接器名称与远程 MCP 地址';
    return;
  }
  formError.value = null;
  isStartingOAuth.value = true;
  try {
    const clientOrigin =
      typeof window !== 'undefined' && window.location?.origin
        ? window.location.origin
        : undefined;
    const res = await props.startOAuth(
      props.editingConnector
        ? {
            connectorId: props.editingConnector.id,
            ...(clientOrigin ? { clientOrigin } : {}),
            ...(oauthClientId.value.trim()
              ? { clientId: oauthClientId.value.trim() }
              : {}),
            ...(oauthClientSecret.value.trim()
              ? { clientSecret: oauthClientSecret.value.trim() }
              : {}),
          }
        : {
            name: trimmedName,
            ...(slug.value.trim() ? { slug: slug.value.trim() } : {}),
            transport: transport.value,
            url: trimmedUrl,
            approvalMode: approvalMode.value,
            ...(clientOrigin ? { clientOrigin } : {}),
            ...(oauthClientId.value.trim()
              ? { clientId: oauthClientId.value.trim() }
              : {}),
            ...(oauthClientSecret.value.trim()
              ? { clientSecret: oauthClientSecret.value.trim() }
              : {}),
          },
    );
    if (typeof window !== 'undefined') {
      window.open(res.authorizationUrl, '_blank', 'noopener,noreferrer');
    }
    emit('oauthStarted', res.connector);
  } catch (err) {
    formError.value =
      err instanceof Error ? err.message : '发起 OAuth 授权失败，请重试';
  } finally {
    isStartingOAuth.value = false;
  }
}

function handleSubmit(): void {
  if (authType.value === 'oauth2' && props.startOAuth) {
    void handleOAuthStart();
    return;
  }
  const trimmedName = name.value.trim();
  const trimmedUrl = url.value.trim();
  if (!trimmedName || !trimmedUrl) {
    formError.value = '请填写连接器名称与远程 MCP 地址';
    return;
  }
  formError.value = null;
  const headers = buildHeadersMap();
  emit('submit', {
    ...(props.editingConnector ? { connectorId: props.editingConnector.id } : {}),
    name: trimmedName,
    ...(!props.editingConnector && slug.value.trim()
      ? { slug: slug.value.trim() }
      : {}),
    transport: transport.value,
    url: trimmedUrl,
    ...(Object.keys(headers).length > 0 ? { headers } : {}),
    approvalMode: approvalMode.value,
  });
}

function applyJsonEntryToForm(first: ParsedMcpConnectorEntry): void {
  name.value = first.name;
  slug.value = first.slug;
  transport.value = first.transport;
  url.value = first.url;
  authType.value = 'headers';
  headerRows.value = first.headers
    ? Object.entries(first.headers).map(([key, value]) => ({ key, value }))
    : [];
  formError.value = null;
  inputTab.value = 'form';
}

async function handleTest(): Promise<void> {
  if (!props.testConnector || isTesting.value) return;
  const trimmedUrl = url.value.trim();
  if (!trimmedUrl) {
    formError.value = '请先填写远程 MCP 地址再测试连接';
    return;
  }
  formError.value = null;
  isTesting.value = true;
  testResult.value = null;
  try {
    const headers = buildHeadersMap();
    testResult.value = await props.testConnector({
      transport: transport.value,
      url: trimmedUrl,
      ...(Object.keys(headers).length > 0 ? { headers } : {}),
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
</script>

<template>
  <div class="space-y-3.5">
    <!-- Custom Mode Switcher: Form vs mcp.json -->
    <div
      v-if="canUseJsonTab"
      class="grid grid-cols-2 gap-1 rounded-control bg-ink/[0.045] p-1 ring-1 ring-inset ring-hairline"
    >
      <button
        type="button"
        data-testid="connector-tab-form"
        class="rounded-lg py-1.5 text-[11px] font-medium transition-colors"
        :class="
          inputTab === 'form'
            ? 'bg-[image:var(--glass-item-active)] text-ink shadow-glass-sm'
            : 'text-ink-secondary hover:text-ink'
        "
        @click="inputTab = 'form'"
      >
        表单填写
      </button>
      <button
        type="button"
        data-testid="connector-tab-json"
        class="rounded-lg py-1.5 text-[11px] font-medium transition-colors"
        :class="
          inputTab === 'json'
            ? 'bg-[image:var(--glass-item-active)] text-ink shadow-glass-sm'
            : 'text-ink-secondary hover:text-ink'
        "
        @click="inputTab = 'json'"
      >
        粘贴 mcp.json
      </button>
    </div>

    <!-- mcp.json Import View -->
    <ConnectorJsonImport
      v-if="canUseJsonTab && inputTab === 'json'"
      @fill-form="applyJsonEntryToForm"
      @import-json="(entries) => emit('importJson', entries)"
    />

    <form
      v-else
      data-testid="connector-create-form"
    class="space-y-3.5"
    @submit.prevent="handleSubmit"
  >
    <div
      v-if="formError"
      data-testid="connector-form-error"
      class="rounded-item bg-danger-soft px-3 py-2 text-xs text-danger-foreground ring-1 ring-inset ring-danger/25"
    >
      {{ formError }}
    </div>

    <p
      v-if="props.template"
      class="rounded-item bg-accent-soft/50 px-3 py-2 text-xs text-ink-secondary"
    >
      {{ props.template.authHint }}
    </p>

    <div class="space-y-1">
      <label class="text-[11px] font-medium text-ink-muted">名称</label>
      <input
        v-model="name"
        data-testid="connector-name-input"
        type="text"
        placeholder="例如 GitHub / 内部知识库"
        class="w-full rounded-control border border-hairline bg-panel px-3 py-2 text-xs text-ink placeholder:text-ink-muted focus:outline-none focus:ring-1 focus:ring-accent"
      />
    </div>

    <div class="grid grid-cols-4 gap-2">
      <div class="space-y-1">
        <label class="text-[11px] font-medium text-ink-muted">协议</label>
        <select
          v-model="transport"
          data-testid="connector-transport-select"
          class="w-full rounded-control border border-hairline bg-panel px-2.5 py-2 text-xs text-ink focus:outline-none"
        >
          <option value="http">HTTP</option>
          <option value="sse">SSE</option>
        </select>
      </div>
      <div class="col-span-3 space-y-1">
        <label class="text-[11px] font-medium text-ink-muted">远程 MCP URL</label>
        <input
          v-model="url"
          data-testid="connector-url-input"
          type="url"
          placeholder="https://mcp.example.com/mcp"
          class="w-full rounded-control border border-hairline bg-panel px-3 py-2 text-xs text-ink placeholder:text-ink-muted focus:outline-none focus:ring-1 focus:ring-accent font-mono"
        />
      </div>
    </div>

    <div
      v-if="authType === 'oauth2' && props.startOAuth"
      data-testid="connector-oauth-hint"
      class="rounded-item border border-hairline bg-code p-3 space-y-2 text-[11px] text-ink-secondary"
    >
      <div class="flex items-center justify-between gap-2">
        <span>将通过 OAuth 2.1（PKCE）自动跳转浏览器授权并续期令牌。</span>
        <button
          type="button"
          data-testid="connector-auth-mode-headers"
          class="shrink-0 text-[11px] text-ink-muted hover:text-ink underline"
          @click="authType = 'headers'"
        >
          改用 Token
        </button>
      </div>
      <div v-if="showAdvanced" class="grid grid-cols-2 gap-2 pt-1">
        <input
          v-model="oauthClientId"
          data-testid="connector-oauth-client-id"
          type="text"
          placeholder="可选 Client ID（非 DCR 服务）"
          class="rounded-control border border-hairline bg-panel px-2.5 py-1.5 text-xs text-ink font-mono focus:outline-none"
        />
        <input
          v-model="oauthClientSecret"
          data-testid="connector-oauth-client-secret"
          type="password"
          placeholder="可选 Client Secret"
          class="rounded-control border border-hairline bg-panel px-2.5 py-1.5 text-xs text-ink font-mono focus:outline-none"
        />
      </div>
    </div>

    <div v-else class="space-y-1.5">
      <div class="flex items-center justify-between">
        <label class="text-[11px] font-medium text-ink-muted">
          鉴权 Headers（留空自动识别免鉴权或 OAuth 2.1）
        </label>
        <button
          type="button"
          data-testid="connector-add-header-btn"
          class="text-[11px] font-medium text-accent hover:underline"
          @click="addHeaderRow"
        >
          + 添加 Header
        </button>
      </div>
      <p
        v-if="props.editingConnector && headerRows.length === 0"
        class="text-[11px] text-ink-muted"
      >
        留空则保留现有加密凭据；如需更新请点击「+ 添加 Header」覆盖。
      </p>
      <div
        v-for="(row, idx) in headerRows"
        :key="idx"
        class="grid grid-cols-12 gap-1.5 items-center"
      >
        <input
          v-model="row.key"
          :data-testid="`connector-header-key-${idx}`"
          type="text"
          placeholder="Authorization"
          class="col-span-4 rounded-control border border-hairline bg-panel px-2.5 py-1.5 text-xs text-ink font-mono focus:outline-none"
        />
        <input
          v-model="row.value"
          :data-testid="`connector-header-value-${idx}`"
          type="password"
          :placeholder="props.template?.tokenPlaceholder ?? 'Bearer ...'"
          class="col-span-7 rounded-control border border-hairline bg-panel px-2.5 py-1.5 text-xs text-ink font-mono focus:outline-none"
        />
        <button
          type="button"
          class="col-span-1 text-xs text-ink-muted hover:text-danger-foreground"
          aria-label="删除 Header"
          @click="removeHeaderRow(idx)"
        >
          ×
        </button>
      </div>
    </div>

    <div>
      <button
        type="button"
        class="text-[11px] text-ink-muted hover:text-ink transition-colors"
        @click="showAdvanced = !showAdvanced"
      >
        {{ showAdvanced ? '▾ 收起高级选项' : '▸ 高级选项（默认：写操作需审批）' }}
      </button>
      <div v-if="showAdvanced" class="mt-2 space-y-1">
        <label class="text-[11px] font-medium text-ink-muted">工具审批策略</label>
        <select
          v-model="approvalMode"
          data-testid="connector-approval-select"
          class="w-full rounded-control border border-hairline bg-panel px-2.5 py-2 text-xs text-ink focus:outline-none"
        >
          <option value="write_only">写操作需审批（推荐）</option>
          <option value="always_ask">每次均需审批</option>
          <option value="auto_allow">自动放行</option>
        </select>
      </div>
    </div>

    <div
      v-if="testResult"
      data-testid="connector-form-test-result"
      class="rounded-item px-3 py-2 text-xs"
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
        连接失败：{{ testResult.error }}（仍可强制保存）
      </template>
    </div>

    <div class="flex items-center justify-end gap-2 pt-2 border-t border-hairline">
      <button
        v-if="props.testConnector && authType !== 'oauth2'"
        type="button"
        :disabled="isTesting"
        data-testid="connector-form-test-btn"
        class="rounded-pill border border-hairline px-3.5 py-1.5 text-xs text-ink-secondary hover:text-ink disabled:opacity-50 transition-colors"
        @click="handleTest"
      >
        {{ isTesting ? '测试中…' : '测试连接' }}
      </button>
      <button
        type="submit"
        :disabled="isStartingOAuth"
        :data-testid="authType === 'oauth2' && props.startOAuth ? 'connector-oauth-start-btn' : 'connector-submit-btn'"
        class="rounded-pill bg-accent px-4 py-1.5 text-xs font-medium text-accent-foreground hover:opacity-90 disabled:opacity-50 transition-opacity"
      >
        {{
          authType === 'oauth2' && props.startOAuth
            ? isStartingOAuth
              ? '正在发起授权…'
              : '前往浏览器授权'
            : props.editingConnector
              ? '保存修改'
              : '保存连接器'
        }}
      </button>
    </div>
  </form>
  </div>
</template>
