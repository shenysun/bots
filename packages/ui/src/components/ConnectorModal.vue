<script setup lang="ts">
import { computed, ref, watch } from 'vue';
import type {
  ConnectorsOAuthStartParams,
  ConnectorsOAuthStartResult,
  ConnectorsSetupRequestedPayload,
  ConnectorsTestResult,
  McpConnectorApprovalMode,
  McpConnectorDto,
  McpConnectorTransport,
} from '@bots/protocol';
import { useDialogFocusTrap } from '../composables/useDialogFocusTrap.js';
import {
  CONNECTOR_CATALOG,
  type ConnectorCatalogTemplate,
} from '../utils/connectorCatalog.js';
import type { ParsedMcpConnectorEntry } from '../utils/parseMcpJson.js';
import ConnectorFormView from './ConnectorFormView.vue';

const props = withDefaults(
  defineProps<{
    open: boolean;
    connectors: readonly McpConnectorDto[];
    pendingSetup?: ConnectorsSetupRequestedPayload | null;
    error?: string | null;
    testConnector?: (
      input:
        | { connectorId: string }
        | {
            transport: McpConnectorTransport;
            url: string;
            headers?: Record<string, string>;
          },
    ) => Promise<ConnectorsTestResult>;
    startOAuth?: (
      input: ConnectorsOAuthStartParams,
    ) => Promise<ConnectorsOAuthStartResult>;
    revokeOAuth?: (connectorId: string) => Promise<void>;
  }>(),
  {
    pendingSetup: null,
    error: null,
    testConnector: undefined,
    startOAuth: undefined,
    revokeOAuth: undefined,
  },
);

const emit = defineEmits<{
  close: [];
  createConnector: [
    payload: {
      name: string;
      slug?: string;
      transport: McpConnectorTransport;
      url: string;
      headers?: Record<string, string>;
      approvalMode: McpConnectorApprovalMode;
      mountBotId?: string;
    },
  ];
  updateConnector: [
    payload: {
      connectorId: string;
      name?: string;
      transport?: McpConnectorTransport;
      url?: string;
      headers?: Record<string, string>;
      approvalMode?: McpConnectorApprovalMode;
      enabled?: boolean;
    },
  ];
  deleteConnector: [connectorId: string];
}>();

const dialogRef = ref<HTMLElement | null>(null);
const mode = ref<'overview' | 'form'>('overview');
const editingConnector = ref<McpConnectorDto | null>(null);
const activeTemplate = ref<ConnectorCatalogTemplate | null>(null);

const testingIds = ref<Record<string, boolean>>({});
const testResults = ref<Record<string, ConnectorsTestResult | undefined>>({});
const expandedToolIds = ref<Record<string, boolean>>({});

const isOpenRef = computed(() => props.open);
const installedSlugs = computed(
  () => new Set(props.connectors.map((c) => c.slug)),
);

useDialogFocusTrap({
  containerRef: dialogRef,
  isOpen: isOpenRef,
  onClose: () => emit('close'),
});

function resolveSetupTemplate(
  setup: ConnectorsSetupRequestedPayload,
): ConnectorCatalogTemplate {
  const matched = setup.templateId
    ? CONNECTOR_CATALOG.find((t) => t.id === setup.templateId)
    : undefined;
  if (matched) {
    return matched;
  }
  return {
    id: setup.templateId ?? 'custom',
    name: setup.name ?? '',
    slug: setup.slug ?? '',
    description: setup.reason ?? '',
    transport: setup.transport ?? 'http',
    url: setup.url ?? '',
    authType: setup.authType ?? 'headers',
    requiresAuth: setup.requiresAuth,
    defaultHeaderKey: setup.requiresAuth ? 'Authorization' : undefined,
    authHint: setup.requiresAuth
      ? '请填入访问令牌（例如 Bearer ...），保存后将自动加密并挂载给发起请求的 Bot。'
      : '确认地址后点击保存即可自动挂载给发起请求的 Bot。',
  };
}

watch(
  () => [props.open, props.pendingSetup] as const,
  ([isOpen, setup]) => {
    if (!isOpen) return;
    if (setup) {
      editingConnector.value = null;
      activeTemplate.value = resolveSetupTemplate(setup);
      mode.value = 'form';
      return;
    }
    mode.value = 'overview';
    editingConnector.value = null;
    activeTemplate.value = null;
  },
  { immediate: true },
);

