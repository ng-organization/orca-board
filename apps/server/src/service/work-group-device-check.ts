import {
  execFailureDetail,
  failCheck,
  passCheck,
  runDeviceExec,
  runShimSecurityChecks,
  type DeviceCheckItem,
  type DevicePreflightDeps,
} from "./work-group-device-check-shims.ts";

export type { DeviceCheckItem, DevicePreflightDeps };

const MIN_HC_VERSION = [0, 1, 23] as const;
const DEFAULT_CACHE_TTL_MS = 60_000;
const RUNTIME_BINS: readonly string[] = ["node", "pnpm"];

interface DevicePreflightInput {
  readonly machine: string;
}

export interface DevicePreflightResult {
  readonly ok: boolean;
  readonly machine: string;
  readonly checks: readonly DeviceCheckItem[];
  readonly message?: string;
}

export interface WorkGroupDeviceCheckerDeps extends DevicePreflightDeps {
  readonly now: () => number;
  readonly ttlMs?: number;
}

export interface WorkGroupDeviceChecker {
  check(input: DevicePreflightInput): Promise<DevicePreflightResult>;
}

interface CachedPreflightResult {
  readonly result: DevicePreflightResult;
  readonly expiresAt: number;
}

function parseSemver(raw: string): readonly [number, number, number] | null {
  const match = /(\d+)\.(\d+)\.(\d+)/u.exec(raw);
  if (match?.[1] === undefined || match[2] === undefined || match[3] === undefined) {
    return null;
  }
  return [Number(match[1]), Number(match[2]), Number(match[3])];
}

function isAtLeastMinHcVersion(version: readonly [number, number, number]): boolean {
  if (version[0] !== MIN_HC_VERSION[0]) return version[0] > MIN_HC_VERSION[0];
  if (version[1] !== MIN_HC_VERSION[1]) return version[1] > MIN_HC_VERSION[1];
  return version[2] >= MIN_HC_VERSION[2];
}

async function checkHcVersion(
  deps: DevicePreflightDeps,
  machine: string,
  onLocalCore: boolean,
): Promise<DeviceCheckItem> {
  const roleLabel = onLocalCore ? "controller" : `target "${machine}"`;
  const minText = MIN_HC_VERSION.join(".");
  const fix = onLocalCore
    ? `Upgrade local herdr-core to >= ${minText} (or run \`hc machine update\`).`
    : `Run \`hc machine update ${machine}\` to upgrade herdr-core to >= ${minText}.`;
  const res = await runDeviceExec(deps.client, machine, ["hc", "--version"], onLocalCore);
  if (!res.ok) {
    return failCheck("hc_version", `${roleLabel} hc --version failed: ${res.reason}`, fix);
  }
  if (res.result.code !== 0) {
    return failCheck(
      "hc_version",
      `${roleLabel} hc --version failed: ${execFailureDetail(res.result)}`,
      fix,
    );
  }
  const stdout = res.result.stdout.toString("utf8").trim();
  const parsed = parseSemver(stdout);
  if (parsed === null) {
    return failCheck("hc_version", `${roleLabel} hc version could not be parsed from "${stdout}"`, fix);
  }
  if (!isAtLeastMinHcVersion(parsed)) {
    return failCheck(
      "hc_version",
      `${roleLabel} herdr-core ${parsed.join(".")} is older than required ${minText}`,
      fix,
    );
  }
  return passCheck("hc_version", `${roleLabel} herdr-core ${parsed.join(".")} >= ${minText}`);
}

async function checkGhAuth(deps: DevicePreflightDeps, machine: string): Promise<DeviceCheckItem> {
  const fix = `Run \`gh auth login\` on "${machine}" to authenticate GitHub CLI.`;
  const res = await runDeviceExec(deps.client, machine, ["gh", "auth", "status"]);
  if (!res.ok) return failCheck("gh_auth", `failed to run gh auth status: ${res.reason}`, fix);
  if (res.result.code !== 0) {
    return failCheck("gh_auth", `gh is not authenticated on "${machine}": ${execFailureDetail(res.result)}`, fix);
  }
  return passCheck("gh_auth", `gh is authenticated on "${machine}"`);
}

async function checkRuntime(deps: DevicePreflightDeps, machine: string): Promise<DeviceCheckItem> {
  const versions: string[] = [];
  const missing: string[] = [];
  for (const bin of RUNTIME_BINS) {
    const res = await runDeviceExec(deps.client, machine, [bin, "--version"]);
    if (!res.ok) {
      missing.push(`${bin} (${res.reason})`);
      continue;
    }
    if (res.result.code !== 0) {
      missing.push(`${bin} (${execFailureDetail(res.result)})`);
      continue;
    }
    const ver = res.result.stdout.toString("utf8").trim();
    versions.push(`${bin} ${ver}`);
  }
  if (missing.length > 0) {
    return failCheck(
      "runtime",
      `missing or unusable runtime(s) on "${machine}": ${missing.join(", ")}`,
      `Install the missing runtime(s) on "${machine}" and ensure they are on PATH.`,
    );
  }
  return passCheck("runtime", versions.join(", "));
}

