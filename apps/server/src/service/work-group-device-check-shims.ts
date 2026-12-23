import { posix } from "node:path";
import { LOCAL_MACHINE_CODE } from "@orca-board/contract";
import {
  SHIM_BINS,
  SHIM_DIGEST_PATTERN,
  checkGitleaksVersionOutput,
  matchSingleQuotedVar,
  normalizeToolVersion,
  validateShimLauncherContent,
  verifyShimManifestJson,
  type ParsedShimLauncherInfo,
} from "@orca-board/host-runtime";
import { extractHerdrRpcErrorKind } from "../adapters/herdr-actions.ts";
import type {
  HerdrClientPort,
  HerdrExecResult,
  RemoteExecParams,
} from "../adapters/herdr-types.ts";

const PREFLIGHT_EXEC_TIMEOUT_SECONDS = 15;
const REINSTALL_SHIMS_FIX = "Run `node tools/install-shims.ts` on the target device to reinstall the leak-guard shims.";

/** Every code a failed call may be reported as: the error kinds of herdr-core, then those of Node. */
const KNOWN_FAILURE_CODES: ReadonlySet<string> = new Set([
  "blocked", "conflict", "finished", "holder_lost", "internal", "invalid_params", "invalid_request",
  "machine_offline", "machine_timeout", "machine_unknown", "needs_login", "needs_target", "needs_update",
  "not_found", "not_started", "not_text", "refused", "spawn_failed", "status_mismatch", "timeout",
  "unavailable", "unknown_method",
  "EACCES", "ECONNREFUSED", "ECONNRESET", "EEXIST", "EHOSTUNREACH", "EIO", "EMFILE", "ENETUNREACH", "ENOENT",
  "ENOSPC", "ENOTDIR", "EPERM", "EPIPE", "EROFS", "ERR_SQLITE_ERROR", "ETIMEDOUT",
]);
const KNOWN_OS_NAMES: ReadonlySet<string> = new Set([
  "AIX", "Darwin", "DragonFly", "FreeBSD", "Linux", "NetBSD", "OpenBSD", "SunOS",
]);
/** `1.2.3`, `v1.2.3-rc.1`, or a shim snapshot's `<commit>-<digest>`; a tool may put its own name first. */
const VERSION_PATTERN =
  /^(?:(?:hc|herdr-core) )?(v?\d{1,4}\.\d{1,4}\.\d{1,6}(?:-(?:alpha|beta|canary|dev|nightly|rc)(?:\.?\d{1,8})?)?|[0-9a-f]{7,40}-[0-9a-f]{8,64})$/u;

export type DeviceCheckId =
  | "hc_version"
  | "leak_guard_shims"
  | "gitleaks"
  | "private_words"
  | "gh_auth"
  | "runtime"
  | "keeps_running_after_logout";

export interface DeviceCheckItem {
  readonly id: DeviceCheckId;
  readonly status: "pass" | "fail" | "not_applicable";
  readonly message: string;
  readonly fix?: string;
}

interface DevicePreflightExpected {
  readonly shimVersion: string;
  readonly shimDigest: string;
  readonly gitleaksVersion: string;
}

export interface DevicePreflightDeps {
  readonly client: Pick<HerdrClientPort, "execOnMachine" | "readFile">;
  readonly expected: DevicePreflightExpected;
}

type ExecOutcome =
  | { readonly ok: true; readonly result: HerdrExecResult }
  | { readonly ok: false; readonly reason: string };

export interface ShimSecurityChecksResult {
  readonly checks: readonly DeviceCheckItem[];
}

export function passCheck(id: DeviceCheckId, message: string): DeviceCheckItem {
  return { id, status: "pass", message };
}

export function failCheck(id: DeviceCheckId, message: string, fix: string): DeviceCheckItem {
  return { id, status: "fail", message, fix };
}

/** Why a call failed, as a known code: the error's own text may carry accounts, e-mails and paths. */
export function failureCode(err: unknown): string {
  const systemCode = typeof err === "object" && err !== null && "code" in err ? err.code : undefined;
  const code = [extractHerdrRpcErrorKind(err), systemCode].find(
    (candidate) => typeof candidate === "string" && KNOWN_FAILURE_CODES.has(candidate),
  );
  return typeof code === "string" ? code : "call_failed";
}

/** How a command ended, without anything it printed. */
export function exitDetail(result: Pick<HerdrExecResult, "code">): string {
  return `exit code ${String(result.code ?? "null")}`;
}

/** What `uname -s` answered, or null unless it is a system name we know. */
export function knownOsName(result: Pick<HerdrExecResult, "stdout">): string | null {
  const name = result.stdout.toString("utf8").trim();
  return KNOWN_OS_NAMES.has(name) ? name : null;
}

