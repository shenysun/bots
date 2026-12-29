<script setup lang="ts">
import { computed, ref } from 'vue';
import type { ConnectorOAuthScopeLevel } from '@bots/protocol';
import { buildOAuthCallbackUri } from '../utils/connectorCatalog.js';

const props = withDefaults(
  defineProps<{
    scopeLevel: ConnectorOAuthScopeLevel;
    clientId: string;
    clientSecret: string;
    isProviderConfigured: boolean;
    showScopeSelector?: boolean;
    callbackOrigin?: string;
    compact?: boolean;
  }>(),
  {
    showScopeSelector: true,
    callbackOrigin: undefined,
    compact: false,
  },
);

const emit = defineEmits<{
  'update:scopeLevel': [value: ConnectorOAuthScopeLevel];
  'update:clientId': [value: string];
  'update:clientSecret': [value: string];
}>();

const copiedCallback = ref(false);
const callbackUri = computed(() => buildOAuthCallbackUri(props.callbackOrigin));

async function copyCallbackUri(): Promise<void> {
  if (typeof navigator === 'undefined' || !navigator.clipboard?.writeText) {
    return;
  }
  try {
    await navigator.clipboard.writeText(callbackUri.value);
    copiedCallback.value = true;
    setTimeout(() => {
      copiedCallback.value = false;
    }, 1500);
  } catch {
    // Clipboard unavailable in headless/non-secure context
  }
}
</script>

<template>
  <div
    data-testid="google-workspace-oauth-section"
    :class="props.compact ? 'space-y-2.5' : 'space-y-3'"
  >
    <!-- OAuth Scope Selector (distinct from Bots write_only approvalMode) -->
    <div
      v-if="props.showScopeSelector"
      data-testid="google-workspace-scope-selector"
      class="rounded-item border border-hairline bg-code p-3 space-y-2"
    >
      <div class="flex items-center justify-between gap-2 flex-wrap">
        <span class="text-[11px] font-medium text-ink">
          Google OAuth 权限范围
        </span>
        <div class="inline-flex rounded-pill border border-hairline bg-panel p-0.5 gap-0.5">
          <button
            type="button"
            data-testid="google-workspace-scope-read-only"
            :aria-pressed="props.scopeLevel === 'read_only'"
            class="rounded-pill px-2.5 py-0.5 text-[11px] font-medium transition-colors"
            :class="
              props.scopeLevel === 'read_only'
                ? 'bg-accent text-accent-foreground'
                : 'text-ink-secondary hover:text-ink'
            "
            @click="emit('update:scopeLevel', 'read_only')"
          >
            只读（推荐）
          </button>
          <button
            type="button"
            data-testid="google-workspace-scope-read-write"
            :aria-pressed="props.scopeLevel === 'read_write'"
            class="rounded-pill px-2.5 py-0.5 text-[11px] font-medium transition-colors"
            :class="
              props.scopeLevel === 'read_write'
                ? 'bg-accent text-accent-foreground'
                : 'text-ink-secondary hover:text-ink'
            "
            @click="emit('update:scopeLevel', 'read_write')"
          >
            读写
          </button>
        </div>
      </div>
      <p class="text-[11px] text-ink-muted leading-relaxed">
        此处为 Google 账号授予的 OAuth Scope（由 Google 侧强制限制），与 Bots 的工具审批策略（默认 <code class="font-mono">write_only</code> 写操作需人工确认）相互独立。
      </p>
    </div>

    <!-- Server-configured one-click badge OR upfront BYO Google Cloud OAuth prerequisite -->
    <div
      v-if="props.isProviderConfigured"
      data-testid="google-workspace-one-click-badge"
      class="rounded-item bg-ok-soft/50 px-3 py-2 text-[11px] text-ok-foreground flex items-center justify-between gap-2"
    >
      <span>服务端已配置 Google OAuth 客户端，支持一键 OAuth 授权。</span>
    </div>

    <div
      v-else
      data-testid="google-workspace-byo-section"
      class="rounded-item border border-hairline bg-code p-3 space-y-2.5 text-[11px]"
    >
      <div class="space-y-1">
        <div class="font-medium text-ink">
          需先准备自有 Google Cloud OAuth 2.0 Web Client
        </div>
        <p class="text-ink-secondary leading-relaxed">
          Google Workspace 官方 MCP 不支持动态客户端注册（DCR），请在 Google Cloud Console 创建 OAuth 2.0 Web Client，勾选 <strong>AI 代理客户端（AI-powered agent）</strong> 标记，并将下方回调地址添加到 Authorized redirect URIs：
        </p>
      </div>

      <div class="flex items-center gap-2 rounded-control border border-hairline bg-panel px-2.5 py-1.5">
        <code
          data-testid="google-workspace-callback-uri"
          class="flex-1 text-[11px] font-mono text-ink break-all select-all"
        >
          {{ callbackUri }}
        </code>
        <button
          type="button"
          data-testid="google-workspace-copy-callback-btn"
          class="shrink-0 rounded-pill px-2 py-0.5 text-[10px] text-accent hover:bg-accent-soft transition-colors"
          @click="void copyCallbackUri()"
        >
          {{ copiedCallback ? '已复制' : '复制' }}
        </button>
      </div>

      <div class="grid grid-cols-1 sm:grid-cols-2 gap-2">
        <input
          :value="props.clientId"
          data-testid="google-workspace-client-id-input"
          type="text"
          autocomplete="off"
          placeholder="Google OAuth Client ID（必填）"
          class="rounded-control border border-hairline bg-panel px-2.5 py-1.5 text-xs text-ink font-mono placeholder:text-ink-muted focus:outline-none focus:ring-1 focus:ring-accent"
          @input="
            emit('update:clientId', ($event.target as HTMLInputElement).value)
          "
        />
        <input
          :value="props.clientSecret"
          data-testid="google-workspace-client-secret-input"
          type="password"
          autocomplete="off"
          placeholder="Google OAuth Client Secret"
          class="rounded-control border border-hairline bg-panel px-2.5 py-1.5 text-xs text-ink font-mono placeholder:text-ink-muted focus:outline-none focus:ring-1 focus:ring-accent"
          @input="
            emit(
              'update:clientSecret',
              ($event.target as HTMLInputElement).value,
            )
          "
        />
      </div>
    </div>

    <!-- Pre-consent retention & compliance notice -->
    <div
      data-testid="google-workspace-retention-notice"
      class="rounded-item bg-accent-soft/45 px-3 py-2 text-[11px] text-ink-secondary leading-relaxed space-y-0.5"
    >
      <div class="font-medium text-ink">授权前隐私与数据保留说明</div>
      <p>
        <template v-if="props.showScopeSelector">默认申请只读权限；</template>凡调用 Google Workspace 工具的回合，Bots 会自动禁用 Mem0 记忆提取，不将邮件或日程写入长期记忆。请注意：当前对话记录（Transcript）尚未启用全局 30 天自动过期清理（删除 1v1 Bot 亦可能保留历史记录），请按自身合规要求授权使用。
      </p>
    </div>
  </div>
</template>
