import type {
  ActivityDigestParams, ActivityItem, ActivityItemStatus, ArtifactDetailDto,
  ArtifactShareDto, ArtifactStateDto, ArtifactSummaryDto, AttachmentDto,
  AttentionItem, BotDto, BotListingDetailDto,
  BotListingSummaryDto, ChannelBindingDto, ChannelPairingCodeDto, ChatMessageDto,
  ConnectorsOAuthStartParams, ConnectorsOAuthStartResult, ConnectorsTestResult,
  DesktopHostDto, DigestSendNowParams, DigestSendNowResult, DigestSettingsDto,
  DigestSettingsUpdateParams, ExecutionApprovalDecision, ExecutionSecretDto, ExportPreviewResult,
  ExternalChannelDto, GroupDto, ImportApplyResult, ImportPreviewResult, JsonObject, LoginRequest,
  McpConnectorDto, MemoriesUpdateParams, MemoryDto, MemoryScope, PortabilityExportQuery,
  PortabilityImportRequest, PushCapability, RegisterRequest, RoutineDigestDto, RoutineDto, SkillDto,
  SkillsCreateParams, SkillsDraftFromSessionParams, SkillsDraftFromSessionResult,
  TurnOverrides, UserDto, VoiceTranscribeResult, WsMethodMap,
} from '@bots/protocol';
import { AuthClient, ClientApiError } from './auth-client.js';
import { refreshActivityInClient, refreshAttentionInClient, refreshPushStatusInClient, subscribeToWebPush, unsubscribeFromWebPush, type PushRegistrationLike, type PushSubscriptionOptions } from './bots-client-activity.js';
import {
  createArtifactShareInClient, deleteArtifactInClient, getArtifactInClient, getArtifactShareInClient,
  getArtifactStateInClient, listArtifactsInClient, patchArtifactStateInClient, pinArtifactInClient,
  revokeArtifactShareInClient,
} from './bots-client-artifacts.js';
import { fetchAttachmentBlobViaBridge, uploadAttachmentViaBridge, type FetchAttachmentBlobResult, type UploadAttachmentOptions, type UploadAttachmentProgress } from './bots-client-attachments.js';
import {
  createChannelInClient, createChannelPairingCodeInClient, deleteChannelBindingInClient,
  deleteChannelInClient, listChannelsInClient, testChannelInClient, updateChannelBindingInClient,
  updateChannelInClient, type CreateChannelInput, type CreateChannelPairingInput,
  type TestChannelInput, type TestChannelResult, type UpdateChannelBindingInput, type UpdateChannelInput,
} from './bots-client-channels.js';
import {
  createConnectorInClient, deleteConnectorInClient, refreshConnectorsInClient,
  revokeConnectorOAuthInClient, setBotConnectorsInClient, startConnectorOAuthInClient,
  testConnectorInClient, updateConnectorInClient, type CreateConnectorInput,
  type TestConnectorInput, type UpdateConnectorInput,
} from './bots-client-connectors.js';
import { refreshDigestInClient, refreshDigestSettingsInClient, sendDigestNowInClient, updateDigestSettingsInClient } from './bots-client-digest.js';
import { deleteMemoryInClient, refreshMemoriesInClient, updateMemoryInClient } from './bots-client-memories.js';
import {
  createGroupInClient, deleteGroupInClient, refreshGroupsInClient, refreshMachinesInClient,
  removeMachineInClient, toggleMachineRemoteUseInClient, updateGroupInClient,
  type BotsClientGroupMachineContext,
} from './bots-client-groups-machines.js';
import { getListingInClient, installListingInClient, listListingsInClient, previewListingInClient, publishListingInClient, unpublishListingInClient, type InstallListingResult, type ListingsPreviewResult } from './bots-client-listings.js';
import { clearRotatedRoutineWebhookInClient, deleteRoutineInClient, refreshRoutinesInClient, rotateRoutineWebhookTokenInClient, runRoutineNowInClient, setRoutineWriteGuardInClient, toggleRoutineInClient, type RotatedRoutineWebhookSecret } from './bots-client-routines.js';
import { createSecretInClient, deleteSecretInClient, listSecretsInClient, setBotSecretsInClient, updateSecretInClient, type CreateSecretInput, type UpdateSecretInput } from './bots-client-secrets.js';
import { createSkillInClient, deleteSkillInClient, draftSkillFromSessionInClient, refreshSkillsInClient } from './bots-client-skills.js';
import { buildBrowserLiveWsUrl } from './browser-live-client.js';
import {
  applyImport as applyImportViaBridge, downloadExport as downloadExportViaBridge,
  previewExport as previewExportViaBridge, previewImport as previewImportViaBridge,
  type DownloadExportBundleResult, type PortabilityRequestOptions,
} from './bots-client-portability.js';
import { transcribeAudioViaBridge, type TranscribeAudioOptions } from './bots-client-voice.js';
import {
  INITIAL_CLIENT_STATE, applyClientStatePatch, createUnauthenticatedStatePatch,
  reduceBotDeleted, reduceBotsList, reduceGroupDeleted,
  type AuthStatus, type BotsClientOptions, type ClientState,
} from './bots-client-state.js';
import {
  detectClientTimezone, followSessionRun, readSessionMessagesFromServer,
  showSessionInClient, type BotsClientSessionContext,
} from './bots-client-sessions.js';
import { archiveSessionInClient, searchSessionsInClient } from './bots-client-session-search-archive.js';
import { bindBotsClientWsEvents } from './bots-client-ws.js';
import { createBrowserPlatformBridge, type PlatformBridge } from './platform-bridge.js';
import { SessionResynchronizer } from './session-sync.js';
import { WsClient, WsRpcError, type WsConnectionStatus } from './ws-client.js';

