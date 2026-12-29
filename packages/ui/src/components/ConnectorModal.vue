<script setup lang="ts">
import { computed, ref, watch } from 'vue';
import type {
  BotDto,
  ConnectorsOAuthStartParams,
  ConnectorsOAuthStartResult,
  ConnectorsSetupRequestedPayload,
  ConnectorsTestResult,
  McpConnectorApprovalMode,
  McpConnectorDto,
  McpConnectorTransport,
  OAuthConfiguredProvider,
} from '@bots/protocol';
import { useDialogFocusTrap } from '../composables/useDialogFocusTrap.js';
import {
  CONNECTOR_CATALOG,
  resolveOAuthClientOrigin,
  type ConnectorCatalogTemplate,
} from '../utils/connectorCatalog.js';
import ConnectorCardItem from './ConnectorCardItem.vue';
import ConnectorCatalogSection from './ConnectorCatalogSection.vue';
import ConnectorFormView from './ConnectorFormView.vue';
import GoogleWorkspacePickerView from './GoogleWorkspacePickerView.vue';

interface PendingAutoProbe {
  readonly slug?: string;
  readonly url: string;
  readonly name: string;
}

const props = withDefaults(
  defineProps<{
    open: boolean;
    connectors: readonly McpConnectorDto[];
    oauthProvidersConfigured?: readonly OAuthConfiguredProvider[];
    oauthCallbackOrigin?: string;
    bots?: readonly BotDto[];
    busyBotIds?: Readonly<Record<string, boolean>>;
    setBotConnectors?: (botId: string, connectorIds: string[]) => Promise<boolean>;
    pendingSetup?: ConnectorsSetupRequestedPayload | null;
    error?: string | null;
    testConnector?: (
      input:
        | { connectorId: string }
        | {
            transport?: McpConnectorTransport;
            url: string;
            headers?: Record<string, string>;
          },
    ) => Promise<ConnectorsTestResult>;
    saveConnectorUpdate?: (payload: {
      connectorId: string;
      name?: string;
      transport?: McpConnectorTransport;
      url?: string;
      headers?: Record<string, string>;
      approvalMode?: McpConnectorApprovalMode;
      enabled?: boolean;
    }) => Promise<boolean>;
    startOAuth?: (
      input: ConnectorsOAuthStartParams,
    ) => Promise<ConnectorsOAuthStartResult>;
    revokeOAuth?: (connectorId: string) => Promise<void>;
  }>(),
  {
    oauthProvidersConfigured: () => [],
    oauthCallbackOrigin: undefined,
    bots: () => [],
    busyBotIds: () => ({}),
    setBotConnectors: undefined,
    pendingSetup: null,
    error: null,
    testConnector: undefined,
    saveConnectorUpdate: undefined,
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
      transport?: McpConnectorTransport;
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
      onSuccess?: () => void;
    },
  ];
  deleteConnector: [connectorId: string];
  setBotConnectors: [payload: { botId: string; connectorIds: string[] }];
}>();

const dialogRef = ref<HTMLElement | null>(null);
const mode = ref<'overview' | 'form' | 'google_workspace'>('overview');
const editingConnector = ref<McpConnectorDto | null>(null);
const activeTemplate = ref<ConnectorCatalogTemplate | null>(null);
const localError = ref<string | null>(null);
const startingTemplateId = ref<string | null>(null);
const confirmingDeleteId = ref<string | null>(null);
const pendingAutoProbe = ref<PendingAutoProbe | null>(null);

const testingIds = ref<Record<string, boolean>>({});
const testResults = ref<Record<string, ConnectorsTestResult | undefined>>({});
const expandedToolIds = ref<Record<string, boolean>>({});
const localBusyBotIds = ref<Readonly<Record<string, boolean>>>({});

const effectiveBusyBotIds = computed<Readonly<Record<string, boolean>>>(() => ({
  ...localBusyBotIds.value,
  ...props.busyBotIds,
}));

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
      ? '请填入访问令牌（直接粘贴即可，自动补 Bearer），保存后将自动加密并挂载给发起请求的 Bot。'
      : '确认地址后点击保存即可自动挂载给发起请求的 Bot。',
  };
}

