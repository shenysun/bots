import { ref, watch, type ComputedRef } from 'vue';
import type { ClientState } from '@bots/client-core';
import type { ArtifactShareDto, ArtifactSummaryDto } from '@bots/protocol';

export interface UseArtifactItemActionsOptions {
  readonly state: ComputedRef<ClientState>;
  readonly getFallbackTarget: () => ArtifactSummaryDto | null;
  readonly pinArtifact?: () =>
    | ((artifactId: string, pinned: boolean) => Promise<ArtifactSummaryDto>)
    | undefined;
  readonly deleteArtifact?: () =>
    | ((artifactId: string) => Promise<void>)
    | undefined;
  readonly getArtifactShare?: () =>
    | ((artifactId: string) => Promise<ArtifactShareDto | null>)
    | undefined;
  readonly createArtifactShare?: () =>
    | ((
        artifactId: string,
      ) => Promise<{ share: ArtifactShareDto; url: string }>)
    | undefined;
  readonly revokeArtifactShare?: () =>
    | ((
        artifactId: string,
      ) => Promise<{ revoked: true; artifactId: string }>)
    | undefined;
}

export type ArtifactItemActionsController = ReturnType<
  typeof useArtifactItemActions
>;

export function useArtifactItemActions(options: UseArtifactItemActionsOptions) {
  const pinningArtifactIds = ref<Readonly<Record<string, true>>>({});
  const deleteCandidate = ref<ArtifactSummaryDto | null>(null);
  const deleting = ref(false);
  const deleteError = ref<string | null>(null);
  const shareCandidate = ref<ArtifactSummaryDto | null>(null);
  const shareInfo = ref<ArtifactShareDto | null>(null);
  const shareUrl = ref<string | null>(null);
  const shareLoading = ref(false);
  const shareBusy = ref(false);
  const shareError = ref<string | null>(null);
  let shareSeq = 0;

  function isPinningArtifact(artifactId: string): boolean {
    return Boolean(pinningArtifactIds.value[artifactId]);
  }

  async function pinArtifactTarget(
    target: ArtifactSummaryDto,
    pinned: boolean,
  ): Promise<ArtifactSummaryDto> {
    const pinArtifact = options.pinArtifact?.();
    if (!pinArtifact) {
      throw new Error('暂不支持固定为 Space');
    }
    if (pinningArtifactIds.value[target.id]) {
      return target;
    }
    pinningArtifactIds.value = {
      ...pinningArtifactIds.value,
      [target.id]: true,
    };
    try {
      return await pinArtifact(target.id, pinned);
    } finally {
      if (pinningArtifactIds.value[target.id]) {
        const { [target.id]: _removed, ...rest } = pinningArtifactIds.value;
        pinningArtifactIds.value = rest;
      }
    }
  }

  async function togglePin(target?: ArtifactSummaryDto): Promise<void> {
    const current = target ?? options.getFallbackTarget();
    const pinArtifact = options.pinArtifact?.();
    if (!current || !pinArtifact || pinningArtifactIds.value[current.id]) {
      return;
    }
    await pinArtifactTarget(current, !current.pinned);
  }

  function requestDelete(target?: ArtifactSummaryDto): void {
    const current = target ?? options.getFallbackTarget();
    if (!current) return;
    deleteError.value = null;
    deleteCandidate.value = current;
  }

  function cancelDelete(): void {
    if (deleting.value) return;
    deleteError.value = null;
    deleteCandidate.value = null;
  }

  async function confirmDelete(): Promise<void> {
    const target = deleteCandidate.value;
    const deleteArtifact = options.deleteArtifact?.();
    if (!target || !deleteArtifact || deleting.value) return;
    deleting.value = true;
    deleteError.value = null;
    try {
      await deleteArtifact(target.id);
      deleteCandidate.value = null;
    } catch (err) {
      deleteError.value =
        err instanceof Error && err.message
          ? err.message
          : '删除交互产物失败，请重试';
    } finally {
      deleting.value = false;
    }
  }

  async function openShare(target?: ArtifactSummaryDto): Promise<void> {
    const current = target ?? options.getFallbackTarget();
    if (!current) return;
    const seq = ++shareSeq;
    shareCandidate.value = current;
    shareInfo.value = null;
    shareUrl.value = null;
    shareError.value = null;
    shareBusy.value = false;

    if (current.kind !== 'html') {
      shareLoading.value = false;
      return;
    }

    const fetchShare = options.getArtifactShare?.();
    if (!fetchShare) {
      shareLoading.value = false;
      return;
    }

    shareLoading.value = true;
    try {
      const share = await fetchShare(current.id);
      if (seq !== shareSeq) return;
      shareInfo.value = share;
    } catch (err) {
      if (seq !== shareSeq) return;
      shareError.value =
        err instanceof Error && err.message
          ? err.message
          : '加载分享状态失败，请重试';
    } finally {
      if (seq === shareSeq) {
        shareLoading.value = false;
      }
    }
  }

  function clearShareState(): void {
    shareSeq += 1;
    shareCandidate.value = null;
    shareInfo.value = null;
    shareUrl.value = null;
    shareLoading.value = false;
    shareBusy.value = false;
    shareError.value = null;
  }

  function closeShare(): void {
    if (shareBusy.value) return;
    clearShareState();
  }

  async function createOrRotateShare(): Promise<void> {
    const target = shareCandidate.value;
    const createShare = options.createArtifactShare?.();
    if (!target || !createShare || shareBusy.value) return;
    const seq = shareSeq;
    shareBusy.value = true;
    shareError.value = null;
    try {
      const result = await createShare(target.id);
      if (seq !== shareSeq) return;
      shareInfo.value = result.share;
      shareUrl.value = result.url;
    } catch (err) {
      if (seq !== shareSeq) return;
      shareError.value =
        err instanceof Error && err.message
          ? err.message
          : '创建分享链接失败，请重试';
    } finally {
      if (seq === shareSeq) {
        shareBusy.value = false;
      }
    }
  }

  async function revokeShare(): Promise<void> {
    const target = shareCandidate.value;
    const doRevoke = options.revokeArtifactShare?.();
    if (!target || !doRevoke || shareBusy.value) return;
    const seq = shareSeq;
    shareBusy.value = true;
    shareError.value = null;
    try {
      await doRevoke(target.id);
      if (seq !== shareSeq) return;
      shareInfo.value = null;
      shareUrl.value = null;
    } catch (err) {
      if (seq !== shareSeq) return;
      shareError.value =
        err instanceof Error && err.message
          ? err.message
          : '撤销分享链接失败，请重试';
    } finally {
      if (seq === shareSeq) {
        shareBusy.value = false;
      }
    }
  }

  function evictDeletedArtifact(artifactId: string): void {
    if (deleteCandidate.value?.id === artifactId) {
      deleteError.value = null;
      deleteCandidate.value = null;
    }
    if (shareCandidate.value?.id === artifactId) {
      clearShareState();
    }
  }

  // Evict open Share/Delete dialogs if their target artifact is removed remotely
  watch(
    () => options.state.value.artifacts,
    (next, prev) => {
      if (!prev) return;
      const nextIds = new Set(next.map((a) => a.id));
      for (const item of prev) {
        if (!nextIds.has(item.id)) {
          evictDeletedArtifact(item.id);
        }
      }
    },
  );

  return {
    pinningArtifactIds,
    isPinningArtifact,
    deleteCandidate,
    deleting,
    deleteError,
    shareCandidate,
    shareInfo,
    shareUrl,
    shareLoading,
    shareBusy,
    shareError,
    pinArtifactTarget,
    togglePin,
    requestDelete,
    cancelDelete,
    confirmDelete,
    openShare,
    closeShare,
    createOrRotateShare,
    revokeShare,
    evictDeletedArtifact,
  };
}