export type {
  AuthStatus, BotsClientOptions, ClientState, DownloadExportBundleResult, FetchAttachmentBlobResult,
  PortabilityRequestOptions, RotatedRoutineWebhookSecret, TranscribeAudioOptions,
  UploadAttachmentOptions, UploadAttachmentProgress,
};

export class BotsClient {
  readonly baseUrl: string;
  private readonly bridge: PlatformBridge;
  private readonly auth: AuthClient;
  readonly ws: WsClient;
  private readonly sync: SessionResynchronizer;
  private state: ClientState = INITIAL_CLIENT_STATE;
  private readonly listeners = new Set<(state: ClientState) => void>();
  private readonly unsubscribers: Array<() => void> = [];
  /** Sessions whose messages are complete as of this connection. */
  private readonly currentSessionIds = new Set<string>();
  private machinesLoaded = false;
  private disposed = false;

  constructor(options: BotsClientOptions) {
    const bridge = options.bridge ?? createBrowserPlatformBridge();
    this.baseUrl = options.baseUrl.replace(/\/+$/, '');
    this.bridge = bridge;
    this.auth = new AuthClient(options.baseUrl, bridge);
    this.ws = new WsClient({
      wsUrl: options.wsUrl,
      bridge,
      getTicket: async () => (await this.auth.issueWsTicket()).ticket,
      heartbeatIntervalMs: options.heartbeatIntervalMs,
      requestTimeoutMs: options.requestTimeoutMs,
      baseReconnectDelayMs: options.baseReconnectDelayMs,
    });
    this.sync = new SessionResynchronizer({
      getState: () => this.state,
      isCurrent: (sessionId) => this.currentSessionIds.has(sessionId),
      apply: (patch) => this.updateState(patch),
      readSessionMessages: (sessionId) =>
        readSessionMessagesFromServer(this.sessionContext(), sessionId),
      subscribe: async (sessionId, cursor, take) => {
        await this.ws.call('chat.subscribe', { sessionId, ...cursor }, take);
      },
    });
    this.unsubscribers.push(
      ...bindBotsClientWsEvents({
        ws: this.ws,
        sync: this.sync,
        getState: () => this.state,
        updateState: (patch) => this.updateState(patch),
        setMachinesLoaded: (loaded) => {
          this.machinesLoaded = loaded;
        },
        onWsStatus: (wsStatus) => this.applyWsStatus(wsStatus),
        onBotDeleted: (botId) => this.applyBotDeleted(botId),
        onGroupDeleted: (groupId) => this.applyGroupDeleted(groupId),
        onSessionRevoked: () => {
          void this.auth.clearLocalSession().catch(() => undefined);
          this.clearSessionState();
        },
        onConnectionReady: () => {
          void this.refreshAttention().catch(() => undefined);
          void this.refreshActivity().catch(() => undefined);
          void this.refreshPushStatus().catch(() => undefined);
          void this.refreshDigestSettings().catch(() => undefined);
        },
      }),
    );
  }

