import { LOCAL_MACHINE_CODE, parseJson } from "@orca-board/contract";
import { z } from "zod";
import type { HerdrDispatchPort } from "../adapters/herdr-dispatch.ts";
import type { HerdrClientPort } from "../adapters/herdr-types.ts";
import { execFailureDetail, runDeviceExec } from "./work-group-device-check-shims.ts";

const PREFLIGHT_WAIT_TIMEOUT_SECONDS = 15;
const SKILL_NAME = "gemini-task-worker";
const AGENT_DESKTOP_BIN = "agent-desktop";
const SKILL_REL_PATH = `.agents/skills/${SKILL_NAME}`;
const LOCAL_BIN_REL_PATH = `.local/bin/${AGENT_DESKTOP_BIN}`;

const LOCKED_PLIST_PATTERN = /<key>CGSSessionScreenIsLocked<\/key>\s*<true\s*\/>/iu;
const LOCKED_TEXT_PATTERN = /"CGSSessionScreenIsLocked"\s*=\s*(?:Yes|true|1)\b/iu;

const AxStateSchema = z.object({ state: z.string() });
const AgentDesktopPayloadSchema = z.object({
  ok: z.boolean().optional(),
  data: z
    .object({
      accessibility: AxStateSchema.optional(),
      permissions: z.object({ accessibility: AxStateSchema.optional() }).optional(),
    })
    .optional(),
});

export type GeminiAppCheckId = "macos" | "gemini_app" | "accessibility" | "screen_unlocked";
type GeminiAppCheckStatus = "pass" | "fail" | "not_applicable";
export type GeminiAppDependency = typeof SKILL_NAME | typeof AGENT_DESKTOP_BIN;

export interface GeminiAppCheckItem {
  readonly id: GeminiAppCheckId;
  readonly status: GeminiAppCheckStatus;
  readonly message: string;
  readonly guidanceSteps?: readonly string[];
}

export interface GeminiAppConsentStore {
  hasAnswered(machine: string): boolean;
  recordAnswer(machine: string, consent: boolean): void;
}

export interface GeminiAppPreflightDeps {
  readonly client: Pick<HerdrClientPort, "execOnMachine" | "waitTerminal" | "readTerminalScreen">;
  readonly dispatch: Pick<HerdrDispatchPort, "runTerminal"> & Partial<HerdrDispatchPort>;
  readonly isGeminiLoggedIn: (input: { readonly machine: string }) => Promise<boolean>;
  readonly consentStore?: GeminiAppConsentStore;
}

const GEMINI_INSTALL_GUIDANCE: readonly string[] = [
  "Install Gemini App manually into /Applications/Gemini.app (or ~/Applications/Gemini.app) on the macOS device.",
  "Launch Gemini App and sign in with your account until the main window is ready.",
  "Re-run the Gemini App preflight check.",
];

const GEMINI_LOGIN_GUIDANCE: readonly string[] = [
  "Open Gemini App on the macOS device and sign in to your account.",
  "Confirm the main workspace window is open and no login prompt is shown.",
  "Re-run the Gemini App preflight check.",
];

const AX_PERMISSION_GUIDANCE: readonly string[] = [
  "Open macOS System Settings -> Privacy & Security -> Accessibility on the target device.",
  "Enable Accessibility permission for Herdr Core.app (note: grant Herdr Core.app specifically, not just Herdr.app).",
  "Verify in a fresh herdr-core terminal by running `agent-desktop status`, then re-run preflight.",
];

const SCREEN_LOCK_GUIDANCE: readonly string[] = [
  "Unlock the screen manually on the macOS target device.",
  "Optionally adjust lock/sleep settings while running unattended Gemini App tasks.",
  "Re-run the Gemini App preflight check.",
];

const NON_MACOS_GUIDANCE: readonly string[] = [
  "Select a connected macOS device to run gemini_app roles.",
  "Ensure the macOS device has Gemini App installed, signed in, unlocked, and Accessibility granted to Herdr Core.app.",
];

function errorDetail(err: unknown): string {
  return err instanceof Error ? err.message : String(err);
}

function failItem(
  id: GeminiAppCheckId,
  message: string,
  guidanceSteps: readonly string[],
): GeminiAppCheckItem {
  return { id, status: "fail", message, guidanceSteps };
}

export async function resolveHomeDir(
  client: GeminiAppPreflightDeps["client"],
  machine: string,
): Promise<string> {
  const res = await runDeviceExec(client, machine, ["printenv", "HOME"]);
  if (res.ok && res.result.code === 0) {
    const home = res.result.stdout.toString("utf8").trim();
    if (home.length > 0) return home.replace(/\/+$/u, "");
  }
  return "~";
}

export function buildNotApplicable(id: GeminiAppCheckId, osName: string): GeminiAppCheckItem {
  return { id, status: "not_applicable", message: `Not applicable on non-macOS (${osName}).` };
}

