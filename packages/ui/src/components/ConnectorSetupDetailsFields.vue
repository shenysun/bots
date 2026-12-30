<script setup lang="ts">
import type {
  McpConnectorApprovalMode,
  McpConnectorTransport,
} from '@bots/protocol';

const props = defineProps<{
  name: string;
  headerKey: string;
  transport: McpConnectorTransport;
  url: string;
  approvalMode: McpConnectorApprovalMode;
}>();

const emit = defineEmits<{
  'update:name': [value: string];
  'update:headerKey': [value: string];
  'update:transport': [value: McpConnectorTransport];
  'update:url': [value: string];
  'update:approvalMode': [value: McpConnectorApprovalMode];
}>();
</script>

<template>
  <div class="space-y-2 pt-1 border-t border-hairline">
    <div class="grid grid-cols-1 sm:grid-cols-2 gap-2">
      <input
        :value="props.name"
        data-testid="connector-inline-name-input"
        type="text"
        placeholder="连接器名称"
        class="rounded-control border border-hairline bg-panel px-2.5 py-1.5 text-xs text-ink focus:outline-none focus:ring-1 focus:ring-accent"
        @input="emit('update:name', ($event.target as HTMLInputElement).value)"
      />
      <input
        :value="props.headerKey"
        data-testid="connector-inline-header-key-input"
        type="text"
        placeholder="Header 键名（如 Authorization）"
        class="rounded-control border border-hairline bg-panel px-2.5 py-1.5 text-xs text-ink font-mono focus:outline-none"
        @input="
          emit('update:headerKey', ($event.target as HTMLInputElement).value)
        "
      />
    </div>
    <div class="grid grid-cols-4 gap-2">
      <select
        :value="props.transport"
        data-testid="connector-inline-transport-select"
        class="rounded-control border border-hairline bg-panel px-2 py-1.5 text-xs text-ink focus:outline-none"
        @change="
          emit(
            'update:transport',
            ($event.target as HTMLSelectElement).value as McpConnectorTransport,
          )
        "
      >
        <option value="http">HTTP</option>
        <option value="sse">SSE</option>
      </select>
      <input
        :value="props.url"
        data-testid="connector-inline-url-input"
        type="url"
        placeholder="https://mcp.example.com/mcp"
        class="col-span-3 rounded-control border border-hairline bg-panel px-2.5 py-1.5 text-xs text-ink font-mono focus:outline-none focus:ring-1 focus:ring-accent"
        @input="emit('update:url', ($event.target as HTMLInputElement).value)"
      />
    </div>
    <select
      :value="props.approvalMode"
      data-testid="connector-inline-approval-select"
      class="w-full rounded-control border border-hairline bg-panel px-2.5 py-1.5 text-xs text-ink focus:outline-none"
      @change="
        emit(
          'update:approvalMode',
          ($event.target as HTMLSelectElement).value as McpConnectorApprovalMode,
        )
      "
    >
      <option value="write_only">审批策略：写操作需审批（推荐）</option>
      <option value="always_ask">审批策略：每次均需审批</option>
      <option value="auto_allow">审批策略：自动放行</option>
    </select>
  </div>
</template>
