import {
  cloneDestructiveActionPreview,
  type ActivityItem,
  type ActivityItemStatus,
  type AttentionItem,
  type PushCapability,
  type WsMethodMap,
} from '@bots/protocol';
import type { ClientState } from './bots-client-state.js';
import type { WsClient } from './ws-client.js';

export const MAX_ACTIVITY_ITEMS = 200;

export interface BotsClientActivityContext {
  readonly ws: WsClient;
  readonly getState: () => ClientState;
  readonly updateState: (patch: Partial<ClientState>) => void;
}

export interface PushSubscriptionLike {
  readonly endpoint: string;
  toJSON(): {
    endpoint?: string;
    keys?: { p256dh?: string; auth?: string };
  };
  unsubscribe(): Promise<boolean>;
}

export interface PushRegistrationLike {
  readonly pushManager: {
    getSubscription(): Promise<PushSubscriptionLike | null>;
    subscribe(options: {
      userVisibleOnly: boolean;
      applicationServerKey: Uint8Array;
    }): Promise<PushSubscriptionLike>;
  };
}

export interface PushSubscriptionOptions {
  readonly registration?: PushRegistrationLike;
  readonly deviceLabel?: string;
}

export interface NotificationConstructorLike {
  readonly permission: NotificationPermission;
  new (title: string, options?: NotificationOptions): unknown;
}

export interface HiddenTabNotificationEnv {
  readonly document?: { readonly hidden: boolean };
  readonly window?: { readonly botsDesktop?: unknown };
  readonly navigator?: { readonly userAgent?: string };
  readonly Notification?: NotificationConstructorLike;
}

function compareAttentionItems(a: AttentionItem, b: AttentionItem): number {
  return (
    a.createdAt.localeCompare(b.createdAt) ||
    a.approvalId.localeCompare(b.approvalId)
  );
}

function compareActivityItems(a: ActivityItem, b: ActivityItem): number {
  return (
    b.triggeredAt.localeCompare(a.triggeredAt) || b.id.localeCompare(a.id)
  );
}

export function reduceAttentionUpdated(
  items: readonly AttentionItem[],
): Partial<ClientState> {
  return {
    attentionItems: items
      .map((item) => ({
        ...item,
        ...(item.destructivePreview
          ? {
              destructivePreview: cloneDestructiveActionPreview(
                item.destructivePreview,
              ),
            }
          : {}),
      }))
      .sort(compareAttentionItems),
  };
}

export function reduceActivityList(
  items: readonly ActivityItem[],
): Partial<ClientState> {
  return {
    activityItems: [...items]
      .sort(compareActivityItems)
      .slice(0, MAX_ACTIVITY_ITEMS),
  };
}

export function reduceActivityUpdated(
  state: ClientState,
  item: ActivityItem,
): Partial<ClientState> {
  const exists = state.activityItems.some((entry) => entry.id === item.id);
  const next = exists
    ? state.activityItems.map((entry) => (entry.id === item.id ? item : entry))
    : [item, ...state.activityItems];
  return {
    activityItems: next.sort(compareActivityItems).slice(0, MAX_ACTIVITY_ITEMS),
  };
}

export function reducePushCapability(
  capability: PushCapability,
): Partial<ClientState> {
  return {
    pushCapability: { ...capability },
  };
}

export async function refreshAttentionInClient(
  ctx: BotsClientActivityContext,
): Promise<AttentionItem[]> {
  const { items } = await ctx.ws.call('attention.list', {});
  const patch = reduceAttentionUpdated(items);
  ctx.updateState(patch);
  return patch.attentionItems ?? [];
}

export async function refreshActivityInClient(
  ctx: BotsClientActivityContext,
  params?: { limit?: number; status?: ActivityItemStatus },
): Promise<ActivityItem[]> {
  const { items } = await ctx.ws.call('activity.list', params ?? {});
  const patch = reduceActivityList(items);
  ctx.updateState(patch);
  return patch.activityItems ?? [];
}

export async function refreshPushStatusInClient(
  ctx: BotsClientActivityContext,
): Promise<PushCapability> {
  const capability = await ctx.ws.call('push.status', {});
  ctx.updateState(reducePushCapability(capability));
  return { ...capability };
}

export function urlBase64ToUint8Array(base64String: string): Uint8Array {
  const padding = '='.repeat((4 - (base64String.length % 4)) % 4);
  const base64 = (base64String + padding).replace(/-/g, '+').replace(/_/g, '/');
  const raw = atob(base64);
  const bytes = new Uint8Array(raw.length);
  for (let i = 0; i < raw.length; i += 1) {
    bytes[i] = raw.charCodeAt(i);
  }
  return bytes;
}

async function resolvePushRegistration(
  provided?: PushRegistrationLike,
): Promise<PushRegistrationLike | null> {
  if (provided) {
    return provided;
  }
  if (
    typeof navigator === 'undefined' ||
    !('serviceWorker' in navigator) ||
    !navigator.serviceWorker
  ) {
    return null;
  }
  return (await navigator.serviceWorker.ready) as PushRegistrationLike;
}