  getState(): ClientState {
    return this.state;
  }

  subscribe(listener: (state: ClientState) => void): () => void {
    this.listeners.add(listener);
    listener(this.state);
    return () => {
      this.listeners.delete(listener);
    };
  }

  async initialize(): Promise<void> {
    this.updateState({ isLoadingAuth: true, authError: null });
    let meToken: string | null = null;
    try {
      const health = await this.auth.health().catch(() => null);
      if (health) {
        this.updateState({ devLoginEnabled: health.devLoginEnabled });
      }
      const { user } = await this.auth.me((token) => {
        meToken = token;
      });
      await this.enterAuthenticatedWorkspace(user);
    } catch (err) {
      if (err instanceof ClientApiError && err.status === 401) {
        // Only clear the stored token and transition to unauthenticated if the token
        // still matches the one sent with /api/auth/me.
        if (this.bridge.sessionToken) {
          let currentToken: string | null;
          try {
            currentToken = await Promise.resolve(this.bridge.sessionToken.get());
          } catch {
            return;
          }
          if (currentToken !== meToken) {
            return;
          }
        }
        await this.auth.clearLocalSession().catch(() => undefined);
      }
      this.updateState({
        authStatus: 'unauthenticated',
        user: null,
        isLoadingAuth: false,
      });
    }
  }

  async register(input: RegisterRequest): Promise<void> {
    return this.runAuthAction(
      () => this.auth.register(input),
      'Registration failed',
    );
  }

  async login(input: LoginRequest): Promise<void> {
    return this.runAuthAction(() => this.auth.login(input), 'Login failed');
  }

  async devQuickLogin(): Promise<void> {
    return this.runAuthAction(() => this.auth.devLogin(), 'Dev login failed');
  }

  async logout(): Promise<void> {
    try {
      await this.auth.logout();
    } finally {
      this.ws.disconnect('User logged out');
      this.clearSessionState();
    }
  }

  /** Resets local session state on external credential invalidation without `/api/auth/logout`. */
  resetSessionState(reason = 'Session cleared'): void {
    this.ws.disconnect(reason);
    this.clearSessionState();
  }

