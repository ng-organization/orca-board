export interface BadgeHostLike {
  setAppBadge?(count: number): Promise<void>;
  clearAppBadge?(): Promise<void>;
  setTitle?(title: string): void;
}

type BadgeCallOutcome =
  | { readonly ok: true }
  | { readonly ok: false; readonly reason: string };

const BASE_BOARD_TITLE = "orca-board";

function formatErrorReason(err: unknown): string {
  return err instanceof Error ? err.message : String(err);
}

function normalizeUnreadCount(totalUnread: number): number {
  if (!Number.isFinite(totalUnread) || totalUnread <= 0) {
    return 0;
  }
  return Math.floor(totalUnread);
}

function formatBoardTitle(count: number): string {
  return count > 0 ? `(${String(count)}) ${BASE_BOARD_TITLE}` : BASE_BOARD_TITLE;
}

function readProp(container: object, key: string): unknown {
  return Reflect.get(container, key);
}

function buildDefaultBadgeHost(): BadgeHostLike {
  const result: BadgeHostLike = {};
  const nav = readProp(globalThis, "navigator");
  if (typeof nav === "object" && nav !== null) {
    const rawSetBadge = readProp(nav, "setAppBadge");
    if (typeof rawSetBadge === "function") {
      result.setAppBadge = (count: number): Promise<void> =>
        Promise.resolve(Reflect.apply(rawSetBadge, nav, [count])).then(() => undefined);
    }
    const rawClearBadge = readProp(nav, "clearAppBadge");
    if (typeof rawClearBadge === "function") {
      result.clearAppBadge = (): Promise<void> =>
        Promise.resolve(Reflect.apply(rawClearBadge, nav, [])).then(() => undefined);
    }
  }
  const doc = readProp(globalThis, "document");
  if (typeof doc === "object" && doc !== null && "title" in doc) {
    result.setTitle = (title: string): void => {
      Reflect.set(doc, "title", title);
    };
  }
  return result;
}

function runSyncTitleUpdate(
  host: BadgeHostLike,
  title: string,
): BadgeCallOutcome {
  if (host.setTitle === undefined) {
    return { ok: true };
  }
  try {
    host.setTitle(title);
    return { ok: true };
  } catch (err: unknown) {
    return { ok: false, reason: formatErrorReason(err) };
  }
}

async function runAsyncBadgeCall(
  invoke: () => Promise<void>,
): Promise<BadgeCallOutcome> {
  try {
    await invoke();
    return { ok: true };
  } catch (err: unknown) {
    return { ok: false, reason: formatErrorReason(err) };
  }
}

export async function syncBoardUnreadBadge(
  totalUnread: number,
  host?: BadgeHostLike,
): Promise<void> {
  const count = normalizeUnreadCount(totalUnread);
  const resolvedHost = host ?? buildDefaultBadgeHost();
  runSyncTitleUpdate(resolvedHost, formatBoardTitle(count));
  if (count > 0) {
    if (resolvedHost.setAppBadge !== undefined) {
      await runAsyncBadgeCall(() =>
        resolvedHost.setAppBadge !== undefined
          ? resolvedHost.setAppBadge(count)
          : Promise.resolve(),
      );
    }
    return;
  }
  if (resolvedHost.clearAppBadge !== undefined) {
    await runAsyncBadgeCall(() =>
      resolvedHost.clearAppBadge !== undefined
        ? resolvedHost.clearAppBadge()
        : Promise.resolve(),
    );
  }
}
