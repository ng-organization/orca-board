import {
  SubscribePushInputSchema,
  type GetPushConfigOutput,
  type PushClientKind,
  type SubscribePushInput,
} from "@orca-board/contract";

export type PushPermissionState = "granted" | "denied" | "default";

export interface RequestPushPermissionDeps {
  requestPermission(): Promise<PushPermissionState>;
  getPushConfig(): Promise<GetPushConfigOutput>;
  readonly pushManager: PushManager;
  subscribePush(input: SubscribePushInput): Promise<unknown>;
  readonly clientKind: PushClientKind;
}

export interface RequestPushPermissionResult {
  readonly status: "subscribed" | "denied" | "default";
}

export interface ReconcilePushSubscriptionDeps {
  readonly permission: PushPermissionState;
  readonly requiresHomeScreenGuide: boolean;
  readonly pushManager: PushManager | null;
  getPushConfig(): Promise<GetPushConfigOutput>;
  subscribePush(input: SubscribePushInput): Promise<unknown>;
  readonly clientKind: PushClientKind;
  readonly forcedVapidPublicKey?: string;
}

export interface ReconcilePushSubscriptionResult {
  readonly status:
    | "subscribed"
    | "denied"
    | "default"
    | "unsupported"
    | "needs_home_screen";
}

export function urlBase64ToUint8Array(
  base64url: string,
): Uint8Array<ArrayBuffer> {
  const paddingLength = (4 - (base64url.length % 4)) % 4;
  const padded = `${base64url}${"=".repeat(paddingLength)}`;
  const standardBase64 = padded.replace(/-/gu, "+").replace(/_/gu, "/");
  const binary = atob(standardBase64);
  const bytes = new Uint8Array(binary.length);
  for (let index = 0; index < binary.length; index += 1) {
    bytes[index] = binary.charCodeAt(index);
  }
  return bytes;
}

function encodeArrayBufferToBase64Url(buffer: ArrayBuffer): string {
  const bytes = new Uint8Array(buffer);
  let binary = "";
  for (const byte of bytes) {
    binary += String.fromCharCode(byte);
  }
  return btoa(binary)
    .replace(/\+/gu, "-")
    .replace(/\//gu, "_")
    .replace(/=+$/u, "");
}

function applicationServerKeysMatch(
  existingKey: ArrayBuffer | null,
  expectedBytes: Uint8Array,
): boolean {
  if (existingKey === null) {
    return false;
  }
  const existingBytes = new Uint8Array(existingKey);
  if (existingBytes.length !== expectedBytes.length) {
    return false;
  }
  for (let index = 0; index < existingBytes.length; index += 1) {
    if (existingBytes[index] !== expectedBytes[index]) {
      return false;
    }
  }
  return true;
}

function readSubscriptionKey(
  subscription: PushSubscription,
  jsonKeys: Record<string, string> | undefined,
  keyName: PushEncryptionKeyName,
): string {
  const fromJson = jsonKeys?.[keyName];
  if (typeof fromJson === "string" && fromJson.length > 0) {
    return fromJson;
  }
  const rawBuffer = subscription.getKey(keyName);
  if (rawBuffer === null) {
    throw new Error(`PushSubscription missing required ${keyName} key`);
  }
  return encodeArrayBufferToBase64Url(rawBuffer);
}

function buildSubscribePushInput(
  subscription: PushSubscription,
  clientKind: PushClientKind,
): SubscribePushInput {
  const serialized = subscription.toJSON();
  const p256dh = readSubscriptionKey(subscription, serialized.keys, "p256dh");
  const auth = readSubscriptionKey(subscription, serialized.keys, "auth");
  return SubscribePushInputSchema.parse({
    endpoint: subscription.endpoint,
    keys: { p256dh, auth },
    clientKind,
  });
}

async function ensureSubscribedWithKey(
  pushManager: PushManager,
  vapidPublicKey: string,
  subscribePush: (input: SubscribePushInput) => Promise<unknown>,
  clientKind: PushClientKind,
): Promise<void> {
  const expectedKeyBytes = urlBase64ToUint8Array(vapidPublicKey);
  let subscription = await pushManager.getSubscription();
  if (
    subscription !== null &&
    !applicationServerKeysMatch(
      subscription.options.applicationServerKey,
      expectedKeyBytes,
    )
  ) {
    await subscription.unsubscribe();
    subscription = null;
  }
  subscription ??= await pushManager.subscribe({
    userVisibleOnly: true,
    applicationServerKey: expectedKeyBytes,
  });
  await subscribePush(buildSubscribePushInput(subscription, clientKind));
}

export async function requestPushPermissionAndSubscribe(
  deps: RequestPushPermissionDeps,
): Promise<RequestPushPermissionResult> {
  // iOS 16.4+ standalone PWA requires permission request synchronously within the tap gesture.
  const permissionPromise = deps.requestPermission();
  const permission = await permissionPromise;
  if (permission !== "granted") {
    return { status: permission };
  }
  const config = await deps.getPushConfig();
  await ensureSubscribedWithKey(
    deps.pushManager,
    config.vapidPublicKey,
    (input) => deps.subscribePush(input),
    deps.clientKind,
  );
  return { status: "subscribed" };
}

export async function reconcilePushSubscription(
  deps: ReconcilePushSubscriptionDeps,
): Promise<ReconcilePushSubscriptionResult> {
  if (deps.requiresHomeScreenGuide) {
    return { status: "needs_home_screen" };
  }
  if (deps.pushManager === null) {
    return { status: "unsupported" };
  }
  if (deps.permission !== "granted") {
    return { status: deps.permission };
  }
  const targetVapidKey =
    deps.forcedVapidPublicKey ?? (await deps.getPushConfig()).vapidPublicKey;
  await ensureSubscribedWithKey(
    deps.pushManager,
    targetVapidKey,
    (input) => deps.subscribePush(input),
    deps.clientKind,
  );
  return { status: "subscribed" };
}
