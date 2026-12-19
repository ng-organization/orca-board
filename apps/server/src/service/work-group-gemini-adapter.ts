import type { StuckReportPayload } from "@orca-board/contract";
import { HerdrStatusEventDataSchema } from "../adapters/herdr-types.ts";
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

type GeminiAppOscState = "idle" | "working" | "done" | "blocked" | "error";

export interface GeminiAppOscInput {
  readonly state: GeminiAppOscState;
  readonly msg?: string;
  readonly kind?: string | null;
  readonly title?: string;
  readonly progress?: number | null;
}

type GeminiAppDriverResult =
  | { readonly ok: true; readonly summary?: string }
  | { readonly ok: false; readonly code: string; readonly message: string };

interface GeminiAppDriverPort {
  run(input: { readonly task: string }): Promise<GeminiAppDriverResult>;
}

export interface GeminiAppAdapterDeps {
  readonly driver: GeminiAppDriverPort;
  readonly write: (chunk: string) => void;
  readonly reportStuck: (payload: StuckReportPayload) => void | Promise<void>;
}

export interface GeminiAppAdapterResult {
  readonly state: "done" | "blocked" | "error";
  readonly code?: string;
  readonly summary?: string;
}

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

const STUCK_CODE_PATTERN = /^(SCREEN_LOCKED|SESSION_LOGGED_OUT|GEMINI_WINDOW_INACCESSIBLE)\b/u;

export const STUCK_REMEDIATION: Readonly<Record<StuckErrorCode, string>> = {
  SCREEN_LOCKED:
    "Unlock the macOS target screen manually, verify `ioreg -n Root -d1 -a` reports unlocked, then resume the task.",
  SESSION_LOGGED_OUT:
    "Open Gemini App on the macOS target device, sign in again until the main window is ready, then resume the task.",
  GEMINI_WINDOW_INACCESSIBLE:
    "Confirm Gemini App is open and visible, verify Herdr Core.app has Accessibility permission in a fresh terminal (`agent-desktop status`), then resume the task.",
};

function isStuckErrorCode(code: string): code is StuckErrorCode {
  return (
    code === "SCREEN_LOCKED" ||
    code === "SESSION_LOGGED_OUT" ||
    code === "GEMINI_WINDOW_INACCESSIBLE"
  );
}

function matchLeadingStuckCode(message: string): StuckErrorCode | null {
  const matched = STUCK_CODE_PATTERN.exec(message.trim());
  const code = matched?.[1];
  return code !== undefined && isStuckErrorCode(code) ? code : null;
}

function clip(value: string, maxLength: number): string {
  return value.length <= maxLength ? value : `${value.slice(0, maxLength - 1)}…`;
}

/**
 * Formats an OSC 7501 status sequence whose JSON payload strictly conforms to
 * herdr-core `HerdrStatusSchema` with `app: "gemini_app"`.
 */
export function formatGeminiAppOsc(status: GeminiAppOscInput): string {
  const candidate = {
    state: status.state,
    app: GEMINI_APP_NAME,
    ...(status.kind !== undefined ? { kind: status.kind } : {}),
    ...(status.msg !== undefined ? { msg: status.msg } : {}),
    ...(status.title !== undefined ? { title: status.title } : {}),
    ...(status.progress !== undefined ? { progress: status.progress } : {}),
  };
  const parsed = HerdrStatusEventDataSchema.parse({ status: candidate }).status;
  return `${OSC_7501_PREFIX}${JSON.stringify(parsed)}${OSC_BEL}`;
}

async function emitBlockedAndReportStuck(
  deps: GeminiAppAdapterDeps,
  task: string,
  code: StuckErrorCode,
  message: string,
): Promise<GeminiAppAdapterResult> {
  const kind = code === "SESSION_LOGGED_OUT" ? "auth" : "permission";
  deps.write(formatGeminiAppOsc({ state: "blocked", kind, msg: `${code}: ${message}` }));
  const payload: StuckReportPayload = {
    kind: "stuck",
    where: clip(`gemini_app (${code})`, STUCK_REPORT_LIMITS.where),
    tried: clip(`Executed gemini_app task "${task}" once with 0 retries. ${message}`, STUCK_REPORT_LIMITS.tried),
    needs: clip(STUCK_REMEDIATION[code], STUCK_REPORT_LIMITS.needs),
  };
  await deps.reportStuck(payload);
  return { state: "blocked", code };
}

/**
 * Runs a single `gemini_app` task through the injected driver with OSC 7501 telemetry.
 * Mid-run screen lock, logout, or inaccessible window conditions immediately emit
 * `blocked` and report `stuck` without retrying.
 */
export async function runGeminiAppAdapter(
  deps: GeminiAppAdapterDeps,
  input: { readonly task: string },
): Promise<GeminiAppAdapterResult> {
  deps.write(formatGeminiAppOsc({ state: "working", msg: `Running gemini_app task: ${input.task}` }));
  let result: GeminiAppDriverResult;
  try {
    result = await deps.driver.run({ task: input.task });
  } catch (err: unknown) {
    const message = err instanceof Error ? err.message : String(err);
    const stuckCode = matchLeadingStuckCode(message);
    if (stuckCode !== null) {
      return emitBlockedAndReportStuck(deps, input.task, stuckCode, message);
    }
    deps.write(formatGeminiAppOsc({ state: "error", msg: message }));
    return { state: "error" };
  }
  if (result.ok) {
    deps.write(
      formatGeminiAppOsc({
        state: "done",
        msg: result.summary ?? "gemini_app task completed",
      }),
    );
    return {
      state: "done",
      ...(result.summary !== undefined ? { summary: result.summary } : {}),
    };
  }
  if (isStuckErrorCode(result.code)) {
    return emitBlockedAndReportStuck(deps, input.task, result.code, result.message);
  }
  deps.write(formatGeminiAppOsc({ state: "error", msg: `${result.code}: ${result.message}` }));
  return { state: "error", code: result.code };
}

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
