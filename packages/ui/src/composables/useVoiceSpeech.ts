import {
  computed,
  onBeforeUnmount,
  ref,
  toValue,
  watch,
  type MaybeRefOrGetter,
} from 'vue';
import { extractPlainTextForSpeech } from '../utils/renderMarkdown.js';

function getSpeechSynthesis(): SpeechSynthesis | null {
  if (
    typeof window === 'undefined' ||
    typeof SpeechSynthesisUtterance === 'undefined' ||
    !('speechSynthesis' in window)
  ) {
    return null;
  }
  const synth = window.speechSynthesis;
  if (
    !synth ||
    typeof synth.speak !== 'function' ||
    typeof synth.cancel !== 'function'
  ) {
    return null;
  }
  return synth;
}

export function useVoiceSpeech(sessionId?: MaybeRefOrGetter<string | null>) {
  const synth = getSpeechSynthesis();
  const isSupported = computed(() => synth !== null);
  const speakingMessageId = ref<string | null>(null);
  let activeSeq = 0;

  function stop(): void {
    const wasSpeaking = speakingMessageId.value !== null;
    activeSeq += 1;
    speakingMessageId.value = null;
    if (wasSpeaking) {
      synth?.cancel();
    }
  }

  function toggle(messageId: string, markdownContent: string): void {
    if (!synth) return;
    if (speakingMessageId.value === messageId) {
      stop();
      return;
    }

    stop();

    const text = extractPlainTextForSpeech(markdownContent);
    if (!text) return;

    const seq = ++activeSeq;
    const utterance = new SpeechSynthesisUtterance(text);
    const clearIfActive = () => {
      if (activeSeq === seq) {
        speakingMessageId.value = null;
      }
    };
    utterance.onend = clearIfActive;
    utterance.onerror = clearIfActive;

    speakingMessageId.value = messageId;
    synth.speak(utterance);
  }

  if (sessionId !== undefined) {
    watch(() => toValue(sessionId), stop);
  }

  onBeforeUnmount(stop);

  return {
    isSupported,
    speakingMessageId,
    toggle,
    stop,
  };
}
