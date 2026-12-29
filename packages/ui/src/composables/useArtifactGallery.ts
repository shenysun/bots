import {
  computed,
  getCurrentScope,
  onScopeDispose,
  ref,
  watch,
  type ComputedRef,
  type Ref,
} from 'vue';
import {
  ARTIFACT_REVISION_CACHE_MAX_BYTES,
  ARTIFACT_REVISION_CACHE_MAX_ENTRIES,
  artifactRevisionCacheKey,
} from '@bots/client-core';
import {
  getArtifactContentByteLength,
  type ArtifactDetailDto,
  type ArtifactSummaryDto,
  type BotDto,
  type GroupDto,
} from '@bots/protocol';
import {
  filterGalleryArtifacts,
  type ArtifactGalleryKindFilter,
} from '../utils/artifactGallery.js';

export const MAX_CONCURRENT_COVER_FETCHES = 3;
export const MAX_MOUNTED_HTML_COVERS = 8;

export interface UseArtifactGalleryOptions {
  readonly artifacts: () => readonly ArtifactSummaryDto[];
  readonly artifactRevisionsByKey: () => Readonly<
    Record<string, ArtifactDetailDto>
  >;
  readonly bots: () => readonly BotDto[];
  readonly groups: () => readonly GroupDto[];
  readonly getArtifact?: () =>
    | ((artifactId: string, version?: number) => Promise<ArtifactDetailDto>)
    | undefined;
}

export interface ArtifactGalleryController {
  readonly searchQuery: Ref<string>;
  readonly kindFilter: Ref<ArtifactGalleryKindFilter>;
  readonly pinnedOnly: Ref<boolean>;
  readonly hasActiveFilters: ComputedRef<boolean>;
  readonly filteredArtifacts: ComputedRef<ArtifactSummaryDto[]>;
  readonly mountedHtmlIds: ComputedRef<ReadonlySet<string>>;
  readonly resetFilters: () => void;
  readonly setCardVisible: (artifactId: string, visible: boolean) => void;
  readonly getCoverContent: (artifact: ArtifactSummaryDto) => string | null;
  readonly isHtmlCoverMounted: (artifactId: string) => boolean;
}

interface CoverFetchJob {
  readonly artifactId: string;
  readonly version: number;
  readonly key: string;
}

