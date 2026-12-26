import {
  AgentIdSchema,
  TerminalIdSchema,
  type AgentSummary,
  type PlainTerminalSummary,
  type ProjectGroup,
} from "@orca-board/contract";
import { useCallback, useEffect, useLayoutEffect, useRef, useState } from "react";
import { subscribeUnsentDraftChanges } from "../../conversation/delivery/unsent-drafts.ts";
import {
  readBrowserStorageItem,
  tryGetBrowserStorage,
  tryRemoveStorageItem,
  writeBrowserStorageItem,
} from "../../shared/shell/safe-storage.ts";
import type { WorkspaceSelection } from "./use-sidebar-workspace.ts";

const LAST_SELECTION_STORAGE_KEY = "orca-board.last-selection";
const RELOAD_GUARD_KEY = "orca-board.version-reload-attempted";
const NO_VERSION_SENTINEL = "__no_version__";
const HEALTH_VERSION_TIMEOUT_MS = 3_000;

type VersionMismatchStatus = "reloading" | "held_by_draft" | "reload_blocked";

function toErrorReason(err: unknown): string {
  return err instanceof Error ? err.message : String(err);
}

function encodeSelection(selection: WorkspaceSelection): string {
  return selection.kind === "agent" ? `a:${selection.agentId}` : `t:${selection.terminalId}`;
}

function readLastBoardSelection(): WorkspaceSelection | null {
  const raw = readBrowserStorageItem("session", LAST_SELECTION_STORAGE_KEY);
  if (raw === null) return null;
  if (raw.startsWith("a:")) {
    const parsed = AgentIdSchema.safeParse(raw.slice(2));
    return parsed.success ? { kind: "agent", agentId: parsed.data } : null;
  }
  if (raw.startsWith("t:")) {
    const parsed = TerminalIdSchema.safeParse(raw.slice(2));
    return parsed.success ? { kind: "terminal", terminalId: parsed.data } : null;
  }
  return null;
}

export function writeLastBoardSelection(selection: WorkspaceSelection): void {
  writeBrowserStorageItem("session", LAST_SELECTION_STORAGE_KEY, encodeSelection(selection));
}

export function clearLastBoardSelection(): void {
  const storageRes = tryGetBrowserStorage("session");
  if (!storageRes.ok || storageRes.value === null) return;
  tryRemoveStorageItem(storageRes.value, LAST_SELECTION_STORAGE_KEY);
}

type ResolvedSelectionTarget =
  | { readonly kind: "agent"; readonly agent: AgentSummary }
  | { readonly kind: "terminal"; readonly terminal: PlainTerminalSummary };

function findSelectionInProjects(
  projects: readonly ProjectGroup[],
  target: WorkspaceSelection,
): ResolvedSelectionTarget | null {
  for (const group of projects) {
    if (target.kind === "agent") {
      const hit = group.agents.find((agent) => agent.id === target.agentId);
      if (hit !== undefined) return { kind: "agent", agent: hit };
    } else {
      const hit = (group.terminals ?? []).find((terminal) => terminal.id === target.terminalId);
      if (hit !== undefined) return { kind: "terminal", terminal: hit };
    }
  }
  return null;
}

export interface UseRestoreLastSelectionParams {
  readonly isAuthenticated: boolean;
  readonly hasSnapshot: boolean;
  readonly projects: readonly ProjectGroup[];
  readonly hasSelection: boolean;
  readonly suppressRestore: boolean;
  readonly waitForAlertPickup: boolean;
  readonly onRestoreAgent: (agent: AgentSummary) => void;
  readonly onRestoreTerminal: (terminal: PlainTerminalSummary) => void;
}

