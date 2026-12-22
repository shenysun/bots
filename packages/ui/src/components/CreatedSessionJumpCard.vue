<script setup lang="ts">
import type { BotDto } from '@bots/protocol';
import type { CreatedSessionJumpTarget } from '../utils/createdSessionJump.js';
import BotAvatar from './BotAvatar.vue';
import GroupAvatar from './GroupAvatar.vue';

const props = defineProps<{
  targets: readonly CreatedSessionJumpTarget[];
  bots: readonly BotDto[];
}>();

const emit = defineEmits<{
  selectSession: [sessionId: string];
}>();

function membersForGroup(memberBotIds: readonly string[]): BotDto[] {
  const byId = new Map(props.bots.map((b) => [b.id, b] as const));
  const members: BotDto[] = [];
  for (const id of memberBotIds) {
    const bot = byId.get(id);
    if (bot) members.push(bot);
  }
  return members;
}
</script>

<template>
  <div v-if="props.targets.length > 0" class="flex flex-wrap gap-2 pt-1">
    <button
      v-for="target in props.targets"
      :key="target.kind === 'bot' ? target.bot.id : target.group.id"
      type="button"
      :data-testid="`created-session-jump-card-${target.kind === 'bot' ? target.bot.id : target.group.id}`"
      class="liquid-glass rounded-item px-3 py-2 flex items-center gap-2.5 text-left border border-hairline hover:bg-[var(--glass-item-hover)] transition-colors duration-150 ease-liquid max-w-full"
      @click="
        emit(
          'selectSession',
          target.kind === 'bot' ? target.bot.id : target.group.id,
        )
      "
    >
      <BotAvatar
        v-if="target.kind === 'bot'"
        :bot-id="target.bot.id"
        :name="target.bot.name"
        size="sm"
      />
      <GroupAvatar
        v-else
        :name="target.group.name"
        :members="membersForGroup(target.group.memberBotIds)"
        size="sm"
      />
      <div class="min-w-0 flex-1">
        <div class="text-xs font-semibold text-ink truncate">
          {{ target.kind === 'bot' ? target.bot.name : target.group.name }}
        </div>
        <div class="text-[11px] text-ink-secondary truncate">
          {{
            target.kind === 'bot'
              ? target.bot.description || '已创建专项 Bot'
              : target.group.description ||
                `${target.group.memberBotIds.length} 位成员的协作群组`
          }}
        </div>
      </div>
      <span
        class="shrink-0 rounded-pill bg-accent-soft px-2.5 py-1 text-[11px] font-medium text-accent"
      >
        {{ target.kind === 'bot' ? '打开对话 →' : '进入群组 →' }}
      </span>
    </button>
  </div>
</template>