  async refreshBots(): Promise<void> {
    const { bots } = await this.ws.call('bots.list', {});
    this.updateState(reduceBotsList(this.state, bots));
    const activeSessionId = this.state.selectedSessionId;
    if (activeSessionId) {
      await showSessionInClient(this.sessionContext(), activeSessionId, false);
    }
  }
  refreshGroups(): Promise<GroupDto[]> { return refreshGroupsInClient(this.groupMachineContext()); }
  createGroup(input: { name: string; description?: string; memberBotIds: string[] }): Promise<GroupDto> { return createGroupInClient(this.groupMachineContext(), input); }
  updateGroup(input: { groupId: string; name?: string; description?: string; memberBotIds?: string[] }): Promise<GroupDto> { return updateGroupInClient(this.groupMachineContext(), input); }
  deleteGroup(groupId: string): Promise<void> { return deleteGroupInClient(this.groupMachineContext(), groupId); }
  refreshMachines(): Promise<DesktopHostDto[]> { return refreshMachinesInClient(this.groupMachineContext()); }
  toggleMachineRemoteUse(machineId: string, enabled: boolean): Promise<DesktopHostDto> { return toggleMachineRemoteUseInClient(this.groupMachineContext(), machineId, enabled); }
  removeMachine(machineId: string): Promise<void> { return removeMachineInClient(this.groupMachineContext(), machineId); }
  listListings(): Promise<BotListingSummaryDto[]> { return listListingsInClient(this.sessionContext()); }
  getListing(listingId: string): Promise<BotListingDetailDto> { return getListingInClient(this.sessionContext(), listingId); }
  previewListing(botId: string): Promise<ListingsPreviewResult> { return previewListingInClient(this.sessionContext(), botId); }
  publishListing(botId: string): Promise<BotListingDetailDto> { return publishListingInClient(this.sessionContext(), botId); }
  unpublishListing(listingId: string): Promise<void> { return unpublishListingInClient(this.sessionContext(), listingId); }
  installListing(listingId: string): Promise<InstallListingResult> { return installListingInClient(this.sessionContext(), listingId); }

  listChannels(): Promise<ExternalChannelDto[]> { return listChannelsInClient(this.sessionContext()); }
  createChannel(input: CreateChannelInput): Promise<ExternalChannelDto> { return createChannelInClient(this.sessionContext(), input); }
  updateChannel(input: UpdateChannelInput): Promise<ExternalChannelDto> { return updateChannelInClient(this.sessionContext(), input); }
  deleteChannel(channelId: string): Promise<void> { return deleteChannelInClient(this.sessionContext(), channelId); }
  testChannel(input: TestChannelInput): Promise<TestChannelResult> { return testChannelInClient(this.sessionContext(), input); }
  createChannelPairingCode(input: CreateChannelPairingInput): Promise<ChannelPairingCodeDto> { return createChannelPairingCodeInClient(this.sessionContext(), input); }
  updateChannelBinding(input: UpdateChannelBindingInput): Promise<ChannelBindingDto> { return updateChannelBindingInClient(this.sessionContext(), input); }
  deleteChannelBinding(bindingId: string): Promise<void> { return deleteChannelBindingInClient(this.sessionContext(), bindingId); }

