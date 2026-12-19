import {
  buildNotApplicable,
  checkAccessibilityInFreshTerminal,
  checkGeminiApp,
  checkMacOs,
  checkScreenUnlocked,
  installDependencyToHome,
  probeMissingDependencies,
  resolveHomeDir,
  summarizePreflightFailure,
  type GeminiAppCheckItem,
  type GeminiAppConsentStore,
  type GeminiAppDependency,
  type GeminiAppPreflightDeps,
} from "./work-group-gemini-preflight-checks.ts";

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
  readonly message?: string;
}

interface GeminiAppConsentResult {
  readonly machine: string;
  readonly consent: boolean;
  readonly installed: readonly GeminiAppDependency[];
  readonly message: string;
}

export interface GeminiAppPreflightChecker {
  check(input: { readonly machine: string }): Promise<GeminiAppPreflightResult>;
  answerInstallConsent(input: {
    readonly machine: string;
    readonly consent: boolean;
  }): Promise<GeminiAppConsentResult>;
}

function createInMemoryConsentStore(): GeminiAppConsentStore {
  const answered = new Map<string, boolean>();
  return {
    hasAnswered: (machine) => answered.has(machine),
    recordAnswer: (machine, consent) => {
      answered.set(machine, consent);
    },
  };
}

async function runPreflightCheck(
  deps: GeminiAppPreflightDeps,
  consentStore: GeminiAppConsentStore,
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
      message: summarizePreflightFailure(machine, checks, []),
    };
  }
  const home = await resolveHomeDir(deps.client, machine);
  const gemini = await checkGeminiApp(deps, machine, home);
  const accessibility = await checkAccessibilityInFreshTerminal(deps, machine);
  const unlocked = await checkScreenUnlocked(deps.client, machine);
  const missingDependencies = await probeMissingDependencies(deps.client, machine, home);
  const checks: readonly GeminiAppCheckItem[] = [macOs.item, gemini, accessibility, unlocked];
  const ok = checks.every((item) => item.status === "pass") && missingDependencies.length === 0;
  const needsInstallConsent = missingDependencies.length > 0 && !consentStore.hasAnswered(machine);
  return {
    ok,
    machine,
    checks,
    missingDependencies,
    needsInstallConsent,
    ...(ok ? {} : { message: summarizePreflightFailure(machine, checks, missingDependencies) }),
  };
}

async function runAnswerInstallConsent(
  deps: GeminiAppPreflightDeps,
  consentStore: GeminiAppConsentStore,
  machine: string,
  consent: boolean,
): Promise<GeminiAppConsentResult> {
  consentStore.recordAnswer(machine, consent);
  if (!consent) {
    return {
      machine,
      consent: false,
      installed: [],
      message: `Skipped installing optional Gemini App helper dependencies on "${machine}".`,
    };
  }
  const macOs = await checkMacOs(deps.client, machine);
  if (macOs.item.status !== "pass") {
    return {
      machine,
      consent: true,
      installed: [],
      message: `Cannot install Gemini App dependencies on non-macOS device "${machine}".`,
    };
  }
  const home = await resolveHomeDir(deps.client, machine);
  const missing = await probeMissingDependencies(deps.client, machine, home);
  const installed: GeminiAppDependency[] = [];
  for (const dep of missing) {
    if (await installDependencyToHome(deps.client, machine, home, dep)) {
      installed.push(dep);
    }
  }
  const message =
    installed.length > 0
      ? `Installed helper dependencies into home directory on "${machine}": ${installed.join(", ")}.`
      : `No missing helper dependencies were installed on "${machine}".`;
  return { machine, consent: true, installed, message };
}

/**
 * Creates a read-only macOS Gemini App capability preflight checker with one-time
 * home-directory dependency install consent per device.
 */
export function createGeminiAppPreflightChecker(
  deps: GeminiAppPreflightDeps,
): GeminiAppPreflightChecker {
  const consentStore = deps.consentStore ?? createInMemoryConsentStore();
  return {
    check: (input) => runPreflightCheck(deps, consentStore, input.machine),
    answerInstallConsent: (input) =>
      runAnswerInstallConsent(deps, consentStore, input.machine, input.consent),
  };
}
