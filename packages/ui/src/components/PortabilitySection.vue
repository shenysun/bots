<script setup lang="ts">
const emit = defineEmits<{
  exportWorkspace: [];
  importBundle: [];
}>();
</script>

<template>
  <section class="space-y-2.5" data-testid="portability-section">
    <div class="text-[11px] font-medium uppercase tracking-wider text-ink-muted">
      工作区配置导入与导出
    </div>
    <div class="rounded-item border border-hairline bg-code p-3 space-y-2.5">
      <p class="text-[11px] leading-relaxed text-ink-secondary">
        将 Bot、技能、群组与例行任务导出为确定性 YAML 配置包用于 Git 备份或跨环境迁移，不包含对话记录、记忆与密钥密文。
      </p>
      <div class="grid grid-cols-2 gap-2">
        <button
          type="button"
          data-testid="workspace-export-btn"
          class="min-h-[38px] md:min-h-0 rounded-pill border border-hairline bg-ink/[0.035] px-3 py-1.5 text-xs font-medium text-ink hover:bg-[var(--glass-item-hover)] transition-colors duration-200 ease-liquid"
          @click="emit('exportWorkspace')"
        >
          导出工作区
        </button>
        <button
          type="button"
          data-testid="workspace-import-btn"
          class="min-h-[38px] md:min-h-0 rounded-pill bg-accent text-accent-foreground px-3 py-1.5 text-xs font-medium shadow-glass-sm hover:opacity-92 transition-all duration-200 ease-liquid"
          @click="emit('importBundle')"
        >
          导入配置包
        </button>
      </div>
    </div>
  </section>
</template>