  refreshConnectors(): Promise<McpConnectorDto[]> { return refreshConnectorsInClient(this.sessionContext()); }
  createConnector(input: CreateConnectorInput): Promise<McpConnectorDto> { return createConnectorInClient(this.sessionContext(), input); }
  updateConnector(input: UpdateConnectorInput): Promise<McpConnectorDto> { return updateConnectorInClient(this.sessionContext(), input); }
  deleteConnector(connectorId: string): Promise<void> { return deleteConnectorInClient(this.sessionContext(), connectorId); }
  testConnector(input: TestConnectorInput): Promise<ConnectorsTestResult> { return testConnectorInClient(this.sessionContext(), input); }
  startConnectorOAuth(input: ConnectorsOAuthStartParams): Promise<ConnectorsOAuthStartResult> { return startConnectorOAuthInClient(this.sessionContext(), input); }
  revokeConnectorOAuth(connectorId: string): Promise<McpConnectorDto> { return revokeConnectorOAuthInClient(this.sessionContext(), connectorId); }
  clearPendingConnectorSetup(): void {
    if (this.state.pendingConnectorSetup !== null) this.updateState({ pendingConnectorSetup: null });
  }
  setBotConnectors(botId: string, connectorIds: string[]): Promise<BotDto> { return setBotConnectorsInClient(this.sessionContext(), botId, connectorIds); }
  listSecrets(): Promise<ExecutionSecretDto[]> { return listSecretsInClient(this.sessionContext()); }
  createSecret(input: CreateSecretInput): Promise<ExecutionSecretDto> { return createSecretInClient(this.sessionContext(), input); }
  updateSecret(input: UpdateSecretInput): Promise<ExecutionSecretDto> { return updateSecretInClient(this.sessionContext(), input); }
  deleteSecret(secretId: string): Promise<void> { return deleteSecretInClient(this.sessionContext(), secretId); }
  setBotSecrets(botId: string, secretIds: string[]): Promise<BotDto> { return setBotSecretsInClient(this.sessionContext(), botId, secretIds); }
  refreshRoutines(): Promise<RoutineDto[]> { return refreshRoutinesInClient(this.sessionContext()); }
  toggleRoutine(routineId: string, enabled: boolean): Promise<RoutineDto> { return toggleRoutineInClient(this.sessionContext(), routineId, enabled); }
  runRoutineNow(routineId: string): Promise<WsMethodMap['routines.runNow']['result']> { return runRoutineNowInClient(this.sessionContext(), routineId); }
  rotateRoutineWebhookToken(routineId: string): Promise<WsMethodMap['routines.rotateWebhookToken']['result']> { return rotateRoutineWebhookTokenInClient(this.sessionContext(), routineId); }
  clearRotatedRoutineWebhook(): void { clearRotatedRoutineWebhookInClient(this.sessionContext()); }
  deleteRoutine(routineId: string): Promise<void> { return deleteRoutineInClient(this.sessionContext(), routineId); }
  setRoutineWriteGuard(enabled: boolean): Promise<boolean> { return setRoutineWriteGuardInClient(this.sessionContext(), enabled); }
  refreshAttention(): Promise<AttentionItem[]> { return refreshAttentionInClient(this.sessionContext()); }
  refreshActivity(params?: { limit?: number; status?: ActivityItemStatus }): Promise<ActivityItem[]> { return refreshActivityInClient(this.sessionContext(), params); }
  refreshDigest(params?: ActivityDigestParams): Promise<RoutineDigestDto> { return refreshDigestInClient(this.sessionContext(), params); }
  refreshDigestSettings(): Promise<DigestSettingsDto> { return refreshDigestSettingsInClient(this.sessionContext()); }
  updateDigestSettings(params: DigestSettingsUpdateParams): Promise<DigestSettingsDto> { return updateDigestSettingsInClient(this.sessionContext(), params); }
  sendDigestNow(params?: DigestSendNowParams): Promise<DigestSendNowResult> { return sendDigestNowInClient(this.sessionContext(), params); }
  refreshPushStatus(): Promise<PushCapability> { return refreshPushStatusInClient(this.sessionContext()); }
  subscribePush(options?: PushSubscriptionOptions) { return subscribeToWebPush(this.sessionContext(), options); }
  unsubscribePush(options?: { registration?: PushRegistrationLike }) { return unsubscribeFromWebPush(this.sessionContext(), options); }

  refreshMemories(params?: { scope?: MemoryScope; botId?: string }): Promise<MemoryDto[]> { return refreshMemoriesInClient(this.sessionContext(), params); }
  updateMemory(input: MemoriesUpdateParams): Promise<MemoryDto> { return updateMemoryInClient(this.sessionContext(), input); }
  deleteMemory(input: { scope: MemoryScope; memoryId: string; botId?: string }): Promise<void> { return deleteMemoryInClient(this.sessionContext(), input); }
  refreshSkills(): Promise<SkillDto[]> { return refreshSkillsInClient(this.sessionContext()); }
  deleteSkill(skillId: string): Promise<void> { return deleteSkillInClient(this.sessionContext(), skillId); }
  draftSkillFromSession(params: SkillsDraftFromSessionParams): Promise<SkillsDraftFromSessionResult> { return draftSkillFromSessionInClient(this.sessionContext(), params); }
  createSkill(params: SkillsCreateParams): Promise<SkillDto> { return createSkillInClient(this.sessionContext(), params); }
  uploadAttachment(file: Blob, options?: UploadAttachmentOptions): Promise<AttachmentDto> { return uploadAttachmentViaBridge(this.baseUrl, this.bridge, file, options); }
  fetchAttachmentBlob(urlOrId: string, options?: { signal?: AbortSignal }): Promise<FetchAttachmentBlobResult> { return fetchAttachmentBlobViaBridge(this.baseUrl, this.bridge, urlOrId, options); }
  transcribeAudio(audio: Blob, options?: TranscribeAudioOptions): Promise<VoiceTranscribeResult> { return transcribeAudioViaBridge(this.baseUrl, this.bridge, audio, options); }
  previewExport(query: PortabilityExportQuery, options?: PortabilityRequestOptions): Promise<ExportPreviewResult> { return previewExportViaBridge(this.baseUrl, this.bridge, query, options); }
  downloadExport(query: PortabilityExportQuery, options?: PortabilityRequestOptions): Promise<DownloadExportBundleResult> { return downloadExportViaBridge(this.baseUrl, this.bridge, query, options); }
  previewImport(request: PortabilityImportRequest, options?: PortabilityRequestOptions): Promise<ImportPreviewResult> { return previewImportViaBridge(this.baseUrl, this.bridge, request, options); }
  applyImport(request: PortabilityImportRequest, options?: PortabilityRequestOptions): Promise<ImportApplyResult> { return applyImportViaBridge(this.baseUrl, this.bridge, request, options); }