function openCreateForm(template?: ConnectorCatalogTemplate): void {
  editingConnector.value = null;
  activeTemplate.value = template ?? null;
  mode.value = 'form';
}

function openEditForm(connector: McpConnectorDto): void {
  editingConnector.value = connector;
  activeTemplate.value = null;
  mode.value = 'form';
}

function handleFormSubmit(payload: {
  connectorId?: string;
  name: string;
  slug?: string;
  transport: McpConnectorTransport;
  url: string;
  headers?: Record<string, string>;
  approvalMode: McpConnectorApprovalMode;
}): void {
  if (payload.connectorId) {
    emit('updateConnector', {
      connectorId: payload.connectorId,
      name: payload.name,
      transport: payload.transport,
      url: payload.url,
      ...(payload.headers ? { headers: payload.headers } : {}),
      approvalMode: payload.approvalMode,
    });
  } else {
    emit('createConnector', {
      name: payload.name,
      ...(payload.slug ? { slug: payload.slug } : {}),
      transport: payload.transport,
      url: payload.url,
      ...(payload.headers ? { headers: payload.headers } : {}),
      approvalMode: payload.approvalMode,
      ...(props.pendingSetup?.botId
        ? { mountBotId: props.pendingSetup.botId }
        : {}),
    });
  }
  mode.value = 'overview';
}

function handleImportJson(entries: ParsedMcpConnectorEntry[]): void {
  for (const entry of entries) {
    emit('createConnector', {
      name: entry.name,
      slug: entry.slug,
      transport: entry.transport,
      url: entry.url,
      ...(entry.headers ? { headers: entry.headers } : {}),
      approvalMode: 'write_only',
    });
  }
  mode.value = 'overview';
}

async function runConnectorTest(connectorId: string): Promise<void> {
  if (!props.testConnector || testingIds.value[connectorId]) return;
  testingIds.value = { ...testingIds.value, [connectorId]: true };
  try {
    const res = await props.testConnector({ connectorId });
    testResults.value = { ...testResults.value, [connectorId]: res };
  } catch (err) {
    testResults.value = {
      ...testResults.value,
      [connectorId]: {
        ok: false,
        latencyMs: 0,
        tools: [],
        error: err instanceof Error ? err.message : '测试连接失败',
      },
    };
  } finally {
    const { [connectorId]: _removed, ...rest } = testingIds.value;
    testingIds.value = rest;
  }
}

function toggleToolsExpand(connectorId: string): void {
  expandedToolIds.value = {
    ...expandedToolIds.value,
    [connectorId]: !expandedToolIds.value[connectorId],
  };
}

function handleQuickTemplate(template: ConnectorCatalogTemplate): void {
  if (!template.requiresAuth && !installedSlugs.value.has(template.slug)) {
    emit('createConnector', {
      name: template.name,
      slug: template.slug,
      transport: template.transport,
      url: template.url,
      approvalMode: 'write_only',
    });
    return;
  }
  openCreateForm(template);
}

async function handleReauthorize(connectorId: string): Promise<void> {
  if (!props.startOAuth) return;
  const clientOrigin =
    typeof window !== 'undefined' && window.location?.origin
      ? window.location.origin
      : undefined;
  const res = await props.startOAuth({
    connectorId,
    ...(clientOrigin ? { clientOrigin } : {}),
  });
  if (typeof window !== 'undefined') {
    window.open(res.authorizationUrl, '_blank', 'noopener,noreferrer');
  }
}
</script>

