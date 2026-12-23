<script setup lang="ts">
import { computed, watch } from 'vue';
import type { TranscribeAudioOptions } from '@bots/client-core';
import type { VoiceTranscribeResult } from '@bots/protocol';
import {
  MAX_VOICE_RECORDING_SECONDS,
  useVoiceInput,
} from '../composables/useVoiceInput.js';

const props = withDefaults(
  defineProps<{
    sessionId: string | null;
    voiceSttEnabled?: boolean;
    disabled?: boolean;
    transcribeAudio?: (
      audio: Blob,
      options?: TranscribeAudioOptions,
    ) => Promise<VoiceTranscribeResult>;
  }>(),
  {
    voiceSttEnabled: false,
    disabled: false,
  },
);

const emit = defineEmits<{
  transcript: [text: string];
  errorChange: [message: string | null];
}>();

const voice = useVoiceInput({
  sessionId: () => props.sessionId,
  voiceSttEnabled: () => props.voiceSttEnabled,
  transcribeAudio: () => props.transcribeAudio,
  onTranscript: (text) => emit('transcript', text),
});

watch(voice.error, (message) => {
  emit('errorChange', message);
});

const formattedElapsed = computed(() => {
  const secs = Math.min(voice.elapsedSeconds.value, MAX_VOICE_RECORDING_SECONDS);
  const mins = Math.floor(secs / 60);
  const rem = secs % 60;
  return `${mins}:${rem.toString().padStart(2, '0')}`;
});
</script>

<template>
  <template v-if="voice.mode.value !== 'unsupported'">
    <button
      v-if="voice.status.value === 'idle'"
      type="button"
      data-testid="composer-voice-btn"
      aria-label="语音输入"
      title="语音输入"
      :disabled="props.disabled"
      class="shrink-0 min-h-[44px] min-w-[44px] md:min-h-[34px] md:min-w-[34px] rounded-pill inline-flex items-center justify-center text-ink-secondary hover:text-ink hover:bg-ink/[0.06] disabled:opacity-40 disabled:pointer-events-none transition-colors"
      @click="voice.start()"
    >
      <svg
        class="w-4 h-4"
        viewBox="0 0 24 24"
        fill="none"
        stroke="currentColor"
        stroke-width="2"
        aria-hidden="true"
      >
        <path
          stroke-linecap="round"
          stroke-linejoin="round"
          d="M12 2a3 3 0 0 0-3 3v7a3 3 0 0 0 6 0V5a3 3 0 0 0-3-3Z"
        />
        <path
          stroke-linecap="round"
          stroke-linejoin="round"
          d="M19 10v2a7 7 0 0 1-14 0v-2M12 19v3"
        />
      </svg>
    </button>

    <div
      v-else-if="voice.status.value === 'recording'"
      class="shrink-0 inline-flex items-center gap-1"
    >
      <button
        type="button"
        data-testid="composer-voice-stop-btn"
        aria-label="停止录音并转写"
        class="min-h-[44px] md:min-h-[32px] px-2.5 rounded-pill bg-danger-soft text-danger-foreground text-xs font-medium inline-flex items-center gap-1.5 hover:opacity-90 transition-opacity"
        @click="voice.stopAndSubmit()"
      >
        <span class="w-2 h-2 rounded-pill bg-danger animate-pulse shrink-0" />
        <span class="tabular-nums">{{ formattedElapsed }}</span>
      </button>
      <button
        type="button"
        data-testid="composer-voice-cancel-btn"
        aria-label="取消录音"
        title="取消录音"
        class="min-h-[44px] min-w-[36px] md:min-h-[32px] md:min-w-[28px] rounded-pill inline-flex items-center justify-center text-ink-muted hover:text-ink hover:bg-ink/[0.06] transition-colors"
        @click="voice.cancel()"
      >
        ×
      </button>
    </div>

    <div
      v-else
      data-testid="composer-voice-transcribing"
      role="status"
      aria-live="polite"
      class="shrink-0 inline-flex items-center gap-1 text-xs text-ink-secondary pl-2 pr-1"
    >
      <span class="w-1.5 h-1.5 rounded-pill bg-accent animate-pulse shrink-0" />
      <span>转写中…</span>
      <button
        type="button"
        data-testid="composer-voice-cancel-btn"
        aria-label="取消转写"
        title="取消转写"
        class="min-h-[44px] min-w-[32px] md:min-h-[28px] md:min-w-[24px] rounded-pill inline-flex items-center justify-center text-ink-muted hover:text-ink transition-colors"
        @click="voice.cancel()"
      >
        ×
      </button>
    </div>
  </template>
</template>