export function useArtifactGallery(
  options: UseArtifactGalleryOptions,
): ArtifactGalleryController {
  const searchQuery = ref('');
  const kindFilter = ref<ArtifactGalleryKindFilter>('all');
  const pinnedOnly = ref(false);

  const visibleOrder = ref<string[]>([]);
  // Fallback bounded cache when caller's getArtifact does not mutate artifactRevisionsByKey
  const localCoverCache = ref<Record<string, string>>({});

  let disposed = false;
  let activeFetches = 0;
  const fetchQueue: CoverFetchJob[] = [];
  const queuedKeys = new Set<string>();
  const inFlightKeys = new Set<string>();
  const failedKeys = new Set<string>();

  const hasActiveFilters = computed(
    () =>
      searchQuery.value.trim().length > 0 ||
      kindFilter.value !== 'all' ||
      pinnedOnly.value,
  );

  const filteredArtifacts = computed(() =>
    filterGalleryArtifacts({
      artifacts: options.artifacts(),
      searchQuery: searchQuery.value,
      kindFilter: kindFilter.value,
      pinnedOnly: pinnedOnly.value,
      bots: options.bots(),
      groups: options.groups(),
    }),
  );

  const artifactById = computed(() => {
    const map = new Map<string, ArtifactSummaryDto>();
    for (const artifact of filteredArtifacts.value) {
      map.set(artifact.id, artifact);
    }
    return map;
  });

  const mountedHtmlIds = computed<ReadonlySet<string>>(() => {
    const mounted = new Set<string>();
    for (const id of visibleOrder.value) {
      if (mounted.size >= MAX_MOUNTED_HTML_COVERS) {
        break;
      }
      const artifact = artifactById.value.get(id);
      if (artifact && artifact.kind === 'html') {
        mounted.add(id);
      }
    }
    return mounted;
  });

  function getCoverContent(artifact: ArtifactSummaryDto): string | null {
    const key = artifactRevisionCacheKey(artifact.id, artifact.currentVersion);
    const fromStore = options.artifactRevisionsByKey()[key];
    if (fromStore) {
      return fromStore.revision.content;
    }
    return localCoverCache.value[key] ?? null;
  }

  function recordLocalCover(key: string, content: string): void {
    const entries: Array<[string, string]> = [];
    let totalBytes = 0;

    for (const [existingKey, existingContent] of Object.entries(
      localCoverCache.value,
    )) {
      if (existingKey === key) continue;
      entries.push([existingKey, existingContent]);
      totalBytes += getArtifactContentByteLength(existingContent);
    }
    entries.push([key, content]);
    totalBytes += getArtifactContentByteLength(content);

    let startIndex = 0;
    while (
      entries.length - startIndex > 1 &&
      (entries.length - startIndex > ARTIFACT_REVISION_CACHE_MAX_ENTRIES ||
        totalBytes > ARTIFACT_REVISION_CACHE_MAX_BYTES)
    ) {
      totalBytes -= getArtifactContentByteLength(entries[startIndex]![1]);
      startIndex += 1;
    }

    const next: Record<string, string> = {};
    for (let i = startIndex; i < entries.length; i += 1) {
      const [entryKey, entryContent] = entries[i]!;
      next[entryKey] = entryContent;
    }
    localCoverCache.value = next;
  }

  function isHtmlCoverMounted(artifactId: string): boolean {
    return mountedHtmlIds.value.has(artifactId);
  }

  function pumpQueue(): void {
    const getArtifact = options.getArtifact?.();
    if (!getArtifact || disposed) {
      return;
    }

    while (
      !disposed &&
      activeFetches < MAX_CONCURRENT_COVER_FETCHES &&
      fetchQueue.length > 0
    ) {
      const job = fetchQueue.shift()!;
      queuedKeys.delete(job.key);

      if (!visibleOrder.value.includes(job.artifactId)) {
        continue;
      }
      const current = artifactById.value.get(job.artifactId);
      if (!current || current.currentVersion !== job.version) {
        continue;
      }
      if (current.kind === 'mermaid') {
        continue;
      }
      if (current.kind === 'html' && !mountedHtmlIds.value.has(current.id)) {
        continue;
      }
      if (getCoverContent(current) !== null || inFlightKeys.has(job.key)) {
        continue;
      }

      activeFetches += 1;
      inFlightKeys.add(job.key);

      void getArtifact(job.artifactId, job.version)
        .then((detail) => {
          if (disposed) return;
          const resolvedKey = artifactRevisionCacheKey(
            detail.artifact.id,
            detail.revision.version,
          );
          if (!options.artifactRevisionsByKey()[resolvedKey]) {
            recordLocalCover(resolvedKey, detail.revision.content);
          }
        })
        .catch(() => {
          if (!disposed) {
            failedKeys.add(job.key);
          }
        })
        .finally(() => {
          inFlightKeys.delete(job.key);
          activeFetches -= 1;
          pumpQueue();
        });
    }
  }

  function scheduleVisibleFetches(): void {
    if (!options.getArtifact?.() || disposed) {
      return;
    }

    for (const id of visibleOrder.value) {
      const artifact = artifactById.value.get(id);
      if (!artifact || artifact.kind === 'mermaid') {
        continue;
      }
      if (artifact.kind === 'html' && !mountedHtmlIds.value.has(artifact.id)) {
        continue;
      }
      const key = artifactRevisionCacheKey(
        artifact.id,
        artifact.currentVersion,
      );
      if (
        getCoverContent(artifact) !== null ||
        inFlightKeys.has(key) ||
        queuedKeys.has(key) ||
        failedKeys.has(key)
      ) {
        continue;
      }
      queuedKeys.add(key);
      fetchQueue.push({
        artifactId: artifact.id,
        version: artifact.currentVersion,
        key,
      });
    }

    pumpQueue();
  }

  function setCardVisible(artifactId: string, visible: boolean): void {
    if (visible) {
      if (!visibleOrder.value.includes(artifactId)) {
        visibleOrder.value = [...visibleOrder.value, artifactId];
      }
      scheduleVisibleFetches();
      return;
    }

    if (visibleOrder.value.includes(artifactId)) {
      visibleOrder.value = visibleOrder.value.filter((id) => id !== artifactId);
    }
    for (let i = fetchQueue.length - 1; i >= 0; i -= 1) {
      const job = fetchQueue[i]!;
      if (job.artifactId === artifactId) {
        fetchQueue.splice(i, 1);
        queuedKeys.delete(job.key);
      }
    }
    // Leaving viewport may free an HTML cover slot for another visible HTML card
    scheduleVisibleFetches();
  }

  function resetFilters(): void {
    searchQuery.value = '';
    kindFilter.value = 'all';
    pinnedOnly.value = false;
  }

  watch(filteredArtifacts, (nextList) => {
    const validIds = new Set(nextList.map((a) => a.id));
    const prunedVisible = visibleOrder.value.filter((id) => validIds.has(id));
    if (prunedVisible.length !== visibleOrder.value.length) {
      visibleOrder.value = prunedVisible;
    }
    scheduleVisibleFetches();
  });

  watch(
    () => options.getArtifact?.(),
    (next, prev) => {
      if (next && next !== prev) {
        scheduleVisibleFetches();
      }
    },
  );

  if (getCurrentScope()) {
    onScopeDispose(() => {
      disposed = true;
      fetchQueue.length = 0;
      queuedKeys.clear();
    });
  }

  return {
    searchQuery,
    kindFilter,
    pinnedOnly,
    hasActiveFilters,
    filteredArtifacts,
    mountedHtmlIds,
    resetFilters,
    setCardVisible,
    getCoverContent,
    isHtmlCoverMounted,
  };
}