export async function checkMacOs(
  client: GeminiAppPreflightDeps["client"],
  machine: string,
): Promise<{ readonly item: GeminiAppCheckItem; readonly osName: string }> {
  const res = await runDeviceExec(client, machine, ["uname", "-s"]);
  if (!res.ok) {
    return { osName: "unknown", item: failItem("macos", `Failed to detect OS on "${machine}": ${res.reason}`, NON_MACOS_GUIDANCE) };
  }
  const osName = res.result.stdout.toString("utf8").trim();
  if (res.result.code !== 0 || osName.length === 0) {
    const shown = osName.length > 0 ? osName : "unknown";
    return { osName: shown, item: failItem("macos", `OS check failed on "${machine}": ${execFailureDetail(res.result)}`, NON_MACOS_GUIDANCE) };
  }
  if (osName !== "Darwin") {
    return { osName, item: failItem("macos", `Target "${machine}" runs ${osName}; Gemini App requires macOS (Darwin).`, NON_MACOS_GUIDANCE) };
  }
  return { osName, item: { id: "macos", status: "pass", message: `macOS (Darwin) detected on "${machine}".` } };
}

export async function checkGeminiApp(
  deps: GeminiAppPreflightDeps,
  machine: string,
  home: string,
): Promise<GeminiAppCheckItem> {
  const systemApp = await runDeviceExec(deps.client, machine, ["test", "-d", "/Applications/Gemini.app"]);
  const appProbe =
    systemApp.ok && systemApp.result.code === 0
      ? systemApp
      : await runDeviceExec(deps.client, machine, ["test", "-d", `${home}/Applications/Gemini.app`]);
  if (!appProbe.ok || appProbe.result.code !== 0) {
    return failItem("gemini_app", `Gemini.app is not installed on "${machine}".`, GEMINI_INSTALL_GUIDANCE);
  }
  let loggedIn: boolean;
  try {
    loggedIn = await deps.isGeminiLoggedIn({ machine });
  } catch (err: unknown) {
    return failItem("gemini_app", `Failed to verify Gemini App sign-in state on "${machine}": ${errorDetail(err)}`, GEMINI_LOGIN_GUIDANCE);
  }
  if (!loggedIn) {
    return failItem("gemini_app", `Gemini App is installed on "${machine}" but not signed in.`, GEMINI_LOGIN_GUIDANCE);
  }
  return { id: "gemini_app", status: "pass", message: `Gemini.app is installed and signed in on "${machine}".` };
}

function parseAxState(screenText: string): { readonly ok: true; readonly granted: boolean } | { readonly ok: false; readonly reason: string } {
  const start = screenText.indexOf("{");
  const end = screenText.lastIndexOf("}");
  if (start < 0 || end < start) return { ok: false, reason: "no JSON object found in terminal output" };
  try {
    const parsed = parseJson(screenText.slice(start, end + 1), AgentDesktopPayloadSchema);
    if (parsed.ok === false) return { ok: false, reason: "agent-desktop reported ok: false" };
    const state = parsed.data?.permissions?.accessibility?.state ?? parsed.data?.accessibility?.state;
    return { ok: true, granted: state === "granted" };
  } catch (err: unknown) {
    return { ok: false, reason: `invalid agent-desktop JSON: ${errorDetail(err)}` };
  }
}

async function cleanupProbeTerminal(
  dispatch: GeminiAppPreflightDeps["dispatch"],
  address: string,
): Promise<string | null> {
  const errors: string[] = [];
  if (dispatch.killTerminal !== undefined) {
    try {
      await dispatch.killTerminal({ terminal: address });
    } catch (err: unknown) {
      errors.push(`kill: ${errorDetail(err)}`);
    }
  }
  if (dispatch.removeTerminal !== undefined) {
    try {
      await dispatch.removeTerminal({ terminal: address });
    } catch (err: unknown) {
      errors.push(`remove: ${errorDetail(err)}`);
    }
  }
  return errors.length > 0 ? errors.join("; ") : null;
}

function withCleanupWarning(item: GeminiAppCheckItem, warning: string | null): GeminiAppCheckItem {
  if (warning === null) return item;
  return { ...item, message: `${item.message} (probe cleanup warning: ${warning})` };
}

async function runFreshAxProbe(
  deps: GeminiAppPreflightDeps,
  machine: string,
  address: string,
): Promise<GeminiAppCheckItem> {
  if (deps.client.waitTerminal === undefined || deps.client.readTerminalScreen === undefined) {
    return failItem("accessibility", `Herdr client on "${machine}" cannot wait/read a fresh terminal.`, AX_PERMISSION_GUIDANCE);
  }
  const waited = await deps.client.waitTerminal({ terminal: address, timeout: PREFLIGHT_WAIT_TIMEOUT_SECONDS });
  const screen = await deps.client.readTerminalScreen({ terminal: address });
  if (waited.exit_code !== 0) {
    return failItem("accessibility", `Fresh terminal Accessibility check failed on "${machine}" (exit code ${String(waited.exit_code ?? "null")}).`, AX_PERMISSION_GUIDANCE);
  }
  const ax = parseAxState(screen.text);
  if (!ax.ok) {
    return failItem("accessibility", `Fresh terminal Accessibility check could not parse output on "${machine}": ${ax.reason}`, AX_PERMISSION_GUIDANCE);
  }
  if (!ax.granted) {
    return failItem("accessibility", `Herdr Core.app does not have Accessibility permission in a fresh terminal on "${machine}".`, AX_PERMISSION_GUIDANCE);
  }
  return { id: "accessibility", status: "pass", message: `Herdr Core.app Accessibility permission verified in a fresh terminal on "${machine}".` };
}