watch(
  () => [props.open, props.pendingSetup] as const,
  ([isOpen, setup]) => {
    confirmingDeleteId.value = null;
    localError.value = null;
    if (!isOpen) {
      pendingAutoProbe.value = null;
      return;
    }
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

watch(
  () => props.connectors,
  (next, prev) => {
    const target = pendingAutoProbe.value;
    if (!target || !props.testConnector) return;
    const prevIds = new Set((prev ?? []).map((c) => c.id));
    const added = next.find(
      (c) =>
        !prevIds.has(c.id) &&
        ((target.slug && c.slug === target.slug) ||
          c.url === target.url ||
          c.name === target.name),
    );
    if (added && added.authType !== 'oauth2') {
      pendingAutoProbe.value = null;
      void runConnectorTest(added.id);
    }
  },
);

function openCreateForm(template?: ConnectorCatalogTemplate): void {
  confirmingDeleteId.value = null;
  localError.value = null;
  editingConnector.value = null;
  activeTemplate.value = template ?? null;
  mode.value = 'form';
}

function openEditForm(connector: McpConnectorDto): void {
  confirmingDeleteId.value = null;
  localError.value = null;
  editingConnector.value = connector;
  activeTemplate.value = null;
  mode.value = 'form';
}

async function handleFormSubmit(payload: {
  connectorId?: string;
  name: string;
  slug?: string;
  transport?: McpConnectorTransport;
  url: string;
  headers?: Record<string, string>;
  approvalMode: McpConnectorApprovalMode;
}): Promise<void> {
  if (payload.connectorId) {
    const connectorId = payload.connectorId;
    const updatePayload = {
      connectorId,
      name: payload.name,
      ...(payload.transport ? { transport: payload.transport } : {}),
      url: payload.url,
      ...(payload.headers ? { headers: payload.headers } : {}),
      approvalMode: payload.approvalMode,
    };
    if (props.saveConnectorUpdate) {
      const ok = await props.saveConnectorUpdate(updatePayload);
      if (!ok) return;
      mode.value = 'overview';
      void runConnectorTest(connectorId);
      return;
    }
    emit('updateConnector', {
      ...updatePayload,
      onSuccess: () => {
        void runConnectorTest(connectorId);
      },
    });
    mode.value = 'overview';
  } else {
    pendingAutoProbe.value = {
      slug: payload.slug,
      url: payload.url,
      name: payload.name,
    };
    emit('createConnector', {
      name: payload.name,
      ...(payload.slug ? { slug: payload.slug } : {}),
      ...(payload.transport ? { transport: payload.transport } : {}),
      url: payload.url,
      ...(payload.headers ? { headers: payload.headers } : {}),
      approvalMode: payload.approvalMode,
      ...(props.pendingSetup?.botId
        ? { mountBotId: props.pendingSetup.botId }
        : {}),
    });
    mode.value = 'overview';
  }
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

function confirmDelete(connectorId: string): void {
  confirmingDeleteId.value = null;
  emit('deleteConnector', connectorId);
}

async function handleToggleBotMount(
  connectorId: string,
  botId: string,
): Promise<void> {
  if (effectiveBusyBotIds.value[botId]) return;
  const bot = props.bots.find((b) => b.id === botId);
  if (!bot) return;
  const current = bot.connectorIds ?? [];
  const connectorIds = current.includes(connectorId)
    ? current.filter((id) => id !== connectorId)
    : [...current, connectorId];
  localError.value = null;
  emit('setBotConnectors', { botId, connectorIds });
  if (!props.setBotConnectors) return;
  localBusyBotIds.value = { ...localBusyBotIds.value, [botId]: true };
  try {
    await props.setBotConnectors(botId, connectorIds);
  } catch (err) {
    localError.value =
      err instanceof Error ? err.message : '更新 Bot 连接器挂载失败，请重试';
  } finally {
    const { [botId]: _removed, ...rest } = localBusyBotIds.value;
    localBusyBotIds.value = rest;
  }
}

async function handleQuickTemplate(
  template: ConnectorCatalogTemplate,
): Promise<void> {
  if (installedSlugs.value.has(template.slug)) return;
  localError.value = null;

  if (!template.requiresAuth) {
    pendingAutoProbe.value = {
      slug: template.slug,
      url: template.url,
      name: template.name,
    };
    emit('createConnector', {
      name: template.name,
      slug: template.slug,
      transport: template.transport,
      url: template.url,
      approvalMode: 'write_only',
    });
    return;
  }

  if (template.authType === 'oauth2' && props.startOAuth) {
    if (startingTemplateId.value) return;
    startingTemplateId.value = template.id;
    try {
      const clientOrigin = resolveOAuthClientOrigin(props.oauthCallbackOrigin);
      const res = await props.startOAuth({
        name: template.name,
        slug: template.slug,
        transport: template.transport,
        url: template.url,
        approvalMode: 'write_only',
        ...(clientOrigin ? { clientOrigin } : {}),
      });
      if (typeof window !== 'undefined') {
        window.open(res.authorizationUrl, '_blank', 'noopener,noreferrer');
      }
    } catch (err) {
      localError.value =
        err instanceof Error ? err.message : '发起 OAuth 授权失败，请重试';
    } finally {
      startingTemplateId.value = null;
    }
    return;
  }

  openCreateForm(template);
}

async function handleReauthorize(connectorId: string): Promise<void> {
  if (!props.startOAuth) return;
  const clientOrigin = resolveOAuthClientOrigin(props.oauthCallbackOrigin);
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
              v-if="mode !== 'overview'"
              type="button"
              data-testid="connector-modal-back-btn"
              class="rounded-pill px-2 py-1 text-xs text-ink-secondary hover:bg-[var(--glass-item-hover)] hover:text-ink transition-colors"
              @click="mode = 'overview'"
            >
              ← 返回
            </button>
            <h2 class="text-sm font-semibold text-ink">
              {{
                mode === 'google_workspace'
                  ? 'Google Workspace'
                  : mode === 'form'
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
            v-if="props.error || localError"
            data-testid="connector-modal-error"
            class="rounded-item bg-danger-soft px-3 py-2 text-xs text-danger-foreground ring-1 ring-inset ring-danger/25"
          >
            {{ localError || props.error }}
          </div>

          <template v-if="mode === 'overview'">
            <p class="text-xs text-ink-secondary leading-relaxed">
              管理账号级的远程 MCP 连接与加密凭据；也可以直接在对话里粘贴 mcp.json 或告诉 Bot（如「帮我挂上 GitHub」）由 Bot 自动配置与挂载。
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
                <ConnectorCardItem
                  v-for="connector in props.connectors"
                  :key="connector.id"
                  :connector="connector"
                  :bots="props.bots"
                  :busy-bot-ids="effectiveBusyBotIds"
                  :can-test="Boolean(props.testConnector)"
                  :is-testing="Boolean(testingIds[connector.id])"
                  :test-result="testResults[connector.id]"
                  :tools-expanded="Boolean(expandedToolIds[connector.id])"
                  :confirming-delete="confirmingDeleteId === connector.id"
                  :can-start-o-auth="Boolean(props.startOAuth)"
                  :can-revoke-o-auth="Boolean(props.revokeOAuth)"
                  @test="void runConnectorTest(connector.id)"
                  @edit="openEditForm(connector)"
                  @toggle-enabled="
                    emit('updateConnector', {
                      connectorId: connector.id,
                      enabled: !connector.enabled,
                    })
                  "
                  @request-delete="confirmingDeleteId = connector.id"
                  @cancel-delete="confirmingDeleteId = null"
                  @confirm-delete="confirmDelete(connector.id)"
                  @reauthorize="void handleReauthorize(connector.id)"
                  @revoke-o-auth="void props.revokeOAuth?.(connector.id)"
                  @toggle-tools="toggleToolsExpand(connector.id)"
                  @toggle-bot-mount="(botId) => void handleToggleBotMount(connector.id, botId)"
                />
              </div>
            </section>

            <ConnectorCatalogSection
              :has-installed-connectors="props.connectors.length > 0"
              :installed-slugs="installedSlugs"
              :starting-template-id="startingTemplateId"
              @open-custom="openCreateForm()"
              @open-google-workspace="mode = 'google_workspace'"
              @select-template="(tpl) => void handleQuickTemplate(tpl)"
            />
          </template>

          <GoogleWorkspacePickerView
            v-if="mode === 'google_workspace'"
            :connectors="props.connectors"
            :oauth-providers-configured="props.oauthProvidersConfigured"
            :oauth-callback-origin="props.oauthCallbackOrigin"
            :start-o-auth="props.startOAuth"
          />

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
            :oauth-providers-configured="props.oauthProvidersConfigured"
            :oauth-callback-origin="props.oauthCallbackOrigin"
            :test-connector="props.testConnector"
            :startOAuth="props.startOAuth"
            @submit="handleFormSubmit"
            @oauth-started="mode = 'overview'"
          />
        </div>
      </div>
    </div>
  </Transition>
</template>