<template>
  <Transition name="bots-backdrop">
    <div
      v-if="props.open"
      data-testid="connector-modal-backdrop"
      class="fixed inset-0 z-50 bg-black/40 backdrop-blur-xs flex items-center justify-center p-4"
      @click.self="emit('close')"
    >
      <div
        ref="dialogRef"
        role="dialog"
        aria-modal="true"
        aria-label="外部连接器 (MCP)"
        tabindex="-1"
        data-testid="connector-modal"
        class="w-full max-w-xl max-h-[85vh] liquid-glass-strong rounded-sheet overflow-hidden flex flex-col text-ink focus:outline-none"
      >
        <div
          class="flex items-center justify-between px-5 h-14 border-b border-hairline shrink-0"
        >
          <div class="flex items-center gap-2">
            <button
              v-if="mode === 'form'"
              type="button"
              data-testid="connector-modal-back-btn"
              class="rounded-pill px-2 py-1 text-xs text-ink-secondary hover:bg-[var(--glass-item-hover)] hover:text-ink transition-colors"
              @click="mode = 'overview'"
            >
              ← 返回
            </button>
            <h2 class="text-sm font-semibold text-ink">
              {{
                mode === 'form'
                  ? editingConnector
                    ? '编辑连接器'
                    : activeTemplate
                      ? `连接 ${activeTemplate.name}`
                      : '添加自定义 MCP'
                  : '外部连接器 (MCP)'
              }}
            </h2>
          </div>
          <button
            type="button"
            data-testid="close-connector-modal-btn"
            aria-label="关闭连接器窗口"
            class="w-8 h-8 rounded-pill inline-flex items-center justify-center text-ink-secondary hover:bg-[var(--glass-item-hover)] hover:text-ink transition-colors"
            @click="emit('close')"
          >
            <svg class="w-4 h-4" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2">
              <path stroke-linecap="round" stroke-linejoin="round" d="M6 18L18 6M6 6l12 12" />
            </svg>
          </button>
        </div>

        <div class="flex-1 overflow-y-auto px-5 py-4 space-y-5">
          <div
            v-if="props.error"
            data-testid="connector-modal-error"
            class="rounded-item bg-danger-soft px-3 py-2 text-xs text-danger-foreground ring-1 ring-inset ring-danger/25"
          >
            {{ props.error }}
          </div>

          <template v-if="mode === 'overview'">
            <p class="text-xs text-ink-secondary leading-relaxed">
              在此统一管理账号级的远程 MCP 连接与加密凭据；需要哪个 Bot 使用时，直接在对话中告诉 Bot（例如「帮我挂上 Context7」）即可按需挂载。
            </p>

            <section v-if="props.connectors.length > 0" class="space-y-2.5">
              <div class="flex items-center justify-between">
                <div class="text-[11px] font-medium uppercase tracking-wider text-ink-muted">
                  已连接 ({{ props.connectors.length }})
                </div>
                <button
                  type="button"
                  data-testid="connector-custom-add-btn"
                  class="rounded-pill bg-accent-soft px-2.5 py-1 text-[11px] font-medium text-accent hover:opacity-90 transition-opacity"
                  @click="openCreateForm()"
                >
                  + 自定义 MCP
                </button>
              </div>

              <div class="space-y-2">
                <div
                  v-for="connector in props.connectors"
                  :key="connector.id"
                  :data-testid="`connector-card-${connector.id}`"
                  class="rounded-item border border-hairline bg-code p-3 space-y-2"
                >
                  <div class="flex items-start justify-between gap-2">
                    <div class="min-w-0">
                      <div class="flex items-center gap-1.5 flex-wrap">
                        <span
                          class="w-2 h-2 rounded-pill shrink-0"
                          :class="connector.enabled ? 'bg-ok' : 'bg-ink-muted'"
                        />
                        <span class="text-xs font-semibold text-ink truncate">
                          {{ connector.name }}
                        </span>
                        <span class="rounded-pill bg-ink/[0.06] px-1.5 py-0.5 text-[10px] font-mono text-ink-secondary">
                          {{ connector.transport.toUpperCase() }}
                        </span>
                        <span
                          v-if="connector.authType === 'oauth2'"
                          :data-testid="`connector-oauth-badge-${connector.id}`"
                          class="rounded-pill px-1.5 py-0.5 text-[10px]"
                          :class="connector.oauthStatus === 'connected' ? 'bg-ok-soft text-ok-foreground' : connector.oauthStatus === 'pending' ? 'bg-accent-soft text-accent' : connector.oauthStatus === 'none' ? 'bg-ink/[0.06] text-ink-muted' : 'bg-danger-soft text-danger-foreground'"
                        >
                          {{ connector.oauthStatus === 'connected' ? 'OAuth 已授权' : connector.oauthStatus === 'pending' ? '等待授权' : connector.oauthStatus === 'none' ? '未授权' : connector.oauthStatus === 'expired' ? 'OAuth 已过期' : '授权失败' }}
                        </span>
                        <span
                          v-else-if="connector.headerKeys.length > 0"
                          class="rounded-pill bg-ink/[0.05] px-1.5 py-0.5 text-[10px] text-ink-muted"
                        >
                          已加密凭据 ({{ connector.headerKeys.join(', ') }})
                        </span>
                      </div>
                      <div class="text-[11px] text-ink-muted truncate font-mono mt-0.5">
                        {{ connector.url }}
                      </div>
                    </div>

                    <div class="flex items-center gap-1.5 shrink-0">
                      <button
                        v-if="props.testConnector"
                        type="button"
                        :disabled="Boolean(testingIds[connector.id])"
                        :data-testid="`connector-test-${connector.id}`"
                        class="rounded-pill border border-hairline px-2 py-1 text-[11px] text-ink-secondary hover:text-ink disabled:opacity-50 transition-colors"
                        @click="runConnectorTest(connector.id)"
                      >
                        {{ testingIds[connector.id] ? '探测中…' : '测试连接' }}
                      </button>
                      <button
                        type="button"
                        :data-testid="`connector-edit-${connector.id}`"
                        class="rounded-pill px-2 py-1 text-[11px] text-ink-secondary hover:bg-[var(--glass-item-hover)] hover:text-ink transition-colors"
                        @click="openEditForm(connector)"
                      >
                        编辑
                      </button>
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
                      <button
                        type="button"
                        :data-testid="`connector-delete-${connector.id}`"
                        class="rounded-pill px-2 py-1 text-[11px] text-ink-secondary hover:bg-danger-soft hover:text-danger-foreground transition-colors"
                        @click="emit('deleteConnector', connector.id)"
                      >
                        删除
                      </button>
                    </div>
                  </div>

                  <div
                    v-if="connector.authType === 'oauth2' && (props.startOAuth || props.revokeOAuth)"
                    class="flex items-center gap-2 pt-1.5 border-t border-hairline"
                  >
                    <button
                      v-if="props.startOAuth"
                      type="button"
                      :data-testid="`connector-reauth-${connector.id}`"
                      class="rounded-pill border border-hairline px-2.5 py-1 text-[11px] text-accent hover:bg-accent-soft transition-colors"
                      @click="void handleReauthorize(connector.id)"
                    >
                      {{ connector.oauthStatus === 'connected' ? '重新授权' : '去授权' }}
                    </button>
                    <button
                      v-if="props.revokeOAuth && (connector.oauthStatus === 'connected' || connector.oauthStatus === 'expired')"
                      type="button"
                      :data-testid="`connector-revoke-${connector.id}`"
                      class="rounded-pill px-2.5 py-1 text-[11px] text-ink-secondary hover:bg-danger-soft hover:text-danger-foreground transition-colors"
                      @click="void props.revokeOAuth(connector.id)"
                    >
                      取消授权
                    </button>
                  </div>

                  <div
                    v-if="testResults[connector.id]"
                    :data-testid="`connector-test-result-${connector.id}`"
                    class="rounded-control px-2.5 py-1.5 text-[11px]"
                    :class="
                      testResults[connector.id]!.ok
                        ? 'bg-ok-soft text-ok-foreground'
                        : 'bg-danger-soft text-danger-foreground'
                    "
                  >
                    <div class="flex items-center justify-between gap-2">
                      <span v-if="testResults[connector.id]!.ok">
                        已连接 · 发现 {{ testResults[connector.id]!.tools.length }} 个工具 ({{ testResults[connector.id]!.latencyMs }}ms)
                      </span>
                      <span v-else class="break-all">
                        连接失败：{{ testResults[connector.id]!.error }}
                      </span>
                      <button
                        v-if="testResults[connector.id]!.ok && testResults[connector.id]!.tools.length > 0"
                        type="button"
                        class="underline shrink-0"
                        @click="toggleToolsExpand(connector.id)"
                      >
                        {{ expandedToolIds[connector.id] ? '收起' : '查看工具' }}
                      </button>
                    </div>
                    <div
                      v-if="expandedToolIds[connector.id] && testResults[connector.id]!.tools.length > 0"
                      class="mt-1.5 flex flex-wrap gap-1 pt-1.5 border-t border-current/15"
                    >
                      <span
                        v-for="tool in testResults[connector.id]!.tools"
                        :key="tool.name"
                        class="rounded-pill bg-black/10 px-1.5 py-0.5 font-mono text-[10px]"
                      >
                        {{ tool.name }}
                      </span>
                    </div>
                  </div>
                </div>
              </div>
            </section>

            <section class="space-y-2.5" data-testid="connector-catalog">
              <div class="flex items-center justify-between">
                <div class="text-[11px] font-medium uppercase tracking-wider text-ink-muted">
                  常用官方 MCP 目录
                </div>
                <button
                  v-if="props.connectors.length === 0"
                  type="button"
                  data-testid="connector-custom-add-btn"
                  class="rounded-pill bg-accent-soft px-2.5 py-1 text-[11px] font-medium text-accent hover:opacity-90 transition-opacity"
                  @click="openCreateForm()"
                >
                  + 自定义 MCP
                </button>
              </div>

              <div class="grid grid-cols-1 sm:grid-cols-2 gap-2.5">
                <div
                  v-for="tpl in CONNECTOR_CATALOG"
                  :key="tpl.id"
                  :data-testid="`connector-template-${tpl.id}`"
                  class="rounded-item border border-hairline bg-code p-3 flex flex-col justify-between gap-2.5"
                >
                  <div class="space-y-1">
                    <div class="flex items-center justify-between gap-2">
                      <span class="text-xs font-semibold text-ink">{{ tpl.name }}</span>
                      <span
                        class="rounded-pill px-1.5 py-0.5 text-[10px]"
                        :class="
                          !tpl.requiresAuth
                            ? 'bg-ok-soft text-ok-foreground'
                            : tpl.authType === 'oauth2'
                              ? 'bg-accent-soft text-accent'
                              : 'bg-ink/[0.06] text-ink-secondary'
                        "
                      >
                        {{
                          !tpl.requiresAuth
                            ? '免鉴权'
                            : tpl.authType === 'oauth2'
                              ? 'OAuth 登录'
                              : '需 Token'
                        }}
                      </span>
                    </div>
                    <p class="text-[11px] text-ink-secondary leading-relaxed">
                      {{ tpl.description }}
                    </p>
                  </div>
                  <button
                    type="button"
                    :disabled="installedSlugs.has(tpl.slug)"
                    :data-testid="`connector-template-add-${tpl.id}`"
                    class="w-full rounded-pill py-1.5 text-[11px] font-medium transition-opacity"
                    :class="
                      installedSlugs.has(tpl.slug)
                        ? 'bg-ink/[0.06] text-ink-muted cursor-not-allowed'
                        : 'bg-accent text-accent-foreground hover:opacity-90'
                    "
                    @click="handleQuickTemplate(tpl)"
                  >
                    {{
                      installedSlugs.has(tpl.slug)
                        ? '已添加'
                        : !tpl.requiresAuth
                          ? '一键添加'
                          : tpl.authType === 'oauth2'
                            ? '授权登录'
                            : '配置连接'
                    }}
                  </button>
                </div>
              </div>
            </section>
          </template>

          <div
            v-if="props.pendingSetup && mode === 'form'"
            data-testid="connector-agent-setup-banner"
            class="rounded-item bg-accent-soft px-3 py-2 text-xs text-accent leading-relaxed"
          >
            由 Bot 发起配置：输入凭据并保存后，将自动加密并挂载到当前 Bot，无需手动再到名片里开启。
          </div>

          <ConnectorFormView
            v-if="mode === 'form'"
            :editing-connector="editingConnector"
            :template="activeTemplate"
            :test-connector="props.testConnector"
            :startOAuth="props.startOAuth"
            @submit="handleFormSubmit"
            @oauth-started="mode = 'overview'"
            @import-json="handleImportJson"
          />
        </div>
      </div>
    </div>
  </Transition>
</template>
