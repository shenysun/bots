<script setup lang="ts">
import { computed, useId } from 'vue';
import {
  resolveBotAppearance,
  type BotVisualState,
} from '../utils/botVisualState.js';

export type BotAvatarSize = 'xs' | 'sm' | 'md' | 'lg' | 'xl';

const SIZE_CLASSES: Readonly<Record<BotAvatarSize, string>> = {
  xs: 'w-5 h-5',
  sm: 'w-6 h-6',
  md: 'w-8 h-8',
  lg: 'w-11 h-11',
  xl: 'w-[68px] h-[68px]',
};

const props = withDefaults(
  defineProps<{
    botId: string;
    name?: string;
    state?: BotVisualState;
    size?: BotAvatarSize;
  }>(),
  {
    name: 'Bot',
    state: 'idle',
    size: 'md',
  },
);

const uid = useId();
const appearance = computed(() => resolveBotAppearance(props.botId));
const sizeClass = computed(() => SIZE_CLASSES[props.size]);

const bodyGradId = computed(() => `bot-body-${uid}`);
const glossGradId = computed(() => `bot-gloss-${uid}`);
const auraGradId = computed(() => `bot-aura-${uid}`);
</script>

<template>
  <span
    class="bot-avatar inline-flex items-center justify-center shrink-0 select-none"
    :class="sizeClass"
    :data-state="props.state"
    :aria-label="props.name"
    role="img"
  >
    <svg
      viewBox="0 0 100 100"
      class="w-full h-full overflow-visible"
      aria-hidden="true"
    >
      <defs>
        <linearGradient :id="bodyGradId" x1="15%" y1="10%" x2="85%" y2="92%">
          <stop offset="0%" :stop-color="appearance.colorA" />
          <stop offset="100%" :stop-color="appearance.colorB" />
        </linearGradient>
        <linearGradient :id="glossGradId" x1="20%" y1="0%" x2="80%" y2="100%">
          <stop offset="0%" stop-color="#ffffff" stop-opacity="0.72" />
          <stop offset="45%" stop-color="#ffffff" stop-opacity="0.14" />
          <stop offset="100%" stop-color="#ffffff" stop-opacity="0" />
        </linearGradient>
        <radialGradient :id="auraGradId" cx="50%" cy="50%" r="50%">
          <stop offset="0%" :stop-color="appearance.colorA" stop-opacity="0.48" />
          <stop offset="100%" :stop-color="appearance.colorB" stop-opacity="0" />
        </radialGradient>
      </defs>

      <!-- Soft ambient aura -->
      <circle
        class="bot-aura"
        cx="50"
        cy="50"
        r="44"
        :fill="`url(#${auraGradId})`"
      />

      <!-- Approval / Done / Error radar ripple -->
      <circle
        class="bot-ripple"
        cx="50"
        cy="50"
        r="34"
        fill="none"
        stroke-width="3"
      />

      <!-- Thinking / Working orbital ring -->
      <g class="bot-orbit">
        <circle
          cx="50"
          cy="50"
          r="40"
          fill="none"
          :stroke="appearance.colorA"
          stroke-width="2"
          stroke-dasharray="18 14"
          stroke-linecap="round"
          opacity="0.78"
        />
        <circle cx="50" cy="10" r="3.6" :fill="appearance.colorA" />
      </g>

      <!-- Main Living Body -->
      <g class="bot-body-group">
        <!-- Geometric Silhouette -->
        <circle
          v-if="appearance.shape === 'orb'"
          cx="50"
          cy="50"
          r="31"
          :fill="`url(#${bodyGradId})`"
        />
        <rect
          v-else-if="appearance.shape === 'squircle'"
          x="20"
          y="20"
          width="60"
          height="60"
          rx="20"
          :fill="`url(#${bodyGradId})`"
        />
        <path
          v-else-if="appearance.shape === 'drop'"
          d="M50 17 C67 17 81 33 81 52 C81 69 67 82 50 82 C33 82 19 69 19 52 C19 33 33 17 50 17 Z"
          :fill="`url(#${bodyGradId})`"
        />
        <polygon
          v-else-if="appearance.shape === 'crystal'"
          points="50,16 80,34 80,66 50,84 20,66 20,34"
          stroke-linejoin="round"
          :fill="`url(#${bodyGradId})`"
        />
        <rect
          v-else
          x="22"
          y="18"
          width="56"
          height="64"
          rx="28"
          :fill="`url(#${bodyGradId})`"
        />

        <!-- Liquid Glass Top Specular Highlight -->
        <ellipse
          cx="43"
          cy="32"
          rx="18"
          ry="10"
          transform="rotate(-14 43 32)"
          :fill="`url(#${glossGradId})`"
        />

        <!-- Eyes: Normal (Idle / Thinking / Working / Approval) -->
        <g class="bot-eyes-normal">
          <circle cx="39" cy="51" r="4.1" fill="#ffffff" />
          <circle cx="61" cy="51" r="4.1" fill="#ffffff" />
          <circle cx="40.2" cy="49.8" r="1.3" :fill="appearance.colorB" opacity="0.55" />
          <circle cx="62.2" cy="49.8" r="1.3" :fill="appearance.colorB" opacity="0.55" />
        </g>

        <!-- Eyes: Happy Arcs (Done) -->
        <g class="bot-eyes-happy" fill="none" stroke="#ffffff" stroke-width="3.4" stroke-linecap="round">
          <path d="M34 52 Q39 46 44 52" />
          <path d="M56 52 Q61 46 66 52" />
        </g>

        <!-- Eyes: Alert (Error) -->
        <g class="bot-eyes-alert" fill="none" stroke="#ffffff" stroke-width="3.2" stroke-linecap="round">
          <path d="M35 47 L43 55 M43 47 L35 55" />
          <path d="M57 47 L65 55 M65 47 L57 55" />
        </g>
      </g>
    </svg>
  </span>
</template>