  async selectSession(sessionId: string): Promise<void> {
    if (this.state.selectedSessionId === sessionId) {
      return;
    }
    this.updateState({ selectedSessionId: sessionId });
    await showSessionInClient(this.sessionContext(), sessionId, false);
  }
  archiveSession(sessionId: string, archived: boolean): Promise<WsMethodMap['sessions.archive']['result']> { return archiveSessionInClient(this.sessionContext(), sessionId, archived); }
  searchSessions(query: string): Promise<WsMethodMap['sessions.search']['result']> { return searchSessionsInClient(this.sessionContext(), query); }

  /** The Session's messages, once it is known whether its run is still going. */
  async loadSessionMessages(sessionId: string): Promise<ChatMessageDto[]> {
    await this.sync.settled(sessionId);
    return readSessionMessagesFromServer(this.sessionContext(), sessionId);
  }

  /**
   * Starts the Session's next turn. Resending a message with the
   * `clientMessageId` of a turn still going joins that turn instead of
   * starting another.
   */
  async sendMessage(
    sessionId: string,
    content: string,
    options?: {
      clientMessageId?: string;
      attachmentIds?: string[];
      mentionBotIds?: string[];
      mentionAll?: boolean;
      clientTimezone?: string;
      turnOverrides?: TurnOverrides;
    },
  ): Promise<void> {
    const trimmed = content.trim();
    const attachmentIds = options?.attachmentIds?.map((id) => id.trim()).filter(Boolean);
    if (!trimmed && (!attachmentIds || attachmentIds.length === 0)) return;
    const clientMessageId = options?.clientMessageId ?? this.bridge.randomUUID();
    const clientTimezone = options?.clientTimezone?.trim() || detectClientTimezone();
    try {
      const result = await this.ws.call('chat.send', {
        sessionId,
        content: trimmed,
        ...(attachmentIds && attachmentIds.length > 0 ? { attachmentIds } : {}),
        clientMessageId,
        ...(options?.mentionBotIds?.length ? { mentionBotIds: options.mentionBotIds } : {}),
        ...(options?.mentionAll ? { mentionAll: true } : {}),
        ...(clientTimezone ? { clientTimezone } : {}),
        ...(options?.turnOverrides ? { turnOverrides: options.turnOverrides } : {}),
      });
      if (result.queued && result.pendingMessage) {
        this.updateState({
          pendingMessageBySessionId: {
            ...this.state.pendingMessageBySessionId,
            [sessionId]: result.pendingMessage,
          },
          chatErrorBySessionId: {
            ...this.state.chatErrorBySessionId,
            [sessionId]: null,
          },
        });
      } else if (result.deduplicated) {
        followSessionRun(this.sessionContext(), sessionId);
      }
    } catch (err) {
      if (err instanceof WsRpcError && err.code === 'SESSION_BUSY') {
        this.updateState({
          chatErrorBySessionId: { ...this.state.chatErrorBySessionId, [sessionId]: err.message },
        });
        followSessionRun(this.sessionContext(), sessionId);
      }
      throw err;
    }
  }

