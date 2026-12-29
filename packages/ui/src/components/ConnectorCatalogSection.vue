<script setup lang="ts">
import { computed } from 'vue';
import {
  GOOGLE_WORKSPACE_PRESETS,
  STANDALONE_CONNECTOR_CATALOG,
  type ConnectorCatalogTemplate,
} from '../utils/connectorCatalog.js';

const props = defineProps<{
  hasInstalledConnectors: boolean;
  installedSlugs: ReadonlySet<string>;
  startingTemplateId: string | null;
}>();

const emit = defineEmits<{
  openCustom: [];
  openGoogleWorkspace: [];
  selectTemplate: [template: ConnectorCatalogTemplate];
}>();

const installedWorkspaceCount = computed(
  () =>
    GOOGLE_WORKSPACE_PRESETS.filter((preset) =>
      props.installedSlugs.has(preset.slug),
    ).length,
);
</script>

<template>
  <section class="space-y-2.5" data-testid="connector-catalog">
    <div class="flex items-center justify-between">
      <div class="text-[11px] font-medium uppercase tracking-wider text-ink-muted">
        常用官方 MCP 目录
      </div>
      <button
        v-if="!props.hasInstalledConnectors"
        type="button"
        data-testid="connector-custom-add-btn"
        class="rounded-pill bg-accent-soft px-2.5 py-1 text-[11px] font-medium text-accent hover:opacity-90 transition-opacity"
        @click="emit('openCustom')"
      >
        + 自定义 MCP
      </button>
    </div>

    <div class="grid grid-cols-1 sm:grid-cols-2 gap-2.5">
      <div
        data-testid="connector-template-google_workspace"
        class="rounded-item border border-hairline bg-code p-3 flex flex-col justify-between gap-2.5"
      >
        <div class="space-y-1">
          <div class="flex items-center justify-between gap-2">
            <span class="text-xs font-semibold text-ink">Google Workspace</span>
            <span
              class="rounded-pill px-1.5 py-0.5 text-[10px]"
              :class="
                installedWorkspaceCount > 0
                  ? 'bg-ok-soft text-ok-foreground'
                  : 'bg-accent-soft text-accent'
              "
            >
              {{
                installedWorkspaceCount > 0
                  ? `已添加 ${installedWorkspaceCount}/${GOOGLE_WORKSPACE_PRESETS.length}`
                  : 'OAuth 登录'
              }}
            </span>
          </div>
          <p class="text-[11px] text-ink-secondary leading-relaxed">
            连接官方 Google Calendar 与 Gmail 远程 MCP，按应用独立授权，默认只读权限。
          </p>
        </div>
        <button
          type="button"
          data-testid="connector-template-add-google_workspace"
          class="w-full rounded-pill py-1.5 text-[11px] font-medium transition-opacity bg-accent text-accent-foreground hover:opacity-90"
          @click="emit('openGoogleWorkspace')"
        >
          {{
            installedWorkspaceCount >= GOOGLE_WORKSPACE_PRESETS.length
              ? '管理应用'
              : '选择应用'
          }}
        </button>
      </div>

      <div
        v-for="tpl in STANDALONE_CONNECTOR_CATALOG"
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
          :disabled="
            props.installedSlugs.has(tpl.slug) ||
            props.startingTemplateId === tpl.id
          "
          :data-testid="`connector-template-add-${tpl.id}`"
          class="w-full rounded-pill py-1.5 text-[11px] font-medium transition-opacity"
          :class="
            props.installedSlugs.has(tpl.slug)
              ? 'bg-ink/[0.06] text-ink-muted cursor-not-allowed'
              : 'bg-accent text-accent-foreground hover:opacity-90 disabled:opacity-50'
          "
          @click="emit('selectTemplate', tpl)"
        >
          {{
            props.installedSlugs.has(tpl.slug)
              ? '已添加'
              : props.startingTemplateId === tpl.id
                ? '正在发起授权…'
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
