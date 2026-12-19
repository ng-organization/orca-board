import { posix } from "node:path";
import { LOCAL_MACHINE_CODE, parseJson } from "@orca-board/contract";
import { z } from "zod";
import type {
  HerdrClientPort,
  HerdrExecResult,
  RemoteExecParams,
} from "../adapters/herdr-types.ts";

const PREFLIGHT_EXEC_TIMEOUT_SECONDS = 15;
const SHIM_BINS: readonly string[] = ["git", "gh"];
const DIGEST_PATTERN = /^[0-9a-f]{64}$/iu;
const REINSTALL_SHIMS_FIX = "Run `node tools/install-shims.ts` on the target device to reinstall the leak-guard shims.";

const ShimManifestSchema = z.object({
  version: z.string().min(1),
});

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

interface ParsedShimInfo {
  readonly bin: string;
  readonly digest: string;
  readonly snapshotDir: string;
  readonly gitleaksBin: string | null;
  readonly privateConfigPath: string | null;
}

export interface ShimSecurityChecksResult {
  readonly checks: readonly DeviceCheckItem[];
}

export function passCheck(id: DeviceCheckId, message: string): DeviceCheckItem {
  return { id, status: "pass", message };
}

export function failCheck(id: DeviceCheckId, message: string, fix: string): DeviceCheckItem {
  return { id, status: "fail", message, fix };
}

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
      return { ok: false, reason: `command timed out: ${argv[0] ?? ""}` };
    }
    return { ok: true, result };
  } catch (err: unknown) {
    return { ok: false, reason: err instanceof Error ? err.message : String(err) };
  }
}

export function execFailureDetail(result: HerdrExecResult): string {
  const stderr = result.stderr.toString("utf8").trim();
  if (stderr.length > 0) return stderr;
  return `exit code ${String(result.code ?? "null")}`;
}

function matchSingleQuotedVar(content: string, name: string): string | null {
  const pattern = new RegExp(`^${name}='([^'\\r\\n]*)'(?:\\s*\\\\)?\\s*$`, "mu");
  const match = pattern.exec(content);
  return match?.[1] ?? null;
}

function extractSnapshotDir(content: string): string | null {
  const match = /^exec\s+'[^'\r\n]+'\s+'([^'\r\n]+\.mjs)'/mu.exec(content);
  const entry = match?.[1];
  if (entry === undefined) return null;
  const dir = posix.dirname(entry);
  return dir.length > 0 && dir !== "." ? dir : null;
}

function normalizeVersion(raw: string): string {
  return raw.trim().replace(/^v/u, "");
}

function validateShimContent(
  bin: string,
  shimPath: string,
  raw: Buffer,
  expectedDigest: string,
): { readonly ok: true; readonly info: ParsedShimInfo } | { readonly ok: false; readonly reason: string } {
  if (raw.includes(0)) {
    return { ok: false, reason: `${bin} at "${shimPath}" is a native binary, not a leak-guard shim` };
  }
  const content = raw.toString("utf8");
  const digest = matchSingleQuotedVar(content, "ORCA_BOARD_SHIM_DIGEST");
  if (digest === null || !DIGEST_PATTERN.test(digest)) {
    return { ok: false, reason: `${bin} shim at "${shimPath}" is missing a valid 64-hex ORCA_BOARD_SHIM_DIGEST` };
  }
  if (digest.toLowerCase() !== expectedDigest.toLowerCase()) {
    return { ok: false, reason: `${bin} shim digest mismatch (expected ${expectedDigest}, got ${digest})` };
  }
  const snapshotDir = extractSnapshotDir(content);
  if (snapshotDir === null) {
    return { ok: false, reason: `${bin} shim at "${shimPath}" does not declare a .mjs snapshot entry` };
  }
  return {
    ok: true,
    info: {
      bin,
      digest,
      snapshotDir,
      gitleaksBin: matchSingleQuotedVar(content, "ORCA_BOARD_GITLEAKS_BIN"),
      privateConfigPath: matchSingleQuotedVar(content, "ORCA_BOARD_PRIVATE_GITLEAKS"),
    },
  };
}

async function inspectOneShim(
  client: Pick<HerdrClientPort, "execOnMachine">,
  machine: string,
  bin: string,
  expectedDigest: string,
): Promise<{ readonly ok: true; readonly info: ParsedShimInfo } | { readonly ok: false; readonly reason: string }> {
  const located = await runDeviceExec(client, machine, ["which", bin]);
  if (!located.ok) return { ok: false, reason: `failed to locate ${bin}: ${located.reason}` };
  if (located.result.code !== 0) {
    return { ok: false, reason: `${bin} was not found on PATH` };
  }
  const shimPath = located.result.stdout.toString("utf8").trim();
  if (shimPath.length === 0) return { ok: false, reason: `${bin} resolved to an empty path` };
  const read = await runDeviceExec(client, machine, ["cat", shimPath]);
  if (!read.ok) return { ok: false, reason: `failed to read ${bin} shim at "${shimPath}": ${read.reason}` };
  if (read.result.code !== 0) {
    return { ok: false, reason: `cannot read ${bin} shim at "${shimPath}": ${execFailureDetail(read.result)}` };
  }
  return validateShimContent(bin, shimPath, read.result.stdout, expectedDigest);
}

async function verifyShimManifest(
  client: Pick<HerdrClientPort, "execOnMachine">,
  machine: string,
  snapshotDir: string,
  expectedVersion: string,
): Promise<string | null> {
  const manifestPath = posix.join(snapshotDir, "manifest.json");
  const read = await runDeviceExec(client, machine, ["cat", manifestPath]);
  if (!read.ok) return `failed to read shim manifest "${manifestPath}": ${read.reason}`;
  if (read.result.code !== 0) {
    return `shim manifest "${manifestPath}" is missing or unreadable: ${execFailureDetail(read.result)}`;
  }
  let version: string;
  try {
    version = parseJson(read.result.stdout.toString("utf8"), ShimManifestSchema).version;
  } catch (err: unknown) {
    const detail = err instanceof Error ? err.message : String(err);
    return `shim manifest "${manifestPath}" is invalid JSON or missing version: ${detail}`;
  }
  if (version !== expectedVersion) {
    return `shim manifest version mismatch (expected ${expectedVersion}, got ${version})`;
  }
  return null;
}

async function checkLeakGuardShims(
  deps: DevicePreflightDeps,
  machine: string,
): Promise<{ readonly item: DeviceCheckItem; readonly infos: readonly ParsedShimInfo[] }> {
  if (!DIGEST_PATTERN.test(deps.expected.shimDigest)) {
    return {
      item: failCheck("leak_guard_shims", "expected shimDigest is not a valid 64-hex string", REINSTALL_SHIMS_FIX),
      infos: [],
    };
  }
  const infos: ParsedShimInfo[] = [];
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
    const manifestProblem = await verifyShimManifest(
      deps.client,
      machine,
      res.info.snapshotDir,
      deps.expected.shimVersion,
    );
    if (manifestProblem !== null) problems.push(manifestProblem);
  }
  if (problems.length > 0) {
    return { item: failCheck("leak_guard_shims", problems.join("; "), REINSTALL_SHIMS_FIX), infos };
  }
  return {
    item: passCheck("leak_guard_shims", `git and gh shims match version ${deps.expected.shimVersion}`),
    infos,
  };
}