/** The version a device answered, or a fixed phrase when the answer does not look like one. */
export function shownVersion(raw: string): string {
  return VERSION_PATTERN.exec(raw.trim())?.[1] ?? "unreadable version";
}

/** Runs a command on the device; a call that failed is reported only as a code. */
export async function runDeviceExec(
  client: Pick<HerdrClientPort, "execOnMachine">,
  machine: string,
  argv: readonly string[],
  onLocalCore = false,
): Promise<ExecOutcome> {
  const useLocalCore = onLocalCore || machine === LOCAL_MACHINE_CODE;
  const params: RemoteExecParams = {
    machineName: machine,
    ...(useLocalCore ? { onLocalCore: true } : {}),
    argv,
    timeoutSeconds: PREFLIGHT_EXEC_TIMEOUT_SECONDS,
  };
  try {
    const result = await client.execOnMachine(params);
    if (result.timed_out) {
      return { ok: false, reason: "command timed out (timed_out)" };
    }
    return { ok: true, result };
  } catch (err: unknown) {
    return { ok: false, reason: failureCode(err) };
  }
}

/** Names what is wrong with a shim launcher ourselves: the validator's own reason quotes the path. */
function shimProblem(bin: string, raw: Buffer, expectedDigest: string): string {
  if (raw.includes(0)) return `${bin} on PATH is a native binary, not a leak-guard shim (native_binary)`;
  const digest = matchSingleQuotedVar(raw.toString("utf8"), "ORCA_BOARD_SHIM_DIGEST");
  if (digest === null || !SHIM_DIGEST_PATTERN.test(digest)) {
    return `${bin} on PATH is missing a valid 64-hex ORCA_BOARD_SHIM_DIGEST (shim_digest_missing)`;
  }
  if (digest.toLowerCase() !== expectedDigest.toLowerCase()) {
    return `${bin} shim digest mismatch, expected ${expectedDigest}, got ${digest} (shim_digest_mismatch)`;
  }
  return `${bin} shim does not declare a .mjs snapshot entry (shim_entry_missing)`;
}

async function inspectOneShim(
  client: Pick<HerdrClientPort, "execOnMachine">,
  machine: string,
  bin: string,
  expectedDigest: string,
): Promise<{ readonly ok: true; readonly info: ParsedShimLauncherInfo } | { readonly ok: false; readonly reason: string }> {
  const located = await runDeviceExec(client, machine, ["which", bin]);
  if (!located.ok) return { ok: false, reason: `failed to locate ${bin}: ${located.reason}` };
  if (located.result.code !== 0) {
    return { ok: false, reason: `${bin} was not found on PATH (${exitDetail(located.result)})` };
  }
  const shimPath = located.result.stdout.toString("utf8").trim();
  if (shimPath.length === 0) return { ok: false, reason: `${bin} resolved to an empty path (path_empty)` };
  const read = await runDeviceExec(client, machine, ["cat", shimPath]);
  if (!read.ok) return { ok: false, reason: `failed to read the ${bin} shim: ${read.reason}` };
  if (read.result.code !== 0) {
    return { ok: false, reason: `cannot read the ${bin} shim: ${exitDetail(read.result)}` };
  }
  const raw = read.result.stdout;
  const checked = validateShimLauncherContent({ bin, shimPath, raw, expectedDigest });
  return checked.ok ? checked : { ok: false, reason: shimProblem(bin, raw, expectedDigest) };
}

async function verifyShimManifest(
  client: Pick<HerdrClientPort, "execOnMachine">,
  machine: string,
  info: ParsedShimLauncherInfo,
  expectedVersion: string,
): Promise<string | null> {
  const label = `the ${info.bin} shim's manifest.json`;
  const read = await runDeviceExec(client, machine, ["cat", posix.join(info.snapshotDir, "manifest.json")]);
  if (!read.ok) return `failed to read ${label}: ${read.reason}`;
  if (read.result.code !== 0) return `${label} is missing or unreadable: ${exitDetail(read.result)}`;
  const parsed = await verifyShimManifestJson(read.result.stdout.toString("utf8"));
  if (!parsed.ok) return `${label} is not valid JSON or has no version (manifest_invalid)`;
  if (parsed.version === expectedVersion) return null;
  return `${label} version mismatch, expected ${shownVersion(expectedVersion)}, got ${shownVersion(parsed.version)} (version_mismatch)`;
}