export function useRestoreLastSelection(params: UseRestoreLastSelectionParams): {
  readonly markManualNavigation: () => void;
  readonly hasRestorableSelection: boolean;
} {
  const consumedRef = useRef<boolean>(false);
  const callbacksRef = useRef({
    onRestoreAgent: params.onRestoreAgent,
    onRestoreTerminal: params.onRestoreTerminal,
  });

  useLayoutEffect(() => {
    callbacksRef.current = {
      onRestoreAgent: params.onRestoreAgent,
      onRestoreTerminal: params.onRestoreTerminal,
    };
  });

  useLayoutEffect(() => {
    if (!params.isAuthenticated) {
      consumedRef.current = false;
      return;
    }
    if (!params.hasSnapshot || params.waitForAlertPickup || consumedRef.current) return;
    consumedRef.current = true;
    if (params.suppressRestore || params.hasSelection) return;
    const stored = readLastBoardSelection();
    if (stored === null) return;
    const resolved = findSelectionInProjects(params.projects, stored);
    if (resolved === null) {
      clearLastBoardSelection();
      return;
    }
    if (resolved.kind === "agent") {
      callbacksRef.current.onRestoreAgent(resolved.agent);
    } else {
      callbacksRef.current.onRestoreTerminal(resolved.terminal);
    }
  }, [
    params.hasSelection,
    params.hasSnapshot,
    params.isAuthenticated,
    params.projects,
    params.suppressRestore,
    params.waitForAlertPickup,
  ]);

  const markManualNavigation = useCallback((): void => {
    consumedRef.current = true;
  }, []);

  const stored = params.isAuthenticated ? readLastBoardSelection() : null;
  const hasRestorableSelection =
    stored !== null && findSelectionInProjects(params.projects, stored) !== null;
  return { markManualNavigation, hasRestorableSelection };
}

type HealthVersionResult =
  | { readonly ok: true; readonly value: string | null }
  | { readonly ok: false; readonly reason: string };

function readContractVersionFromHealthBody(body: unknown): string | null {
  if (typeof body !== "object" || body === null) return null;
  if (!("contractVersion" in body)) return null;
  const raw: unknown = Reflect.get(body, "contractVersion");
  if (typeof raw !== "string") return null;
  const trimmed = raw.trim();
  return trimmed.length > 0 ? trimmed : null;
}

async function fetchContractVersionFromHealth(
  fetchHealth: () => Promise<Response>,
): Promise<HealthVersionResult> {
  try {
    const response = await fetchHealth();
    if (!response.ok) return { ok: false, reason: `health_status_${String(response.status)}` };
    const body: unknown = await response.json();
    return { ok: true, value: readContractVersionFromHealthBody(body) };
  } catch (err: unknown) {
    return { ok: false, reason: toErrorReason(err) };
  }
}

const CONNECTED_GUARD_PREFIX = "connected:";
const PENDING_GUARD_PREFIX = "pending:";

interface ReloadGuardRecord {
  readonly version: string;
  readonly connected: boolean;
}

function parseReloadGuard(raw: string | null): ReloadGuardRecord | null {
  if (raw === null || raw.length === 0) return null;
  if (raw.startsWith(CONNECTED_GUARD_PREFIX)) {
    const version = raw.slice(CONNECTED_GUARD_PREFIX.length);
    return version.length > 0 ? { version, connected: true } : null;
  }
  if (raw.startsWith(PENDING_GUARD_PREFIX)) {
    const version = raw.slice(PENDING_GUARD_PREFIX.length);
    return version.length > 0 ? { version, connected: false } : null;
  }
  return { version: raw, connected: false };
}

function writeReloadGuard(record: ReloadGuardRecord): boolean {
  const prefix = record.connected ? CONNECTED_GUARD_PREFIX : PENDING_GUARD_PREFIX;
  return writeBrowserStorageItem("session", RELOAD_GUARD_KEY, `${prefix}${record.version}`);
}

function markVersionReloadGuardConnected(): void {
  const guard = parseReloadGuard(readBrowserStorageItem("session", RELOAD_GUARD_KEY));
  if (guard === null || guard.connected) return;
  writeReloadGuard({ version: guard.version, connected: true });
}

function shouldBlockReload(
  previousGuard: ReloadGuardRecord | null,
  serverVersion: string | null,
): string | null {
  if (previousGuard === null) return null;
  if (serverVersion === null) {
    return previousGuard.connected ? null : "no_version_after_reload_attempted";
  }
  return previousGuard.version === serverVersion ? "same_version_reload_attempted" : null;
}

async function fetchContractVersionWithTimeout(
  fetchHealth: () => Promise<Response>,
): Promise<HealthVersionResult> {
  let timerId: ReturnType<typeof globalThis.setTimeout> | undefined;
  const timeoutPromise = new Promise<HealthVersionResult>((resolve) => {
    timerId = globalThis.setTimeout(() => {
      resolve({ ok: false, reason: "timeout" });
    }, HEALTH_VERSION_TIMEOUT_MS);
  });
  try {
    return await Promise.race([fetchContractVersionFromHealth(fetchHealth), timeoutPromise]);
  } finally {
    if (timerId !== undefined) globalThis.clearTimeout(timerId);
  }
}