async function checkGitleaks(
  deps: DevicePreflightDeps,
  machine: string,
  infos: readonly ParsedShimInfo[],
): Promise<DeviceCheckItem> {
  const expectedVer = normalizeVersion(deps.expected.gitleaksVersion);
  const gitleaksBin = infos.find((info) => info.gitleaksBin !== null && info.gitleaksBin.length > 0)?.gitleaksBin ?? "gitleaks";
  const fix = `Install gitleaks ${expectedVer} on "${machine}" and reinstall the leak-guard shims.`;
  const res = await runDeviceExec(deps.client, machine, [gitleaksBin, "version"]);
  if (!res.ok) return failCheck("gitleaks", `failed to run gitleaks version: ${res.reason}`, fix);
  if (res.result.code !== 0) {
    return failCheck("gitleaks", `gitleaks version failed: ${execFailureDetail(res.result)}`, fix);
  }
  const actualVer = normalizeVersion(res.result.stdout.toString("utf8"));
  if (actualVer.length === 0 || actualVer !== expectedVer) {
    const shown = actualVer.length > 0 ? actualVer : "empty";
    return failCheck("gitleaks", `gitleaks version mismatch (expected ${expectedVer}, got ${shown})`, fix);
  }
  return passCheck("gitleaks", `gitleaks ${actualVer} matches pinned version ${expectedVer}`);
}

async function checkPrivateWords(
  deps: DevicePreflightDeps,
  machine: string,
  infos: readonly ParsedShimInfo[],
): Promise<DeviceCheckItem> {
  const paths = [...new Set(infos.map((info) => info.privateConfigPath).filter((p): p is string => p !== null && p.length > 0))];
  if (paths.length === 0) {
    return failCheck(
      "private_words",
      "could not determine ORCA_BOARD_PRIVATE_GITLEAKS from the leak-guard shims",
      REINSTALL_SHIMS_FIX,
    );
  }
  const problems: string[] = [];
  for (const configPath of paths) {
    const res = await runDeviceExec(deps.client, machine, ["test", "-r", configPath]);
    if (!res.ok) {
      problems.push(`failed to check private words config "${configPath}": ${res.reason}`);
    } else if (res.result.code !== 0) {
      problems.push(`private words config "${configPath}" is missing or unreadable`);
    }
  }
  if (problems.length > 0) {
    return failCheck(
      "private_words",
      problems.join("; "),
      `Create the private words config on "${machine}" with readable permissions (chmod 0600).`,
    );
  }
  return passCheck("private_words", `private words config is readable (${paths.join(", ")})`);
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