export async function checkAccessibilityInFreshTerminal(
  deps: GeminiAppPreflightDeps,
  machine: string,
): Promise<GeminiAppCheckItem> {
  if (deps.client.waitTerminal === undefined || deps.client.readTerminalScreen === undefined) {
    return failItem("accessibility", `Herdr client on "${machine}" cannot wait/read a fresh terminal for Accessibility verification.`, AX_PERMISSION_GUIDANCE);
  }
  let terminalAddress: string | null = null;
  let item: GeminiAppCheckItem;
  try {
    const term = await deps.dispatch.runTerminal({
      argv: [AGENT_DESKTOP_BIN, "status"],
      ...(machine === LOCAL_MACHINE_CODE ? {} : { on: machine }),
      labels: { purpose: "gemini-preflight-ax" },
    });
    terminalAddress = term.address;
    item = await runFreshAxProbe(deps, machine, term.address);
  } catch (err: unknown) {
    item = failItem("accessibility", `Failed to verify Accessibility in a fresh terminal on "${machine}": ${errorDetail(err)}`, AX_PERMISSION_GUIDANCE);
  }
  const warning = terminalAddress === null ? null : await cleanupProbeTerminal(deps.dispatch, terminalAddress);
  return withCleanupWarning(item, warning);
}

export async function checkScreenUnlocked(
  client: GeminiAppPreflightDeps["client"],
  machine: string,
): Promise<GeminiAppCheckItem> {
  const res = await runDeviceExec(client, machine, ["ioreg", "-n", "Root", "-d1", "-a"]);
  if (!res.ok) {
    return failItem("screen_unlocked", `Failed to check screen lock state on "${machine}": ${res.reason}`, SCREEN_LOCK_GUIDANCE);
  }
  if (res.result.code !== 0) {
    return failItem("screen_unlocked", `Screen lock check failed on "${machine}": ${execFailureDetail(res.result)}`, SCREEN_LOCK_GUIDANCE);
  }
  const output = res.result.stdout.toString("utf8");
  if (LOCKED_PLIST_PATTERN.test(output) || LOCKED_TEXT_PATTERN.test(output)) {
    return failItem("screen_unlocked", `Screen is currently locked (CGSSessionScreenIsLocked) on "${machine}".`, SCREEN_LOCK_GUIDANCE);
  }
  return { id: "screen_unlocked", status: "pass", message: `Screen is unlocked on "${machine}".` };
}

export async function probeMissingDependencies(
  client: GeminiAppPreflightDeps["client"],
  machine: string,
  home: string,
): Promise<readonly GeminiAppDependency[]> {
  const missing: GeminiAppDependency[] = [];
  const skillRes = await runDeviceExec(client, machine, ["test", "-d", `${home}/${SKILL_REL_PATH}`]);
  if (!skillRes.ok || skillRes.result.code !== 0) missing.push(SKILL_NAME);
  const whichRes = await runDeviceExec(client, machine, ["which", AGENT_DESKTOP_BIN]);
  if (!whichRes.ok || whichRes.result.code !== 0) {
    const localRes = await runDeviceExec(client, machine, ["test", "-x", `${home}/${LOCAL_BIN_REL_PATH}`]);
    if (!localRes.ok || localRes.result.code !== 0) missing.push(AGENT_DESKTOP_BIN);
  }
  return missing;
}

export async function installDependencyToHome(
  client: GeminiAppPreflightDeps["client"],
  machine: string,
  home: string,
  dep: GeminiAppDependency,
): Promise<boolean> {
  const argv =
    dep === SKILL_NAME
      ? ["mkdir", "-p", `${home}/${SKILL_REL_PATH}`]
      : ["npm", "install", "-g", "--prefix", `${home}/.local`, AGENT_DESKTOP_BIN];
  const res = await runDeviceExec(client, machine, argv);
  return res.ok && res.result.code === 0;
}

export function summarizePreflightFailure(
  machine: string,
  checks: readonly GeminiAppCheckItem[],
  missingDependencies: readonly GeminiAppDependency[],
): string {
  const parts = checks.filter((item) => item.status === "fail").map((item) => `${item.id}: ${item.message}`);
  if (missingDependencies.length > 0) {
    parts.push(`missingDependencies: ${missingDependencies.join(", ")}`);
  }
  return `Gemini App preflight failed on "${machine}": ${parts.join("; ")}`;
}
