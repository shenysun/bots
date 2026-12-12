<script setup lang="ts">
import { computed, ref, watch } from 'vue';
import type {
  ConnectorsTestResult,
  McpConnectorApprovalMode,
  McpConnectorDto,
  McpConnectorTransport,
} from '@bots/protocol';
import type { ConnectorCatalogTemplate } from '../utils/connectorCatalog.js';
import {
  parseMcpJson,
  type ParsedMcpConnectorEntry,
} from '../utils/parseMcpJson.js';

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
  importJson: [entries: ParsedMcpConnectorEntry[]];
}>();

const inputTab = ref<'form' | 'json'>('form');
const jsonDraft = ref('');
const canUseJsonTab = computed(
  () => !props.editingConnector && !props.template,
);
const parsedJsonPreview = computed(() =>
  jsonDraft.value.trim() ? parseMcpJson(jsonDraft.value) : null,
);

const JSON_PLACEHOLDER = `{
  "mcpServers": {
    "github": {
      "url": "https://api.githubcopilot.com/mcp/",
      "headers": {
        "Authorization": "Bearer ghp_..."
      }
    }
  }
}`;

const name = ref('');
const slug = ref('');
const transport = ref<McpConnectorTransport>('http');
const url = ref('');
const approvalMode = ref<McpConnectorApprovalMode>('write_only');
const showAdvanced = ref(false);
const headerRows = ref<HeaderRow[]>([]);
const formError = ref<string | null>(null);
const isTesting = ref(false);
const testResult = ref<ConnectorsTestResult | null>(null);

watch(
  () => [props.editingConnector, props.template] as const,
  ([editing, tpl]) => {
    inputTab.value = 'form';
    jsonDraft.value = '';
    formError.value = null;
    testResult.value = null;
    if (editing) {
      name.value = editing.name;
      slug.value = editing.slug;
      transport.value = editing.transport;
      url.value = editing.url;
      approvalMode.value = editing.approvalMode;
      showAdvanced.value = editing.approvalMode !== 'write_only';
      headerRows.value = [];
    } else {
      name.value = tpl?.name ?? '';
      slug.value = tpl?.slug ?? '';
      transport.value = tpl?.transport ?? 'http';
      url.value = tpl?.url ?? '';
      approvalMode.value = 'write_only';
      showAdvanced.value = false;
      headerRows.value = tpl?.requiresAuth
        ? [{ key: tpl.defaultHeaderKey ?? 'Authorization', value: '' }]
        : [];
    }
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

function handleSubmit(): void {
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

function applySingleJsonToForm(): void {
  const res = parseMcpJson(jsonDraft.value);
  if (!res.ok || res.entries.length === 0) {
    formError.value = res.ok ? '未解析到配置' : res.error;
    return;
  }
  const first = res.entries[0]!;
  name.value = first.name;
  slug.value = first.slug;
  transport.value = first.transport;
  url.value = first.url;
  headerRows.value = first.headers
    ? Object.entries(first.headers).map(([key, value]) => ({ key, value }))
    : [];
  formError.value = null;
  inputTab.value = 'form';
}

function handleImportJson(): void {
  const res = parseMcpJson(jsonDraft.value);
  if (!res.ok) {
    formError.value = res.error;
    return;
  }
  formError.value = null;
  emit('importJson', res.entries);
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
    <div
      v-if="canUseJsonTab && inputTab === 'json'"
      data-testid="connector-json-view"
      class="space-y-3"
    >
      <p class="text-[11px] text-ink-secondary leading-relaxed">
        支持粘贴 Cursor / Claude Desktop / VS Code 的 <code class="font-mono text-ink">mcp.json</code>（<code class="font-mono text-ink">mcpServers</code> / <code class="font-mono text-ink">servers</code> 或单条对象），支持一次导入多个远程 HTTP/SSE 连接器。
      </p>
      <textarea
        v-model="jsonDraft"
        data-testid="connector-json-textarea"
        rows="8"
        :placeholder="JSON_PLACEHOLDER"
        class="w-full rounded-control border border-hairline bg-panel p-3 text-xs text-ink placeholder:text-ink-muted font-mono leading-relaxed focus:outline-none focus:ring-1 focus:ring-accent"
      />
      <div
        v-if="parsedJsonPreview && !parsedJsonPreview.ok"
        data-testid="connector-json-error"
        class="rounded-item bg-danger-soft px-3 py-2 text-xs text-danger-foreground ring-1 ring-inset ring-danger/25"
      >
        {{ parsedJsonPreview.error }}
      </div>
      <div
        v-else-if="parsedJsonPreview && parsedJsonPreview.ok"
        data-testid="connector-json-preview"
        class="rounded-item border border-hairline bg-code p-2.5 space-y-1.5 text-[11px]"
      >
        <div class="text-ok-foreground font-medium">
          已识别 {{ parsedJsonPreview.entries.length }} 个远程 MCP 连接器：
        </div>
        <div
          v-for="entry in parsedJsonPreview.entries"
          :key="entry.slug"
          class="flex items-center justify-between gap-2 text-ink-secondary"
        >
          <span class="font-medium text-ink truncate">
            {{ entry.name }}
            <span class="font-mono text-[10px] text-ink-muted">({{ entry.transport.toUpperCase() }})</span>
          </span>
          <span class="font-mono text-[10.5px] truncate max-w-[240px]">
            {{ entry.url }}
          </span>
        </div>
      </div>

      <div class="flex items-center justify-end gap-2 pt-2 border-t border-hairline">
        <button
          v-if="parsedJsonPreview?.ok && parsedJsonPreview.entries.length === 1"
          type="button"
          data-testid="connector-json-fill-form-btn"
          class="rounded-pill border border-hairline px-3.5 py-1.5 text-xs text-ink-secondary hover:text-ink transition-transform duration-150 ease-out active:scale-[0.97]"
          @click="applySingleJsonToForm"
        >
          填入表单测试
        </button>
        <button
          type="button"
          :disabled="!parsedJsonPreview?.ok"
          data-testid="connector-json-import-btn"
          class="rounded-pill bg-accent px-4 py-1.5 text-xs font-medium text-accent-foreground hover:opacity-90 disabled:opacity-45 transition-transform duration-150 ease-out active:scale-[0.97]"
          @click="handleImportJson"
        >
          {{
            parsedJsonPreview?.ok && parsedJsonPreview.entries.length > 1
              ? `批量导入 (${parsedJsonPreview.entries.length})`
              : '导入连接器'
          }}
        </button>
      </div>
    </div>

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

    <div class="space-y-1.5">
      <div class="flex items-center justify-between">
        <label class="text-[11px] font-medium text-ink-muted">
          鉴权 Headers（可选，AES-256-GCM 加密保存）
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
        v-if="props.testConnector"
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
        data-testid="connector-submit-btn"
        class="rounded-pill bg-accent px-4 py-1.5 text-xs font-medium text-accent-foreground hover:opacity-90 transition-opacity"
      >
        {{ props.editingConnector ? '保存修改' : '保存连接器' }}
      </button>
    </div>
  </form>
  </div>
</template>