  /** Aborts the active run (if any) and immediately dispatches the pending message. */
  async interruptAndSendPending(sessionId: string): Promise<void> {
    await this.ws.call('chat.pending.interrupt', { sessionId });
  }

  /** Stops the Session's run, resolving once the server has settled it. */
  async stopRun(sessionId: string): Promise<void> {
    const run = this.state.activeRunBySessionId[sessionId];
    if (run === undefined) {
      return;
    }
    const result = await this.ws.call('chat.stop', {
      sessionId,
      runId: run.runId,
    });
    if (!result.stopped) {
      followSessionRun(this.sessionContext(), sessionId);
    }
  }

  /** Resolves a pending execution approval request on a running Session turn. */
  async resolveExecutionApproval(input: {
    sessionId: string;
    runId: string;
    approvalId: string;
    decision: ExecutionApprovalDecision;
  }): Promise<WsMethodMap['chat.approval.resolve']['result']> {
    return this.ws.call('chat.approval.resolve', input);
  }

  openBrowserLive(
    input: WsMethodMap['browserLive.open']['params'],
  ): Promise<WsMethodMap['browserLive.open']['result']> {
    return this.ws.call('browserLive.open', input);
  }

  resolveBrowserLiveWsUrl(wsPath: string, ticket: string): string {
    return buildBrowserLiveWsUrl(this.baseUrl, wsPath, ticket);
  }

  listArtifacts(params?: { pinnedOnly?: boolean }): Promise<ArtifactSummaryDto[]> { return listArtifactsInClient(this.sessionContext(), params); }
  getArtifact(artifactId: string, version?: number): Promise<ArtifactDetailDto> { return getArtifactInClient(this.sessionContext(), artifactId, version); }
  pinArtifact(artifactId: string, pinned: boolean): Promise<ArtifactSummaryDto> { return pinArtifactInClient(this.sessionContext(), artifactId, pinned); }
  deleteArtifact(artifactId: string): Promise<void> { return deleteArtifactInClient(this.sessionContext(), artifactId); }
  getArtifactState(artifactId: string): Promise<ArtifactStateDto> { return getArtifactStateInClient(this.sessionContext(), artifactId); }
  patchArtifactState(input: { artifactId: string; patch: JsonObject; expectedVersion?: number }): Promise<ArtifactStateDto> { return patchArtifactStateInClient(this.sessionContext(), input); }
  getArtifactShare(artifactId: string): Promise<ArtifactShareDto | null> { return getArtifactShareInClient(this.sessionContext(), artifactId); }
  createArtifactShare(artifactId: string): Promise<{ share: ArtifactShareDto; url: string }> { return createArtifactShareInClient(this.sessionContext(), artifactId); }
  revokeArtifactShare(artifactId: string): Promise<{ revoked: true; artifactId: string }> { return revokeArtifactShareInClient(this.sessionContext(), artifactId); }

  clearAuthError(): void {
    if (this.state.authError !== null) {
      this.updateState({ authError: null });
    }
  }

  dispose(): void {
    if (this.disposed) {
      return;
    }
    this.disposed = true;
    for (const unsub of this.unsubscribers) {
      unsub();
    }
    this.unsubscribers.length = 0;
    this.sync.reset();
    this.ws.disconnect('Client disposed');
    this.listeners.clear();
  }

  private async runAuthAction(
    action: () => Promise<{ user: UserDto }>,
    fallbackError: string,
  ): Promise<void> {
    this.updateState({ isLoadingAuth: true, authError: null });
    try {
      const { user } = await action();
      await this.enterAuthenticatedWorkspace(user);
    } catch (err) {
      this.updateState({
        isLoadingAuth: false,
        authError: err instanceof Error ? err.message : fallbackError,
      });
      throw err;
    }
  }

