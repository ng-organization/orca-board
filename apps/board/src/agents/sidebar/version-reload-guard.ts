import { CONTRACT_VERSION, parseJson } from "@orca-board/contract";
import { z } from "zod";
import {
  readBrowserStorageItem,
  writeBrowserStorageItem,
} from "../../shared/shell/safe-storage.ts";

const RELOAD_GUARD_KEY = "orca-board.version-reload-attempted";
export const MAX_NO_VERSION_RELOADS = 2;
const NO_VERSION_SENTINEL = "__no_version__";
const CONNECTED_GUARD_PREFIX = "connected:";
const PENDING_GUARD_PREFIX = "pending:";

const ReloadGuardSchema = z.object({
  pageVersion: z.string().min(1),
  tried: z.array(z.string().min(1)),
  noVersionReloads: z.number().int().min(0),
  connected: z.boolean(),
});

export type ReloadGuardRecord = z.infer<typeof ReloadGuardSchema>;

export type ReloadGuardDecision =
  | { readonly kind: "allow"; readonly nextGuard: ReloadGuardRecord }
  | { readonly kind: "block"; readonly reason: string };

type GuardJsonParseResult =
  | { readonly ok: true; readonly value: ReloadGuardRecord }
  | { readonly ok: false; readonly reason: "invalid_guard_json" };

export function createEmptyReloadGuard(pageVersion: string): ReloadGuardRecord {
  return {
    pageVersion,
    tried: [],
    noVersionReloads: 0,
    connected: false,
  };
}

function createExhaustedReloadGuard(pageVersion: string): ReloadGuardRecord {
  return {
    pageVersion,
    tried: [],
    noVersionReloads: MAX_NO_VERSION_RELOADS,
    connected: false,
  };
}

function legacyGuardFromVersion(
  version: string,
  connected: boolean,
  currentPageVersion: string,
): ReloadGuardRecord {
  if (version.length === 0) return createExhaustedReloadGuard(currentPageVersion);
  if (version === NO_VERSION_SENTINEL) {
    return {
      pageVersion: currentPageVersion,
      tried: [],
      noVersionReloads: 1,
      connected,
    };
  }
  return {
    pageVersion: currentPageVersion,
    tried: [version],
    noVersionReloads: 0,
    connected,
  };
}

function safeParseGuardJson(raw: string): GuardJsonParseResult {
  try {
    return { ok: true, value: parseJson(raw, ReloadGuardSchema) };
  } catch {
    return { ok: false, reason: "invalid_guard_json" };
  }
}

/**
 * 解析存储里的防反复刷新记号（纯函数，不碰浏览器）。
 * - 未存（null）：返回当前页面版本的空记录。
 * - 新版 JSON：pageVersion 与当前页面不同说明已真升级成功，整份作废从头记；坏 JSON 或字段不合法按已耗尽处理，防反复刷新。
 * - 老写法（connected:... / pending:... / 光一个版本号）：按当前页面已尝试过该版本折算，避免升级过渡期反复刷新。
 */
export function parseReloadGuard(raw: string | null, currentPageVersion: string): ReloadGuardRecord {
  if (raw === null) return createEmptyReloadGuard(currentPageVersion);
  if (raw.trim().length === 0) return createExhaustedReloadGuard(currentPageVersion);
  if (raw.startsWith("{")) {
    const parsed = safeParseGuardJson(raw);
    if (!parsed.ok) return createExhaustedReloadGuard(currentPageVersion);
    return parsed.value.pageVersion === currentPageVersion
      ? parsed.value
      : createEmptyReloadGuard(currentPageVersion);
  }
  if (raw.startsWith(CONNECTED_GUARD_PREFIX)) {
    return legacyGuardFromVersion(raw.slice(CONNECTED_GUARD_PREFIX.length), true, currentPageVersion);
  }
  if (raw.startsWith(PENDING_GUARD_PREFIX)) {
    return legacyGuardFromVersion(raw.slice(PENDING_GUARD_PREFIX.length), false, currentPageVersion);
  }
  return legacyGuardFromVersion(raw, false, currentPageVersion);
}

/**
 * 根据当前记号与后台版本判断是否允许再次自动刷新（纯函数，不碰浏览器）。
 */
export function evaluateReloadGuard(
  guard: ReloadGuardRecord,
  serverVersion: string | null,
): ReloadGuardDecision {
  if (serverVersion !== null) {
    if (guard.tried.includes(serverVersion)) {
      return { kind: "block", reason: "same_version_reload_attempted" };
    }
    return {
      kind: "allow",
      nextGuard: {
        ...guard,
        tried: [...guard.tried, serverVersion],
        connected: false,
      },
    };
  }
  const attempted = guard.tried.length > 0 || guard.noVersionReloads > 0;
  if ((attempted && !guard.connected) || guard.noVersionReloads >= MAX_NO_VERSION_RELOADS) {
    return { kind: "block", reason: "no_version_after_reload_attempted" };
  }
  return {
    kind: "allow",
    nextGuard: {
      ...guard,
      noVersionReloads: guard.noVersionReloads + 1,
      connected: false,
    },
  };
}

/**
 * 刷完正常连上并拿到快照时，把记号标为已连上（纯函数，无需更新则返回 null）。
 */
export function markReloadGuardConnected(guard: ReloadGuardRecord): ReloadGuardRecord | null {
  if (guard.connected || (guard.tried.length === 0 && guard.noVersionReloads === 0)) {
    return null;
  }
  return { ...guard, connected: true };
}

export function readVersionReloadGuard(currentPageVersion: string = CONTRACT_VERSION): ReloadGuardRecord {
  return parseReloadGuard(readBrowserStorageItem("session", RELOAD_GUARD_KEY), currentPageVersion);
}

export function writeVersionReloadGuard(record: ReloadGuardRecord): boolean {
  return writeBrowserStorageItem("session", RELOAD_GUARD_KEY, JSON.stringify(record));
}

export function markVersionReloadGuardConnected(currentPageVersion: string = CONTRACT_VERSION): void {
  const updated = markReloadGuardConnected(readVersionReloadGuard(currentPageVersion));
  if (updated !== null) {
    writeVersionReloadGuard(updated);
  }
}
