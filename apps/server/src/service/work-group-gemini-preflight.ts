import {
  buildNotApplicable,
  checkAccessibilityInFreshTerminal,
  checkGeminiApp,
  checkMacOs,
  checkScreenUnlocked,
  summarizePreflightFailure,
} from "./work-group-gemini-preflight-checks.ts";
import {
  installDependencyToHome,
  probeMissingDependencies,
  resolveHomeDir,
  type GeminiAppCheckItem,
  type GeminiAppConsentStore,
  type GeminiAppDependency,
  type GeminiAppPreflightDeps,
  type InstallFailure,
} from "./work-group-gemini-preflight-deps.ts";

export type {
  GeminiAppCheckItem,
  GeminiAppConsentStore,
  GeminiAppDependency,
  GeminiAppPreflightDeps,
};

export interface GeminiAppPreflightResult {
  readonly ok: boolean;
  readonly machine: string;
  readonly checks: readonly GeminiAppCheckItem[];
  readonly missingDependencies: readonly GeminiAppDependency[];
  readonly needsInstallConsent: boolean;
  readonly probeErrors?: readonly string[];
  readonly message?: string;
}

interface GeminiAppConsentResult {
  readonly machine: string;
  readonly consent: boolean;
  readonly installed: readonly GeminiAppDependency[];
  readonly failed: readonly InstallFailure[];
  readonly message: string;
  readonly retryHint?: string;
}

export interface GeminiAppPreflightChecker {
  check(input: { readonly machine: string }): Promise<GeminiAppPreflightResult>;
  answerInstallConsent(input: {
    readonly machine: string;
    readonly consent: boolean;
  }): Promise<GeminiAppConsentResult>;
}

interface ConsentTracker {
  hasAnswered(machine: string): boolean;
  hasAsked(machine: string): boolean;
  markAsked(machine: string): void;
  recordAnswer(machine: string, consent: boolean): void;
  getLastInstallError(machine: string): string | undefined;
  setLastInstallError(machine: string, reason: string | undefined): void;
}

function createInMemoryConsentStore(): GeminiAppConsentStore {
  const answered = new Map<string, boolean>();
  const asked = new Set<string>();
  return {
    hasAnswered: (machine) => answered.has(machine),
    recordAnswer: (machine, consent) => {
      asked.delete(machine);
      answered.set(machine, consent);
    },
    hasAsked: (machine) => asked.has(machine),
    markAsked: (machine) => {
      asked.add(machine);
    },
  };
}

function wrapConsentStore(store: GeminiAppConsentStore): ConsentTracker {
  const localAsked = new Set<string>();
  const lastInstallErrors = new Map<string, string>();
  return {
    hasAnswered: (machine) => store.hasAnswered(machine),
    hasAsked: (machine) => store.hasAsked?.(machine) ?? localAsked.has(machine),
    markAsked: (machine) => {
      if (store.markAsked !== undefined) {
        store.markAsked(machine);
        return;
      }
      localAsked.add(machine);
    },
    recordAnswer: (machine, consent) => {
      localAsked.delete(machine);
      store.recordAnswer(machine, consent);
    },
    getLastInstallError: (machine) => lastInstallErrors.get(machine),
    setLastInstallError: (machine, reason) => {
      if (reason === undefined) {
        lastInstallErrors.delete(machine);
        return;
      }
      lastInstallErrors.set(machine, reason);
    },
  };
}

function appendConsentNote(
  baseMessage: string,
  tracker: ConsentTracker,
  machine: string,
  needsInstallConsent: boolean,
  hasMissing: boolean,
): string {
  if (!hasMissing || needsInstallConsent) return baseMessage;
  if (!tracker.hasAnswered(machine) && tracker.hasAsked(machine)) {
    return `${baseMessage}; install consent is already pending reply on "${machine}".`;
  }
  const lastError = tracker.getLastInstallError(machine);
  if (lastError !== undefined) {
    return `${baseMessage}; prior consented install failed (${lastError}). Retry answerInstallConsent with consent: true after fixing the cause.`;
  }
  return baseMessage;
}

async function runPreflightCheck(
  deps: GeminiAppPreflightDeps,
  tracker: ConsentTracker,
  machine: string,
): Promise<GeminiAppPreflightResult> {
  const macOs = await checkMacOs(deps.client, machine);
  if (macOs.item.status !== "pass") {
    const checks: readonly GeminiAppCheckItem[] = [
      macOs.item,
      buildNotApplicable("gemini_app", macOs.osName),
      buildNotApplicable("accessibility", macOs.osName),
      buildNotApplicable("screen_unlocked", macOs.osName),
    ];
    return {
      ok: false,
      machine,
      checks,
      missingDependencies: [],
      needsInstallConsent: false,
      message: summarizePreflightFailure(machine, checks, [], []),
    };
  }
  const homeResult = await resolveHomeDir(deps.client, machine);
  const gemini = await checkGeminiApp(deps, machine, homeResult);
  const accessibility = await checkAccessibilityInFreshTerminal(deps, machine);
  const unlocked = await checkScreenUnlocked(deps.client, machine);
  const depProbe = await probeMissingDependencies(deps.client, machine, homeResult);
  const checks: readonly GeminiAppCheckItem[] = [macOs.item, gemini, accessibility, unlocked];
  const ok =
    checks.every((item) => item.status === "pass") &&
    depProbe.missing.length === 0 &&
    depProbe.probeErrors.length === 0;
  const shouldAsk =
    depProbe.missing.length > 0 &&
    depProbe.probeErrors.length === 0 &&
    !tracker.hasAnswered(machine) &&
    !tracker.hasAsked(machine);
  if (shouldAsk) tracker.markAsked(machine);
  const baseMessage = ok
    ? undefined
    : summarizePreflightFailure(machine, checks, depProbe.missing, depProbe.probeErrors);
  const message =
    baseMessage === undefined
      ? undefined
      : appendConsentNote(baseMessage, tracker, machine, shouldAsk, depProbe.missing.length > 0);
  return {
    ok,
    machine,
    checks,
    missingDependencies: depProbe.missing,
    needsInstallConsent: shouldAsk,
    ...(depProbe.probeErrors.length > 0 ? { probeErrors: depProbe.probeErrors } : {}),
    ...(message !== undefined ? { message } : {}),
  };
}

