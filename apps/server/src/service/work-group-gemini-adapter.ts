import type {
  GeminiAppCheckItem,
  GeminiAppDependency,
  GeminiAppPreflightResult,
} from "./work-group-gemini-preflight.ts";

export const OSC_7501_PREFIX = "\u001b]7501;";
export const OSC_BEL = "\u0007";
export const GEMINI_APP_NAME = "gemini_app";
const DEFAULT_RESOURCE_LIMIT = 1;

export const STUCK_REPORT_LIMITS: { readonly where: number; readonly tried: number; readonly needs: number } = {
  where: 500,
  tried: 2000,
  needs: 1000,
};

interface GeminiAppSlotPort {
  acquire(input: {
    readonly scope: string;
    readonly holder: string;
    readonly limit?: number;
  }): Promise<{
    readonly scope: string;
    readonly holder: string;
    readonly status: "acquired" | "queued";
    readonly position: number;
  }>;
  release(input: { readonly scope: string; readonly holder: string }): Promise<unknown>;
}

interface GeminiAppSlotAcquireInput {
  readonly projectId: string;
  readonly machineId: string;
  readonly accountAlias?: string;
  readonly holder: string;
  readonly projectLimit?: number;
}

interface GeminiAppSlotReleaseInput {
  readonly projectId: string;
  readonly machineId: string;
  readonly accountAlias?: string;
  readonly holder: string;
}

export interface GeminiAppDeviceCheckerPort {
  check(input: { readonly machine: string }): Promise<GeminiAppPreflightResult>;
}

interface FailedGeminiAppDeviceSummary {
  readonly machine: string;
  readonly message: string;
  readonly checks: readonly GeminiAppCheckItem[];
  readonly missingDependencies: readonly GeminiAppDependency[];
  readonly needsInstallConsent: boolean;
}

export type GeminiAppDeviceSelectionResult =
  | { readonly ok: true; readonly machine: string; readonly mode: "gemini_app" }
  | {
      readonly ok: false;
      readonly kind: "stuck";
      readonly devices: readonly FailedGeminiAppDeviceSummary[];
      readonly message: string;
    };

export type StuckErrorCode = "SCREEN_LOCKED" | "SESSION_LOGGED_OUT" | "GEMINI_WINDOW_INACCESSIBLE";

export const STUCK_REMEDIATION: Readonly<Record<StuckErrorCode, string>> = {
  SCREEN_LOCKED:
    "Unlock the macOS target screen manually, verify `ioreg -n Root -d1 -a` reports unlocked, then resume the task.",
  SESSION_LOGGED_OUT:
    "Open Gemini App on the macOS target device, sign in again until the main window is ready, then resume the task.",
  GEMINI_WINDOW_INACCESSIBLE:
    "Confirm Gemini App is open and visible, verify Herdr Core.app has Accessibility permission in a fresh terminal (`agent-desktop status`), then resume the task.",
};

/**
 * Builds the `orca-slots` resource scope key for a Gemini App instance on a device.
 */
export function geminiAppSlotScope(machineId: string, accountAlias?: string): string {
  if (accountAlias !== undefined && accountAlias.length > 0) {
    return `resource:${machineId}:${GEMINI_APP_NAME}:${accountAlias}`;
  }
  return `resource:${machineId}:${GEMINI_APP_NAME}`;
}

function errorMessage(err: unknown): string {
  return err instanceof Error ? err.message : String(err);
}

function toError(err: unknown): Error {
  return err instanceof Error ? err : new Error(String(err));
}

async function rollbackProjectSlot(
  slots: GeminiAppSlotPort,
  projectScope: string,
  holder: string,
  acquireErr: unknown,
): Promise<never> {
  try {
    await slots.release({ scope: projectScope, holder });
  } catch (rollbackErr: unknown) {
    throw new AggregateError(
      [acquireErr, rollbackErr],
      `Failed to acquire resource slot and roll back "${projectScope}" for "${holder}": ${errorMessage(acquireErr)}; rollback: ${errorMessage(rollbackErr)}`,
      { cause: rollbackErr },
    );
  }
  throw toError(acquireErr);
}

