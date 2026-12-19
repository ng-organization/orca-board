import type { HerdrDispatchPort } from "../adapters/herdr-dispatch.ts";
import type { HerdrClientPort } from "../adapters/herdr-types.ts";
import { execFailureDetail, runDeviceExec } from "./work-group-device-check-shims.ts";

const SKILL_NAME = "gemini-task-worker";
export const AGENT_DESKTOP_BIN = "agent-desktop";
const SKILL_REL_PATH = `.agents/skills/${SKILL_NAME}`;
const LOCAL_BIN_REL_PATH = `.local/bin/${AGENT_DESKTOP_BIN}`;
const SKILL_REQUIRED_FILES: readonly string[] = ["SKILL.md", "scripts/gemini_ctl.py"];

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
  hasAsked?(machine: string): boolean;
  markAsked?(machine: string): void;
}

export interface GeminiAppPreflightDeps {
  readonly client: Pick<HerdrClientPort, "execOnMachine" | "waitTerminal" | "readTerminalScreen">;
  readonly dispatch: Pick<HerdrDispatchPort, "runTerminal"> & Partial<HerdrDispatchPort>;
  readonly isGeminiLoggedIn: (input: { readonly machine: string }) => Promise<boolean>;
  readonly consentStore?: GeminiAppConsentStore;
  readonly skillSource?: string;
}

export type HomeDirResult =
  | { readonly ok: true; readonly path: string }
  | { readonly ok: false; readonly reason: string };

export type PathProbeOutcome =
  | { readonly status: "present" }
  | { readonly status: "absent" }
  | { readonly status: "error"; readonly reason: string };

export interface DependencyProbeResult {
  readonly missing: readonly GeminiAppDependency[];
  readonly probeErrors: readonly string[];
}

export interface InstallFailure {
  readonly dependency: GeminiAppDependency;
  readonly reason: string;
}

export type InstallOutcome =
  | { readonly ok: true }
  | { readonly ok: false; readonly reason: string };

export function errorDetail(err: unknown): string {
  return err instanceof Error ? err.message : String(err);
}

/**
 * Resolves the target device's absolute HOME path. Never falls back to literal `~`.
 */
export async function resolveHomeDir(
  client: GeminiAppPreflightDeps["client"],
  machine: string,
): Promise<HomeDirResult> {
  const res = await runDeviceExec(client, machine, ["printenv", "HOME"]);
  if (!res.ok) {
    return { ok: false, reason: `failed to resolve HOME on "${machine}": ${res.reason}` };
  }
  if (res.result.code !== 0) {
    return { ok: false, reason: `HOME lookup failed on "${machine}": ${execFailureDetail(res.result)}` };
  }
  const home = res.result.stdout.toString("utf8").trim().replace(/\/+$/u, "");
  if (home.length === 0 || !home.startsWith("/")) {
    const shown = home.length > 0 ? home : "(empty)";
    return {
      ok: false,
      reason: `HOME on "${machine}" is not an absolute path (got "${shown}").`,
    };
  }
  return { ok: true, path: home };
}

/**
 * Runs POSIX `test <flag> <path>`, distinguishing exit code 1 (absent) from
 * execution errors, timeouts, and exit codes >= 2.
 */
export async function probePath(
  client: GeminiAppPreflightDeps["client"],
  machine: string,
  flag: "-d" | "-f" | "-x",
  targetPath: string,
): Promise<PathProbeOutcome> {
  const res = await runDeviceExec(client, machine, ["test", flag, targetPath]);
  if (!res.ok) {
    return { status: "error", reason: `probe "test ${flag} ${targetPath}" failed: ${res.reason}` };
  }
  if (res.result.code === 0) return { status: "present" };
  if (res.result.code === 1) return { status: "absent" };
  return {
    status: "error",
    reason: `probe "test ${flag} ${targetPath}" exited unexpectedly: ${execFailureDetail(res.result)}`,
  };
}

/**
 * Runs `which <bin>`, distinguishing exit code 1 (not found on PATH) from
 * execution errors, timeouts, and unexpected exit codes.
 */
async function probeWhich(
  client: GeminiAppPreflightDeps["client"],
  machine: string,
  bin: string,
): Promise<PathProbeOutcome> {
  const res = await runDeviceExec(client, machine, ["which", bin]);
  if (!res.ok) {
    return { status: "error", reason: `probe "which ${bin}" failed: ${res.reason}` };
  }
  if (res.result.code === 0) return { status: "present" };
  if (res.result.code === 1) return { status: "absent" };
  return {
    status: "error",
    reason: `probe "which ${bin}" exited unexpectedly: ${execFailureDetail(res.result)}`,
  };
}

