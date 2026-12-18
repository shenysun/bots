<script setup lang="ts">
import { computed, ref } from 'vue';
import {
  parseMcpJson,
  type ParsedMcpConnectorEntry,
} from '../utils/parseMcpJson.js';

const emit = defineEmits<{
  fillForm: [entry: ParsedMcpConnectorEntry];
  importJson: [entries: ParsedMcpConnectorEntry[]];
}>();

const jsonDraft = ref('');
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

function applySingleJsonToForm(): void {
  const res = parseMcpJson(jsonDraft.value);
  if (res.ok && res.entries.length > 0) {
    emit('fillForm', res.entries[0]!);
  }
}

function handleImportJson(): void {
  const res = parseMcpJson(jsonDraft.value);
  if (res.ok) {
    emit('importJson', res.entries);
  }
}
</script>

<template>
  <div data-testid="connector-json-view" class="space-y-3">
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
</template>