type ReloadAttemptOutcome =
  | { readonly kind: "reloaded" }
  | { readonly kind: "held" }
  | { readonly kind: "blocked"; readonly reason: string };

async function attemptVersionMismatchReload(params: {
  readonly fetchHealth: () => Promise<Response>;
  readonly onReload: () => void;
  readonly shouldHold: () => boolean;
  readonly wasConnected: boolean;
}): Promise<ReloadAttemptOutcome> {
  const healthRes = await fetchContractVersionWithTimeout(params.fetchHealth);
  if (params.shouldHold()) return { kind: "held" };
  const serverVersion = healthRes.ok ? healthRes.value : null;
  const previousGuard = parseReloadGuard(readBrowserStorageItem("session", RELOAD_GUARD_KEY));
  const blockReason = shouldBlockReload(previousGuard, serverVersion);
  if (blockReason !== null) {
    return { kind: "blocked", reason: blockReason };
  }
  const guardToken = serverVersion ?? NO_VERSION_SENTINEL;
  if (!writeReloadGuard({ version: guardToken, connected: false }) && !params.wasConnected) {
    return { kind: "blocked", reason: "guard_not_stored" };
  }
  params.onReload();
  return { kind: "reloaded" };
}

export interface UseVersionMismatchControllerParams {
  readonly versionMismatch: boolean;
  readonly isConnectedWithSnapshot: boolean;
  readonly hasUnsentDraft: () => boolean;
  readonly fetchHealth: () => Promise<Response>;
  readonly onReload: () => void;
}

export interface VersionMismatchController {
  readonly status: VersionMismatchStatus;
  readonly reloadNow: () => void;
}

export function useVersionMismatchController(
  params: UseVersionMismatchControllerParams,
): VersionMismatchController {
  const [reloadBlocked, setReloadBlocked] = useState<boolean>(false);
  const [hasUnsentDraftNow, setHasUnsentDraftNow] = useState<boolean>(false);
  const reloadInFlightRef = useRef<boolean>(false);
  const wasConnectedRef = useRef<boolean>(false);
  const latestRef = useRef(params);

  useLayoutEffect(() => {
    latestRef.current = params;
  });

  useEffect(() => {
    if (params.isConnectedWithSnapshot) {
      wasConnectedRef.current = true;
      markVersionReloadGuardConnected();
    }
  }, [params.isConnectedWithSnapshot]);

  useEffect(() => {
    if (!params.versionMismatch) {
      reloadInFlightRef.current = false;
      return undefined;
    }
    let cancelled = false;
    const tryStartReload = (): void => {
      if (reloadInFlightRef.current || latestRef.current.hasUnsentDraft()) return;
      reloadInFlightRef.current = true;
      attemptVersionMismatchReload({
        fetchHealth: latestRef.current.fetchHealth,
        onReload: latestRef.current.onReload,
        shouldHold: () => cancelled || latestRef.current.hasUnsentDraft(),
        wasConnected: wasConnectedRef.current,
      })
        .then((outcome) => {
          if (cancelled) return;
          if (outcome.kind === "held") {
            reloadInFlightRef.current = false;
            setHasUnsentDraftNow(latestRef.current.hasUnsentDraft());
          } else if (outcome.kind === "blocked") {
            setReloadBlocked(true);
          }
        })
        .catch((err: unknown) => {
          if (!cancelled) setReloadBlocked(true);
          return { ok: false as const, reason: toErrorReason(err) };
        });
    };
    tryStartReload();
    const unsub = subscribeUnsentDraftChanges(() => {
      setHasUnsentDraftNow(latestRef.current.hasUnsentDraft());
      tryStartReload();
    });
    return () => {
      cancelled = true;
      unsub();
    };
  }, [params.versionMismatch]);

  const reloadNow = useCallback((): void => {
    latestRef.current.onReload();
  }, []);

  const status: VersionMismatchStatus =
    params.versionMismatch && (params.hasUnsentDraft() || hasUnsentDraftNow)
      ? "held_by_draft"
      : params.versionMismatch && reloadBlocked
        ? "reload_blocked"
        : "reloading";

  return { status, reloadNow };
}