async function checkLeakGuardShims(
  deps: DevicePreflightDeps,
  machine: string,
): Promise<{ readonly item: DeviceCheckItem; readonly infos: readonly ParsedShimLauncherInfo[] }> {
  if (!SHIM_DIGEST_PATTERN.test(deps.expected.shimDigest)) {
    return {
      item: failCheck("leak_guard_shims", "the controller has no valid 64-hex shimDigest to compare with (shim_digest_missing)", REINSTALL_SHIMS_FIX),
      infos: [],
    };
  }
  const infos: ParsedShimLauncherInfo[] = [];
  const problems: string[] = [];
  const verifiedDirs = new Set<string>();
  for (const bin of SHIM_BINS) {
    const res = await inspectOneShim(deps.client, machine, bin, deps.expected.shimDigest);
    if (!res.ok) {
      problems.push(res.reason);
      continue;
    }
    infos.push(res.info);
    if (verifiedDirs.has(res.info.snapshotDir)) continue;
    verifiedDirs.add(res.info.snapshotDir);
    const manifestProblem = await verifyShimManifest(deps.client, machine, res.info, deps.expected.shimVersion);
    if (manifestProblem !== null) problems.push(manifestProblem);
  }
  if (problems.length > 0) {
    return { item: failCheck("leak_guard_shims", problems.join("; "), REINSTALL_SHIMS_FIX), infos };
  }
  return {
    item: passCheck("leak_guard_shims", `git and gh shims match version ${shownVersion(deps.expected.shimVersion)}`),
    infos,
  };
}

async function checkGitleaks(
  deps: DevicePreflightDeps,
  machine: string,
  infos: readonly ParsedShimLauncherInfo[],
): Promise<DeviceCheckItem> {
  const expectedVer = normalizeToolVersion(deps.expected.gitleaksVersion);
  const gitleaksBin = infos.find((info) => info.gitleaksBin !== null && info.gitleaksBin.length > 0)?.gitleaksBin ?? "gitleaks";
  const fix = `Install gitleaks ${expectedVer} on "${machine}" and reinstall the leak-guard shims.`;
  const res = await runDeviceExec(deps.client, machine, [gitleaksBin, "version"]);
  if (!res.ok) return failCheck("gitleaks", `failed to run gitleaks version: ${res.reason}`, fix);
  if (res.result.code !== 0) {
    return failCheck("gitleaks", `gitleaks version failed: ${exitDetail(res.result)}`, fix);
  }
  const checked = checkGitleaksVersionOutput(res.result.stdout.toString("utf8"), expectedVer);
  if (!checked.ok) {
    return failCheck("gitleaks", `gitleaks version mismatch (version_mismatch): expected ${expectedVer}, got ${shownVersion(checked.actual)}`, fix);
  }
  return passCheck("gitleaks", `gitleaks ${expectedVer} matches the pinned version`);
}

async function checkPrivateWords(
  deps: DevicePreflightDeps,
  machine: string,
  infos: readonly ParsedShimLauncherInfo[],
): Promise<DeviceCheckItem> {
  const binsByPath = new Map<string, string[]>();
  for (const { bin, privateConfigPath } of infos) {
    if (privateConfigPath === null || privateConfigPath.length === 0) continue;
    binsByPath.set(privateConfigPath, [...(binsByPath.get(privateConfigPath) ?? []), bin]);
  }
  if (binsByPath.size === 0) {
    return failCheck(
      "private_words",
      "could not determine ORCA_BOARD_PRIVATE_GITLEAKS from the leak-guard shims (private_config_undeclared)",
      REINSTALL_SHIMS_FIX,
    );
  }
  const problems: string[] = [];
  for (const [configPath, bins] of binsByPath) {
    const label = `private words config named by the ${bins.join(" and ")} shim`;
    const res = await runDeviceExec(deps.client, machine, ["test", "-r", configPath]);
    if (!res.ok) problems.push(`failed to check the ${label}: ${res.reason}`);
    else if (res.result.code !== 0) problems.push(`the ${label} is missing or unreadable: ${exitDetail(res.result)}`);
  }
  if (problems.length > 0) {
    return failCheck(
      "private_words",
      problems.join("; "),
      `Create the private words config that ORCA_BOARD_PRIVATE_GITLEAKS names on "${machine}" with readable permissions (chmod 0600).`,
    );
  }
  return passCheck("private_words", "private words config is readable");
}

export async function runShimSecurityChecks(
  deps: DevicePreflightDeps,
  machine: string,
): Promise<ShimSecurityChecksResult> {
  const shimCheck = await checkLeakGuardShims(deps, machine);
  const gitleaksCheck = await checkGitleaks(deps, machine, shimCheck.infos);
  const privateWordsCheck = await checkPrivateWords(deps, machine, shimCheck.infos);
  return { checks: [shimCheck.item, gitleaksCheck, privateWordsCheck] };
}