/**
 * Acquires the project-level slot first and only acquires the single-capacity
 * Gemini App resource slot once the project slot is held. Rolls back the
 * project slot if acquiring the resource slot throws.
 */
export async function acquireGeminiAppSlots(
  slots: GeminiAppSlotPort,
  input: GeminiAppSlotAcquireInput,
): Promise<{ readonly status: "acquired" | "queued" }> {
  const projectScope = `project:${input.projectId}`;
  const resourceScope = geminiAppSlotScope(input.machineId, input.accountAlias);
  const projectRes = await slots.acquire({
    scope: projectScope,
    holder: input.holder,
    ...(input.projectLimit !== undefined ? { limit: input.projectLimit } : {}),
  });
  if (projectRes.status !== "acquired") {
    return { status: "queued" };
  }
  try {
    const resourceRes = await slots.acquire({
      scope: resourceScope,
      holder: input.holder,
      limit: DEFAULT_RESOURCE_LIMIT,
    });
    return { status: resourceRes.status === "acquired" ? "acquired" : "queued" };
  } catch (err: unknown) {
    return rollbackProjectSlot(slots, projectScope, input.holder, err);
  }
}

/**
 * Attempts to release both the Gemini App resource slot and the project-level
 * slot, surfacing any release error(s) after both attempts complete.
 */
export async function releaseGeminiAppSlots(
  slots: GeminiAppSlotPort,
  input: GeminiAppSlotReleaseInput,
): Promise<void> {
  const scopes = [
    geminiAppSlotScope(input.machineId, input.accountAlias),
    `project:${input.projectId}`,
  ];
  const errors: unknown[] = [];
  for (const scope of scopes) {
    try {
      await slots.release({ scope, holder: input.holder });
    } catch (err: unknown) {
      errors.push(err);
    }
  }
  const firstError = errors[0];
  if (errors.length === 1 && firstError !== undefined) {
    throw toError(firstError);
  }
  if (errors.length > 1) {
    const detail = errors.map(errorMessage).join("; ");
    throw new AggregateError(
      errors,
      `Failed to release Gemini App slots for "${input.holder}": ${detail}`,
    );
  }
}

function summarizeDeviceFailure(result: GeminiAppPreflightResult): string {
  if (result.message !== undefined && result.message.length > 0) return result.message;
  const parts = result.checks
    .filter((item) => item.status === "fail")
    .map((item) => `${item.id}: ${item.message}`);
  if (result.missingDependencies.length > 0) {
    parts.push(`missingDependencies: ${result.missingDependencies.join(", ")}`);
  }
  return parts.length > 0 ? parts.join("; ") : `Device "${result.machine}" failed preflight.`;
}

/**
 * Selects the first candidate macOS device passing all Gemini App preflight checks.
 * Returns `stuck` when none pass and never falls back to CLI mode.
 */
export async function selectGeminiAppDevice(
  deps: { readonly checker: GeminiAppDeviceCheckerPort },
  input: { readonly candidates: readonly string[] },
): Promise<GeminiAppDeviceSelectionResult> {
  const failed: FailedGeminiAppDeviceSummary[] = [];
  for (const machine of input.candidates) {
    const result = await deps.checker.check({ machine });
    if (result.ok) {
      return { ok: true, machine, mode: "gemini_app" };
    }
    failed.push({
      machine,
      message: summarizeDeviceFailure(result),
      checks: result.checks,
      missingDependencies: result.missingDependencies,
      needsInstallConsent: result.needsInstallConsent,
    });
  }
  const detail = failed.map((item) => `${item.machine}: ${item.message}`).join(" | ");
  const message =
    failed.length > 0
      ? `No eligible macOS device passed Gemini App preflight checks (${detail}).`
      : "No candidate devices were provided for Gemini App preflight.";
  return { ok: false, kind: "stuck", devices: failed, message };
}
