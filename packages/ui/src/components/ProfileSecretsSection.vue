<script setup lang="ts">
import type { ExecutionSecretDto } from '@bots/protocol';
import { formatSecretTargetScope } from '../utils/activityFormat.js';

const props = defineProps<{
  mountedSecrets: readonly ExecutionSecretDto[];
  totalCount: number;
}>();

const emit = defineEmits<{
  openSecrets: [];
}>();
</script>

<template>
  <section class="space-y-2.5" data-testid="profile-drawer-secrets">
    <div class="flex items-center justify-between gap-2">
      <div class="flex items-center gap-1.5">
        <span class="text-[11px] font-medium uppercase tracking-wider text-ink-muted">
          已挂载执行密钥
        </span>
        <span
          v-if="props.totalCount > 0"
          data-testid="profile-drawer-secrets-count"
          class="rounded-pill bg-ink/[0.05] px-2 py-0.5 text-[10px] font-medium text-ink-secondary tabular-nums"
        >
          {{ props.mountedSecrets.length }} / {{ props.totalCount }}
        </span>
      </div>
      <button
        type="button"
        data-testid="profile-drawer-manage-secrets-btn"
        class="text-[11px] font-medium text-accent hover:underline"
        @click="emit('openSecrets')"
      >
        管理密钥
      </button>
    </div>

    <div
      v-if="props.mountedSecrets.length === 0"
      data-testid="profile-drawer-secrets-empty"
      class="rounded-item border border-hairline bg-code p-3 text-xs text-ink-muted italic leading-relaxed"
    >
      暂未挂载执行密钥，可在账号与设备设置中按 Bot 挂载加密凭据。
    </div>

    <ul v-else class="space-y-1.5" data-testid="profile-drawer-secrets-list">
      <li
        v-for="secret in props.mountedSecrets"
        :key="secret.id"
        :data-testid="`bot-secret-badge-${secret.id}`"
        class="rounded-item border border-hairline bg-code px-3 py-2.5 space-y-1"
      >
        <div class="flex items-center justify-between gap-2">
          <span class="text-xs font-mono font-medium text-ink truncate">
            {{ secret.name }}
          </span>
          <span
            :data-testid="`bot-secret-scope-${secret.id}`"
            class="rounded-pill border border-hairline bg-ink/[0.03] px-1.5 py-0.5 text-[10px] text-ink-secondary shrink-0"
          >
            {{ formatSecretTargetScope(secret.targetScope) }}
          </span>
        </div>
        <p
          v-if="secret.description"
          class="text-[11px] text-ink-secondary leading-relaxed line-clamp-2"
        >
          {{ secret.description }}
        </p>
      </li>
    </ul>
  </section>
</template>
