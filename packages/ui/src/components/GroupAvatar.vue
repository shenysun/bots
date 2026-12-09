<script setup lang="ts">
import { computed } from 'vue';
import type { BotDto } from '@bots/protocol';
import BotAvatar from './BotAvatar.vue';
import type { BotVisualState } from '../utils/botVisualState.js';

export type GroupAvatarSize = 'xs' | 'sm' | 'md' | 'lg' | 'xl';

const CONTAINER_SIZES: Readonly<Record<GroupAvatarSize, string>> = {
  xs: 'w-5 h-5',
  sm: 'w-7 h-7',
  md: 'w-8 h-8',
  lg: 'w-11 h-11',
  xl: 'w-[68px] h-[68px]',
};

const ORB_PIXEL_SIZES: Readonly<Record<GroupAvatarSize, string>> = {
  xs: 'w-[10px] h-[10px]',
  sm: 'w-[13px] h-[13px]',
  md: 'w-[15px] h-[15px]',
  lg: 'w-[20px] h-[20px]',
  xl: 'w-[30px] h-[30px]',
};

const props = withDefaults(
  defineProps<{
    name?: string;
    members: readonly BotDto[];
    activeBotId?: string | null;
    state?: BotVisualState;
    size?: GroupAvatarSize;
  }>(),
  {
    name: 'Group',
    activeBotId: null,
    state: 'idle',
    size: 'md',
  },
);

const visibleMembers = computed(() => props.members.slice(0, 3));
const containerClass = computed(() => CONTAINER_SIZES[props.size]);
const orbSizeClass = computed(() => ORB_PIXEL_SIZES[props.size]);

function memberState(botId: string): BotVisualState {
  if (props.activeBotId && props.activeBotId === botId) {
    return props.state;
  }
  if (!props.activeBotId && props.state !== 'idle') {
    return props.state;
  }
  return 'idle';
}

function positionClass(index: number, count: number): string {
  if (count === 1) {
    return 'top-1/2 left-1/2 -translate-x-1/2 -translate-y-1/2';
  }
  if (count === 2) {
    return index === 0
      ? 'top-[22%] left-[14%]'
      : 'bottom-[16%] right-[14%]';
  }
  // 3-orb triangular (品字形) cluster
  if (index === 0) {
    return 'top-[9%] left-1/2 -translate-x-1/2 z-10';
  }
  if (index === 1) {
    return 'bottom-[11%] left-[10%]';
  }
  return 'bottom-[11%] right-[10%]';
}
</script>

<template>
  <span
    class="relative inline-flex items-center justify-center shrink-0 rounded-pill liquid-glass select-none overflow-visible"
    :class="containerClass"
    :data-state="props.state"
    :aria-label="props.name"
    role="img"
  >
    <span
      v-for="(member, idx) in visibleMembers"
      :key="member.id"
      class="absolute inline-flex items-center justify-center"
      :class="[positionClass(idx, visibleMembers.length), orbSizeClass]"
    >
      <BotAvatar
        :bot-id="member.id"
        :name="member.name"
        :state="memberState(member.id)"
        class="!w-full !h-full"
      />
    </span>
    <span
      v-if="visibleMembers.length === 0"
      class="text-[10px] font-semibold text-accent"
      aria-hidden="true"
    >
      G
    </span>
  </span>
</template>