async function probeSkillFiles(
  client: GeminiAppPreflightDeps["client"],
  machine: string,
  home: string,
): Promise<PathProbeOutcome> {
  let absentFound = false;
  for (const relFile of SKILL_REQUIRED_FILES) {
    const filePath = `${home}/${SKILL_REL_PATH}/${relFile}`;
    const outcome = await probePath(client, machine, "-f", filePath);
    if (outcome.status === "error") return outcome;
    if (outcome.status === "absent") absentFound = true;
  }
  return absentFound ? { status: "absent" } : { status: "present" };
}

async function probeAgentDesktop(
  client: GeminiAppPreflightDeps["client"],
  machine: string,
  home: string,
): Promise<PathProbeOutcome> {
  const whichOutcome = await probeWhich(client, machine, AGENT_DESKTOP_BIN);
  if (whichOutcome.status !== "absent") return whichOutcome;
  return probePath(client, machine, "-x", `${home}/${LOCAL_BIN_REL_PATH}`);
}

/**
 * Probes required Gemini App helper dependencies without treating execution
 * failures or timeouts as missing dependencies.
 */
export async function probeMissingDependencies(
  client: GeminiAppPreflightDeps["client"],
  machine: string,
  homeResult: HomeDirResult,
): Promise<DependencyProbeResult> {
  if (!homeResult.ok) {
    return { missing: [], probeErrors: [homeResult.reason] };
  }
  const missing: GeminiAppDependency[] = [];
  const probeErrors: string[] = [];
  const skillOutcome = await probeSkillFiles(client, machine, homeResult.path);
  if (skillOutcome.status === "error") probeErrors.push(skillOutcome.reason);
  if (skillOutcome.status === "absent") missing.push(SKILL_NAME);
  const desktopOutcome = await probeAgentDesktop(client, machine, homeResult.path);
  if (desktopOutcome.status === "error") probeErrors.push(desktopOutcome.reason);
  if (desktopOutcome.status === "absent") missing.push(AGENT_DESKTOP_BIN);
  return { missing, probeErrors };
}

async function installSkillToHome(
  deps: GeminiAppPreflightDeps,
  machine: string,
  home: string,
): Promise<InstallOutcome> {
  const targetDir = `${home}/${SKILL_REL_PATH}`;
  const source = deps.skillSource?.trim() ?? "";
  if (source.length === 0 || source.startsWith("-")) {
    return {
      ok: false,
      reason: `no valid skillSource configured for "${SKILL_NAME}"; provide a git repository URL or path via deps.skillSource (or install manually into "${targetDir}").`,
    };
  }
  const res = await runDeviceExec(deps.client, machine, ["git", "clone", "--depth", "1", "--", source, targetDir]);
  if (!res.ok) return { ok: false, reason: `git clone failed: ${res.reason}` };
  if (res.result.code !== 0) return { ok: false, reason: `git clone failed: ${execFailureDetail(res.result)}` };
  const verified = await probeSkillFiles(deps.client, machine, home);
  if (verified.status === "present") return { ok: true };
  if (verified.status === "error") return { ok: false, reason: `post-install verification failed: ${verified.reason}` };
  return {
    ok: false,
    reason: `installed directory "${targetDir}" is missing required files (${SKILL_REQUIRED_FILES.join(", ")}).`,
  };
}

async function installAgentDesktopToHome(
  client: GeminiAppPreflightDeps["client"],
  machine: string,
  home: string,
): Promise<InstallOutcome> {
  const prefix = `${home}/.local`;
  const res = await runDeviceExec(client, machine, ["npm", "install", "-g", "--prefix", prefix, AGENT_DESKTOP_BIN]);
  if (!res.ok) return { ok: false, reason: `npm install failed: ${res.reason}` };
  if (res.result.code !== 0) return { ok: false, reason: `npm install failed: ${execFailureDetail(res.result)}` };
  const verified = await probeAgentDesktop(client, machine, home);
  if (verified.status === "present") return { ok: true };
  if (verified.status === "error") return { ok: false, reason: `post-install verification failed: ${verified.reason}` };
  return {
    ok: false,
    reason: `${AGENT_DESKTOP_BIN} was not executable at "${home}/${LOCAL_BIN_REL_PATH}" or on PATH after install.`,
  };
}

/**
 * Installs a single helper dependency strictly under the target device's home
 * directory and verifies the resulting files/executable exist.
 */
export async function installDependencyToHome(
  deps: GeminiAppPreflightDeps,
  machine: string,
  home: string,
  dep: GeminiAppDependency,
): Promise<InstallOutcome> {
  if (dep === SKILL_NAME) return installSkillToHome(deps, machine, home);
  return installAgentDesktopToHome(deps.client, machine, home);
}