  private async enterAuthenticatedWorkspace(user: UserDto): Promise<void> {
    if (this.disposed) {
      return;
    }
    this.machinesLoaded = false;
    this.updateState({
      authStatus: 'authenticated',
      user,
      isLoadingAuth: false,
      isLoadingWorkspace: true,
      authError: null,
    });

    try {
      await this.ws.connect();
      if (this.disposed) {
        this.ws.disconnect('Client disposed');
        return;
      }
      await this.refreshBots();
      await this.refreshWorkspaceResources();
    } finally {
      if (!this.disposed) {
        this.updateState({ isLoadingWorkspace: false });
      }
    }
  }

  private applyWsStatus(wsStatus: WsConnectionStatus): void {
    if (wsStatus !== 'connected') {
      this.machinesLoaded = false;
      this.updateState({ wsStatus, voiceSttEnabled: false, oauthProvidersConfigured: [] });
      return;
    }
    this.updateState({ wsStatus });
    if (
      this.state.authStatus !== 'authenticated' ||
      this.state.isLoadingWorkspace
    ) {
      return;
    }
    void this.resyncAfterReconnect();
  }

  private async resyncAfterReconnect(): Promise<void> {
    this.machinesLoaded = false;
    this.currentSessionIds.clear();
    await this.sync.reconnected();
    await this.refreshBots().catch(() => undefined);
    await this.refreshWorkspaceResources();
  }

  private async refreshWorkspaceResources(): Promise<void> {
    await this.refreshGroups().catch(() => []);
    await this.refreshMachines().catch(() => []);
    void this.listChannels().catch(() => []);
    void this.refreshConnectors().catch(() => []);
    void this.listSecrets().catch(() => []);
    void this.refreshRoutines().catch(() => []);
    void this.refreshMemories({ scope: 'user' }).catch(() => []);
    void this.listArtifacts().catch(() => []);
    void this.refreshSkills().catch(() => []);
  }

  private applyBotDeleted(botId: string): void {
    this.applySessionDeleted(botId, reduceBotDeleted(this.state, botId));
  }

  private applyGroupDeleted(groupId: string): void {
    this.applySessionDeleted(groupId, reduceGroupDeleted(this.state, groupId));
  }

  private applySessionDeleted(
    sessionId: string,
    reduced: { patch: Partial<ClientState>; sessionIdToLoad: string | null },
  ): void {
    this.currentSessionIds.delete(sessionId);
    this.sync.forget(sessionId);
    this.updateState(reduced.patch);
    if (reduced.sessionIdToLoad) {
      void showSessionInClient(this.sessionContext(), reduced.sessionIdToLoad, false).catch(() => undefined);
    }
  }

  private clearSessionState(): void {
    this.sync.reset();
    this.currentSessionIds.clear();
    this.machinesLoaded = false;
    this.updateState(createUnauthenticatedStatePatch());
  }

  private updateState(patch: Partial<ClientState>): void {
    this.state = applyClientStatePatch(this.state, patch, this.machinesLoaded);
    for (const listener of this.listeners) {
      listener(this.state);
    }
  }

  private groupMachineContext(): BotsClientGroupMachineContext {
    return {
      ws: this.ws,
      getState: () => this.state,
      updateState: (patch) => this.updateState(patch),
      setMachinesLoaded: (loaded) => {
        this.machinesLoaded = loaded;
      },
      applyGroupDeleted: (groupId) => this.applyGroupDeleted(groupId),
    };
  }

  private sessionContext(): BotsClientSessionContext {
    return {
      ws: this.ws,
      sync: this.sync,
      currentSessionIds: this.currentSessionIds,
      getState: () => this.state,
      updateState: (patch) => this.updateState(patch),
    };
  }
}

export function createBotsClient(options: BotsClientOptions): BotsClient {
  return new BotsClient(options);
}
