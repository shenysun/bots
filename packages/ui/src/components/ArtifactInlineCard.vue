<script setup lang="ts">
import type { ArtifactKind, ArtifactToolCardRef } from '@bots/protocol';
import { ARTIFACT_KIND_LABELS } from '../utils/artifactCards.js';

const props = defineProps<{
  cards: readonly ArtifactToolCardRef[];
  activeArtifactId?: string | null;
  activeArtifactVersion?: number | null;
}>();

const emit = defineEmits<{
  openArtifact: [
    payload: {
      artifactId: string;
      version: number;
      title: string;
      kind: ArtifactKind;
    },
  ];
}>();

function isActiveCard(card: ArtifactToolCardRef): boolean {
  return (
    props.activeArtifactId === card.artifactId &&
    (props.activeArtifactVersion === null ||
      props.activeArtifactVersion === undefined ||
      props.activeArtifactVersion === card.version)
  );
}
</script>

<template>
  <div v-if="props.cards.length > 0" class="flex flex-wrap gap-2 pt-1">
    <button
      v-for="card in props.cards"
      :key="`${card.artifactId}:${card.version}`"
      type="button"
      :data-testid="`artifact-inline-card-${card.artifactId}-v${card.version}`"
      data-artifact-card="true"
      class="liquid-glass rounded-item px-3 py-2 flex items-center gap-2.5 text-left border transition-colors duration-150 ease-liquid max-w-full hover:bg-[var(--glass-item-hover)]"
      :class="
        isActiveCard(card)
          ? 'border-accent/50 ring-1 ring-inset ring-accent/30'
          : 'border-hairline'
      "
      @click="
        emit('openArtifact', {
          artifactId: card.artifactId,
          version: card.version,
          title: card.title,
          kind: card.kind,
        })
      "
    >
      <div
        class="w-7 h-7 rounded-item bg-accent-soft text-accent flex items-center justify-center shrink-0 text-[11px] font-semibold"
        aria-hidden="true"
      >
        ✦
      </div>
      <div class="min-w-0 flex-1">
        <div class="text-xs font-semibold text-ink truncate">
          {{ card.title }}
        </div>
        <div class="flex items-center gap-1.5 mt-0.5">
          <span
            class="rounded-pill bg-accent-soft px-1.5 py-0.5 text-[10px] font-medium text-accent"
          >
            {{ ARTIFACT_KIND_LABELS[card.kind] }}
          </span>
          <span class="text-[11px] font-mono text-ink-secondary">
            v{{ card.version }}
          </span>
        </div>
      </div>
      <span
        class="shrink-0 rounded-pill bg-code border border-hairline px-2 py-0.5 text-[11px] font-medium text-ink-secondary"
      >
        预览 →
      </span>
    </button>
  </div>
</template>
