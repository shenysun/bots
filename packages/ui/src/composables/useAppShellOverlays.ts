import { ref, type ComputedRef } from 'vue';
import type { BotDto, GroupDto, PortabilityScope } from '@bots/protocol';

export interface ExportOverlayTarget {
  readonly scope: PortabilityScope;
  readonly botId?: string;
}

export interface AppShellOverlayCallbacks {
  readonly activeBot: ComputedRef<BotDto | null>;
  readonly isSavingGroup: () => boolean;
  readonly onClearGroupError: () => void;
  readonly onRefreshBotMemories: (botId: string) => void;
  readonly onRefreshUserMemories: () => void;
  readonly onRefreshRoutines: () => void;
  readonly onRefreshActivity?: () => void;
  readonly onRefreshSkills: () => void;
  readonly onRefreshSecrets?: () => void;
  readonly onProfileWillOpen?: () => void;
}

/**
 * Manages mutually-exclusive drawer and modal open states inside `AppShell`.
 */
export function useAppShellOverlays(callbacks: AppShellOverlayCallbacks) {
  const isMobileDrawerOpen = ref(false);
  const isProfileDrawerOpen = ref(false);
  const isSettingsDrawerOpen = ref(false);
  const isRoutinesDrawerOpen = ref(false);
  const isActivityDrawerOpen = ref(false);
  const isConnectorModalOpen = ref(false);
  const isMarketplaceModalOpen = ref(false);
  const publishingBotId = ref<string | null>(null);
  const exportTarget = ref<ExportOverlayTarget | null>(null);
  const isImportDialogOpen = ref(false);
  const skillWorkshopSessionId = ref<string | null>(null);
  const isGroupModalOpen = ref(false);
  const editingGroup = ref<GroupDto | null>(null);

  function closeAllOverlays(): void {
    isMobileDrawerOpen.value = false;
    isProfileDrawerOpen.value = false;
    isSettingsDrawerOpen.value = false;
    isRoutinesDrawerOpen.value = false;
    isActivityDrawerOpen.value = false;
    isConnectorModalOpen.value = false;
    isMarketplaceModalOpen.value = false;
    publishingBotId.value = null;
    exportTarget.value = null;
    isImportDialogOpen.value = false;
    skillWorkshopSessionId.value = null;
    if (!callbacks.isSavingGroup()) {
      isGroupModalOpen.value = false;
      editingGroup.value = null;
    }
  }

  function toggleMobileDrawer(): void {
    const nextOpen = !isMobileDrawerOpen.value;
    closeAllOverlays();
    isMobileDrawerOpen.value = nextOpen;
  }

  function toggleProfileDrawer(): void {
    const nextOpen = !isProfileDrawerOpen.value;
    closeAllOverlays();
    if (nextOpen) {
      callbacks.onProfileWillOpen?.();
    }
    isProfileDrawerOpen.value = nextOpen;
    if (nextOpen && callbacks.activeBot.value) {
      callbacks.onRefreshBotMemories(callbacks.activeBot.value.id);
      callbacks.onRefreshSkills();
      callbacks.onRefreshSecrets?.();
    }
  }

  function openSettingsDrawer(): void {
    closeAllOverlays();
    isSettingsDrawerOpen.value = true;
    callbacks.onRefreshUserMemories();
    callbacks.onRefreshSkills();
    callbacks.onRefreshSecrets?.();
  }

  function toggleSettingsDrawer(): void {
    if (isSettingsDrawerOpen.value) {
      isSettingsDrawerOpen.value = false;
      return;
    }
    openSettingsDrawer();
  }

  function openConnectorsModal(): void {
    closeAllOverlays();
    isConnectorModalOpen.value = true;
  }

  function openMarketplaceModal(): void {
    closeAllOverlays();
    isMarketplaceModalOpen.value = true;
  }

  function openPublishListingDialog(botId: string): void {
    closeAllOverlays();
    publishingBotId.value = botId;
  }

  function closePublishListingDialog(): void {
    publishingBotId.value = null;
  }

  function openWorkspaceExportDialog(): void {
    closeAllOverlays();
    exportTarget.value = { scope: 'workspace' };
  }

  function openBotExportDialog(botId: string): void {
    closeAllOverlays();
    exportTarget.value = { scope: 'bot', botId };
  }

  function closeExportDialog(): void {
    exportTarget.value = null;
  }

  function openImportDialog(): void {
    closeAllOverlays();
    isImportDialogOpen.value = true;
  }

  function closeImportDialog(): void {
    isImportDialogOpen.value = false;
  }

  function openSkillWorkshop(sessionId: string): void {
    closeAllOverlays();
    skillWorkshopSessionId.value = sessionId;
  }

  function closeSkillWorkshop(): void {
    skillWorkshopSessionId.value = null;
  }

  function openRoutinesDrawer(): void {
    closeAllOverlays();
    isRoutinesDrawerOpen.value = true;
    callbacks.onRefreshRoutines();
  }

  function toggleRoutinesDrawer(): void {
    if (isRoutinesDrawerOpen.value) {
      isRoutinesDrawerOpen.value = false;
      return;
    }
    openRoutinesDrawer();
  }

  function openActivityDrawer(): void {
    closeAllOverlays();
    isActivityDrawerOpen.value = true;
    callbacks.onRefreshActivity?.();
  }

  function toggleActivityDrawer(): void {
    if (isActivityDrawerOpen.value) {
      isActivityDrawerOpen.value = false;
      return;
    }
    openActivityDrawer();
  }

  function openCreateGroupModal(): void {
    callbacks.onClearGroupError();
    closeAllOverlays();
    editingGroup.value = null;
    isGroupModalOpen.value = true;
  }

  function openEditGroupModal(group: GroupDto): void {
    callbacks.onClearGroupError();
    closeAllOverlays();
    editingGroup.value = group;
    isGroupModalOpen.value = true;
  }

  function forceCloseGroupModal(): void {
    callbacks.onClearGroupError();
    isGroupModalOpen.value = false;
    editingGroup.value = null;
  }

  function closeGroupModal(): void {
    if (callbacks.isSavingGroup()) return;
    forceCloseGroupModal();
  }

  return {
    isMobileDrawerOpen,
    isProfileDrawerOpen,
    isSettingsDrawerOpen,
    isRoutinesDrawerOpen,
    isActivityDrawerOpen,
    isConnectorModalOpen,
    isMarketplaceModalOpen,
    publishingBotId,
    exportTarget,
    isImportDialogOpen,
    skillWorkshopSessionId,
    isGroupModalOpen,
    editingGroup,
    toggleMobileDrawer,
    toggleProfileDrawer,
    openSettingsDrawer,
    toggleSettingsDrawer,
    openConnectorsModal,
    openMarketplaceModal,
    openPublishListingDialog,
    closePublishListingDialog,
    openWorkspaceExportDialog,
    openBotExportDialog,
    closeExportDialog,
    openImportDialog,
    closeImportDialog,
    openSkillWorkshop,
    closeSkillWorkshop,
    openRoutinesDrawer,
    toggleRoutinesDrawer,
    openActivityDrawer,
    toggleActivityDrawer,
    openCreateGroupModal,
    openEditGroupModal,
    forceCloseGroupModal,
    closeGroupModal,
  };
}