export async function subscribeToWebPush(
  ctx: BotsClientActivityContext,
  options?: PushSubscriptionOptions,
): Promise<
  | WsMethodMap['push.subscribe']['result']
  | { subscribed: false; capability: PushCapability }
> {
  let capability = ctx.getState().pushCapability;
  if (!capability.configured || !capability.vapidPublicKey) {
    capability = await refreshPushStatusInClient(ctx);
  }
  if (!capability.configured || !capability.vapidPublicKey) {
    return { subscribed: false, capability };
  }
  const registration = await resolvePushRegistration(options?.registration);
  if (!registration?.pushManager) {
    return { subscribed: false, capability };
  }
  const subscription =
    (await registration.pushManager.getSubscription()) ??
    (await registration.pushManager.subscribe({
      userVisibleOnly: true,
      applicationServerKey: urlBase64ToUint8Array(capability.vapidPublicKey),
    }));
  const json = subscription.toJSON();
  const endpoint = json.endpoint ?? subscription.endpoint;
  const p256dh = json.keys?.p256dh;
  const auth = json.keys?.auth;
  if (!endpoint || !p256dh || !auth) {
    throw new Error('Browser push subscription is missing endpoint or keys');
  }
  const result = await ctx.ws.call('push.subscribe', {
    endpoint,
    keys: { p256dh, auth },
    ...(options?.deviceLabel ? { deviceLabel: options.deviceLabel } : {}),
  });
  ctx.updateState(reducePushCapability(result.capability));
  return result;
}

export async function unsubscribeFromWebPush(
  ctx: BotsClientActivityContext,
  options?: { registration?: PushRegistrationLike },
): Promise<WsMethodMap['push.unsubscribe']['result'] | { removed: false; capability: PushCapability }> {
  const registration = await resolvePushRegistration(options?.registration);
  const subscription = registration?.pushManager
    ? await registration.pushManager.getSubscription()
    : null;
  if (!subscription) {
    return { removed: false, capability: ctx.getState().pushCapability };
  }
  const result = await ctx.ws.call('push.unsubscribe', {
    endpoint: subscription.endpoint,
  });
  await subscription.unsubscribe().catch(() => false);
  ctx.updateState(reducePushCapability(result.capability));
  return result;
}

function readDefaultNotificationEnv(): HiddenTabNotificationEnv {
  return {
    document: typeof document === 'undefined' ? undefined : document,
    window:
      typeof window === 'undefined'
        ? undefined
        : (window as { botsDesktop?: unknown }),
    navigator: typeof navigator === 'undefined' ? undefined : navigator,
    Notification:
      typeof Notification === 'undefined' ? undefined : Notification,
  };
}

export function isElectronDesktopShell(
  env: HiddenTabNotificationEnv = readDefaultNotificationEnv(),
): boolean {
  if (env.window?.botsDesktop) {
    return true;
  }
  return /Electron/i.test(env.navigator?.userAgent ?? '');
}

export function maybeShowHiddenTabNotification(
  input: { readonly title: string; readonly body: string; readonly tag?: string },
  env: HiddenTabNotificationEnv = readDefaultNotificationEnv(),
): boolean {
  if (isElectronDesktopShell(env)) {
    return false;
  }
  if (!env.document?.hidden) {
    return false;
  }
  const Notif = env.Notification;
  if (!Notif || Notif.permission !== 'granted') {
    return false;
  }
  try {
    new Notif(input.title, {
      body: input.body,
      ...(input.tag ? { tag: input.tag } : {}),
    });
    return true;
  } catch {
    return false;
  }
}

export function notifyNewAttentionItems(
  previous: readonly AttentionItem[],
  next: readonly AttentionItem[],
  env?: HiddenTabNotificationEnv,
): void {
  const seen = new Set(previous.map((item) => item.approvalId));
  for (const item of next) {
    if (seen.has(item.approvalId)) continue;
    maybeShowHiddenTabNotification(
      {
        title: `Approval needed: ${item.toolName}`,
        body: item.summary || item.machineLabel,
        tag: `approval:${item.approvalId}`,
      },
      env,
    );
  }
}

export function notifyFailedActivityItem(
  previous: readonly ActivityItem[],
  item: ActivityItem,
  env?: HiddenTabNotificationEnv,
): void {
  if (item.status !== 'failed') {
    return;
  }
  const prev = previous.find((entry) => entry.id === item.id);
  if (prev?.status === 'failed') {
    return;
  }
  maybeShowHiddenTabNotification(
    {
      title: `Routine failed: ${item.routineName}`,
      body: item.errorMessage ?? item.summary ?? 'Execution failed',
      tag: `activity:${item.id}`,
    },
    env,
  );
}