async function checkLinuxLinger(deps: DevicePreflightDeps, machine: string): Promise<DeviceCheckItem> {
  const userRes = await runDeviceExec(deps.client, machine, ["id", "-un"]);
  const user = userRes.ok && userRes.result.code === 0 ? userRes.result.stdout.toString("utf8").trim() : "";
  if (user.length === 0) {
    return failCheck(
      "keeps_running_after_logout",
      `failed to resolve login user on "${machine}" for linger check`,
      `Ensure \`id -un\` works on "${machine}".`,
    );
  }
  const fix = `Run \`loginctl enable-linger ${user}\` on "${machine}".`;
  const lingerRes = await runDeviceExec(deps.client, machine, [
    "loginctl",
    "show-user",
    user,
    "-p",
    "Linger",
  ]);
  if (!lingerRes.ok) {
    return failCheck("keeps_running_after_logout", `failed to check linger on "${machine}": ${lingerRes.reason}`, fix);
  }
  const lingerLine = lingerRes.result.stdout.toString("utf8").trim();
  if (lingerRes.result.code !== 0 || lingerLine !== "Linger=yes") {
    const shown = lingerLine.length > 0 ? lingerLine : execFailureDetail(lingerRes.result);
    return failCheck(
      "keeps_running_after_logout",
      `systemd linger is not enabled for user "${user}" on "${machine}" (${shown})`,
      fix,
    );
  }
  return passCheck("keeps_running_after_logout", `systemd linger is enabled for "${user}"`);
}

async function checkKeepsRunningAfterLogout(
  deps: DevicePreflightDeps,
  machine: string,
): Promise<DeviceCheckItem> {
  const osRes = await runDeviceExec(deps.client, machine, ["uname", "-s"]);
  if (!osRes.ok) {
    return failCheck(
      "keeps_running_after_logout",
      `failed to detect OS on "${machine}": ${osRes.reason}`,
      `Ensure "${machine}" is reachable and supports \`uname -s\`.`,
    );
  }
  const osName = osRes.result.stdout.toString("utf8").trim();
  if (osRes.result.code !== 0 || osName.length === 0) {
    return failCheck(
      "keeps_running_after_logout",
      `uname -s failed on "${machine}": ${execFailureDetail(osRes.result)}`,
      `Verify OS tooling on "${machine}".`,
    );
  }
  if (osName === "Darwin") {
    return {
      id: "keeps_running_after_logout",
      status: "not_applicable",
      message: `macOS (${machine}) does not require systemd linger`,
    };
  }
  if (osName !== "Linux") {
    return failCheck(
      "keeps_running_after_logout",
      `unsupported OS "${osName}" on "${machine}" for linger check`,
      `Verify logout persistence manually on "${machine}".`,
    );
  }
  return checkLinuxLinger(deps, machine);
}

function buildSummaryMessage(machine: string, failed: readonly DeviceCheckItem[]): string {
  const details = failed.map((item) => `${item.id}: ${item.message}`).join("; ");
  return `Target device "${machine}" failed preflight checks: ${details}`;
}

/**
 * Runs all security and runtime preflight checks for a target device without caching.
 * Any failing check causes `ok: false` with no bypass mechanism.
 */
export async function checkTargetDevicePreflight(
  deps: DevicePreflightDeps,
  input: DevicePreflightInput,
): Promise<DevicePreflightResult> {
  const machine = input.machine;
  const localHc = await checkHcVersion(deps, machine, true);
  const targetHc = await checkHcVersion(deps, machine, false);
  const shimChecks = await runShimSecurityChecks(deps, machine);
  const ghAuth = await checkGhAuth(deps, machine);
  const runtime = await checkRuntime(deps, machine);
  const linger = await checkKeepsRunningAfterLogout(deps, machine);
  const checks: readonly DeviceCheckItem[] = [
    localHc,
    targetHc,
    ...shimChecks.checks,
    ghAuth,
    runtime,
    linger,
  ];
  const failed = checks.filter((item) => item.status === "fail");
  if (failed.length > 0) {
    return {
      ok: false,
      machine,
      checks,
      message: buildSummaryMessage(machine, failed),
    };
  }
  return { ok: true, machine, checks };
}

/**
 * Creates a device preflight checker that caches only fully passing (`ok: true`) results per machine.
 * Failing results are never cached so recovery takes effect on the next check.
 */
export function createWorkGroupDeviceChecker(
  deps: WorkGroupDeviceCheckerDeps,
): WorkGroupDeviceChecker {
  const ttlMs = deps.ttlMs ?? DEFAULT_CACHE_TTL_MS;
  const cache = new Map<string, CachedPreflightResult>();
  return {
    async check(input: DevicePreflightInput): Promise<DevicePreflightResult> {
      const cached = cache.get(input.machine);
      if (cached !== undefined && deps.now() < cached.expiresAt) {
        return cached.result;
      }
      const result = await checkTargetDevicePreflight(deps, { machine: input.machine });
      if (result.ok && ttlMs > 0) {
        cache.set(input.machine, { result, expiresAt: deps.now() + ttlMs });
      } else {
        cache.delete(input.machine);
      }
      return result;
    },
  };
}
