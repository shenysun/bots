<script setup lang="ts">
import { computed, ref } from 'vue';
import type {
  ConnectorOAuthScopeLevel,
  ConnectorsOAuthStartParams,
  ConnectorsOAuthStartResult,
  McpConnectorDto,
  OAuthConfiguredProvider,
} from '@bots/protocol';
import {
  GOOGLE_WORKSPACE_PRESETS,
  resolveOAuthClientOrigin,
  type ConnectorCatalogTemplate,
} from '../utils/connectorCatalog.js';
import GoogleWorkspaceOAuthSection from './GoogleWorkspaceOAuthSection.vue';

const props = withDefaults(
  defineProps<{
    connectors: readonly McpConnectorDto[];
    oauthProvidersConfigured?: readonly OAuthConfiguredProvider[];
    oauthCallbackOrigin?: string;
    startOAuth?: (
      input: ConnectorsOAuthStartParams,
    ) => Promise<ConnectorsOAuthStartResult>;
  }>(),
  {
    oauthProvidersConfigured: () => [],
    oauthCallbackOrigin: undefined,
    startOAuth: undefined,
  },
);

const scopeLevel = ref<ConnectorOAuthScopeLevel>('read_only');
const clientId = ref('');
const clientSecret = ref('');
const startingPresetId = ref<string | null>(null);
const localError = ref<string | null>(null);

const isProviderConfigured = computed(() =>
  props.oauthProvidersConfigured.includes('google_workspace'),
);

const connectorBySlug = computed(() => {
  const map = new Map<string, McpConnectorDto>();
  for (const connector of props.connectors) {
    map.set(connector.slug, connector);
  }
  return map;
});

async function handleAuthorize(preset: ConnectorCatalogTemplate): Promise<void> {
  if (!props.startOAuth || startingPresetId.value) return;
  const trimmedClientId = clientId.value.trim();
  const trimmedClientSecret = clientSecret.value.trim();
  const existing = connectorBySlug.value.get(preset.slug);

  if (!isProviderConfigured.value && !trimmedClientId) {
    localError.value =
      '当前服务未预配置 Google OAuth，请先填写你的 Google Cloud OAuth Client ID';
    return;
  }

  localError.value = null;
  startingPresetId.value = preset.id;
  try {
    const clientOrigin = resolveOAuthClientOrigin(props.oauthCallbackOrigin);
    const scope = preset.oauthScopes?.[scopeLevel.value];
    const params: ConnectorsOAuthStartParams = existing
      ? {
          connectorId: existing.id,
          ...(clientOrigin ? { clientOrigin } : {}),
          ...(scope ? { scope } : {}),
          ...(trimmedClientId ? { clientId: trimmedClientId } : {}),
          ...(trimmedClientSecret ? { clientSecret: trimmedClientSecret } : {}),
        }
      : {
          name: preset.name,
          slug: preset.slug,
          transport: preset.transport,
          url: preset.url,
          approvalMode: preset.defaultApprovalMode ?? 'write_only',
          ...(clientOrigin ? { clientOrigin } : {}),
          ...(scope ? { scope } : {}),
          ...(trimmedClientId ? { clientId: trimmedClientId } : {}),
          ...(trimmedClientSecret ? { clientSecret: trimmedClientSecret } : {}),
        };
    const res = await props.startOAuth(params);
    if (typeof window !== 'undefined') {
      window.open(res.authorizationUrl, '_blank', 'noopener,noreferrer');
    }
  } catch (err) {
    localError.value =
      err instanceof Error ? err.message : '发起 Google OAuth 授权失败，请重试';
  } finally {
    startingPresetId.value = null;
  }
}

function buttonLabel(preset: ConnectorCatalogTemplate): string {
  const existing = connectorBySlug.value.get(preset.slug);
  if (existing?.oauthStatus === 'connected') return '已连接';
  if (startingPresetId.value === preset.id) return '正在发起授权…';
  if (existing) return '重新授权';
  return isProviderConfigured.value ? '一键 OAuth 授权' : '使用自定义凭据授权';
}
</script>

<template>
  <section data-testid="google-workspace-picker" class="space-y-4">
    <p class="text-xs text-ink-secondary leading-relaxed">
      选择需要连接的 Google Workspace 应用。每个应用作为独立 MCP 连接器保存与挂载，使用官方 <code class="font-mono">/mcp/v1self</code> 远程端点。
    </p>

    <div
      v-if="localError"
      data-testid="google-workspace-picker-error"
      role="alert"
      class="rounded-item bg-danger-soft px-3 py-2 text-xs text-danger-foreground ring-1 ring-inset ring-danger/25"
    >
      {{ localError }}
    </div>

    <GoogleWorkspaceOAuthSection
      v-model:scope-level="scopeLevel"
      v-model:client-id="clientId"
      v-model:client-secret="clientSecret"
      :is-provider-configured="isProviderConfigured"
      :callback-origin="props.oauthCallbackOrigin"
    />

    <div class="grid grid-cols-1 sm:grid-cols-2 gap-2.5">
      <div
        v-for="preset in GOOGLE_WORKSPACE_PRESETS"
        :key="preset.id"
        :data-testid="`google-workspace-app-${preset.id}`"
        class="rounded-item border border-hairline bg-code p-3 flex flex-col justify-between gap-2.5"
      >
        <div class="space-y-1">
          <div class="flex items-center justify-between gap-2">
            <span class="text-xs font-semibold text-ink">{{ preset.name }}</span>
            <span
              class="rounded-pill px-1.5 py-0.5 text-[10px]"
              :class="
                connectorBySlug.get(preset.slug)?.oauthStatus === 'connected'
                  ? 'bg-ok-soft text-ok-foreground'
                  : 'bg-accent-soft text-accent'
              "
            >
              {{
                connectorBySlug.get(preset.slug)?.oauthStatus === 'connected'
                  ? '已连接'
                  : connectorBySlug.has(preset.slug)
                    ? '待授权'
                    : '未连接'
              }}
            </span>
          </div>
          <p class="text-[11px] text-ink-secondary leading-relaxed">
            {{ preset.description }}
          </p>
        </div>
        <button
          type="button"
          :disabled="
            !props.startOAuth ||
            connectorBySlug.get(preset.slug)?.oauthStatus === 'connected' ||
            startingPresetId !== null
          "
          :data-testid="`google-workspace-connect-${preset.id}`"
          class="w-full rounded-pill py-1.5 text-[11px] font-medium transition-opacity"
          :class="
            connectorBySlug.get(preset.slug)?.oauthStatus === 'connected'
              ? 'bg-ink/[0.06] text-ink-muted cursor-not-allowed'
              : 'bg-accent text-accent-foreground hover:opacity-90 disabled:opacity-50'
          "
          @click="void handleAuthorize(preset)"
        >
          {{ buttonLabel(preset) }}
        </button>
      </div>
    </div>
  </section>
</template>