function buildInstallMessage(
  machine: string,
  installed: readonly GeminiAppDependency[],
  failed: readonly InstallFailure[],
): { readonly message: string; readonly retryHint?: string } {
  const parts: string[] = [];
  if (installed.length > 0) {
    parts.push(`Installed helper dependencies into home directory on "${machine}": ${installed.join(", ")}.`);
  }
  if (failed.length > 0) {
    const detail = failed.map((item) => `${item.dependency}: ${item.reason}`).join("; ");
    parts.push(`Failed to install helper dependencies on "${machine}": ${detail}`);
    return {
      message: parts.join(" "),
      retryHint: `Resolve the reported cause(s) above and re-run answerInstallConsent({ machine: "${machine}", consent: true }) or install manually under the target user's home directory.`,
    };
  }
  if (parts.length > 0) return { message: parts.join(" ") };
  return { message: `No missing helper dependencies required installation on "${machine}".` };
}

async function installMissingDependencies(
  deps: GeminiAppPreflightDeps,
  tracker: ConsentTracker,
  machine: string,
  home: string,
  missing: readonly GeminiAppDependency[],
): Promise<GeminiAppConsentResult> {
  const installed: GeminiAppDependency[] = [];
  const failed: InstallFailure[] = [];
  for (const dep of missing) {
    const outcome = await installDependencyToHome(deps, machine, home, dep);
    if (outcome.ok) installed.push(dep);
    else failed.push({ dependency: dep, reason: outcome.reason });
  }
  tracker.setLastInstallError(
    machine,
    failed.length > 0 ? failed.map((item) => `${item.dependency}: ${item.reason}`).join("; ") : undefined,
  );
  const summary = buildInstallMessage(machine, installed, failed);
  return {
    machine,
    consent: true,
    installed,
    failed,
    message: summary.message,
    ...(summary.retryHint !== undefined ? { retryHint: summary.retryHint } : {}),
  };
}

function refuseInstallForMacOs(
  tracker: ConsentTracker,
  machine: string,
  macOs: { readonly item: GeminiAppCheckItem; readonly isNonMacOs: boolean },
): GeminiAppConsentResult {
  if (macOs.isNonMacOs) {
    return {
      machine,
      consent: true,
      installed: [],
      failed: [],
      message: `Cannot install Gemini App dependencies on non-macOS device "${machine}".`,
    };
  }
  tracker.setLastInstallError(machine, macOs.item.message);
  return {
    machine,
    consent: true,
    installed: [],
    failed: [],
    message: macOs.item.message,
    retryHint: `Ensure "${machine}" is reachable and "uname -s" succeeds, then re-run answerInstallConsent({ machine: "${machine}", consent: true }).`,
  };
}

async function runAnswerInstallConsent(
  deps: GeminiAppPreflightDeps,
  tracker: ConsentTracker,
  machine: string,
  consent: boolean,
): Promise<GeminiAppConsentResult> {
  tracker.recordAnswer(machine, consent);
  if (!consent) {
    tracker.setLastInstallError(machine, undefined);
    return {
      machine,
      consent: false,
      installed: [],
      failed: [],
      message: `Skipped installing optional Gemini App helper dependencies on "${machine}".`,
    };
  }
  const macOs = await checkMacOs(deps.client, machine);
  if (macOs.item.status !== "pass") return refuseInstallForMacOs(tracker, machine, macOs);
  const homeResult = await resolveHomeDir(deps.client, machine);
  if (!homeResult.ok) {
    tracker.setLastInstallError(machine, homeResult.reason);
    return {
      machine,
      consent: true,
      installed: [],
      failed: [],
      message: `Refused to install helper dependencies on "${machine}" because an absolute HOME path could not be resolved: ${homeResult.reason}`,
      retryHint: `Ensure "printenv HOME" returns an absolute path starting with "/" on "${machine}", then re-run answerInstallConsent({ machine: "${machine}", consent: true }).`,
    };
  }
  const depProbe = await probeMissingDependencies(deps.client, machine, homeResult);
  if (depProbe.probeErrors.length > 0) {
    const reason = depProbe.probeErrors.join("; ");
    tracker.setLastInstallError(machine, reason);
    return {
      machine,
      consent: true,
      installed: [],
      failed: [],
      message: `Failed to probe helper dependencies on "${machine}" before installing: ${reason}`,
      retryHint: `Fix the probe error above and re-run answerInstallConsent({ machine: "${machine}", consent: true }).`,
    };
  }
  return installMissingDependencies(deps, tracker, machine, homeResult.path, depProbe.missing);
}

/**
 * Creates a read-only macOS Gemini App capability preflight checker with one-time
 * home-directory dependency install consent per device.
 */
export function createGeminiAppPreflightChecker(
  deps: GeminiAppPreflightDeps,
): GeminiAppPreflightChecker {
  const tracker = wrapConsentStore(deps.consentStore ?? createInMemoryConsentStore());
  return {
    check: (input) => runPreflightCheck(deps, tracker, input.machine),
    answerInstallConsent: (input) =>
      runAnswerInstallConsent(deps, tracker, input.machine, input.consent),
  };
}
