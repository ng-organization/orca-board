import { dirname, join, resolve, sep } from "node:path";
import {
  HC_SESSION_ENV,
  ORCA_DATA_DIR_ENV,
  ORCA_HOME_ENV,
  ORCA_LOG_DIR_ENV,
  ORCA_PORT_ENV,
  ORCA_STATE_DIR_ENV,
  ORCA_URL_ENV,
  REAL_VERIFY_BOARD_DIST_SUBDIR,
  buildRealVerifyEnv,
  deriveIsolatedPort,
  deriveIsolatedServiceIdentity,
  deriveRealVerifyHcSession,
  extractPortFromUrl,
  findOwnerCopyCollisions,
  parsePortValue,
  readNonEmptyEnv,
  resolveRealVerifyRuntimeDir,
  resolveRuntimePort,
  resolveXdgCacheHome,
} from "@orca-board/host-runtime";

const DEFAULT_INSTANCE_NAME = "default";
export const VERIFY_CACHE_SUBDIR = "orca-board-verify";
const INSTANCE_NAME_RE = /^[a-z0-9][a-z0-9-]*$/u;
const USAGE = "Usage: pnpm run verify:real -- [--instance <name>] [--clean | --list] <orca args...>";
const DIR_ENV_KEYS: readonly string[] = [
  ORCA_HOME_ENV, ORCA_DATA_DIR_ENV, ORCA_STATE_DIR_ENV, ORCA_LOG_DIR_ENV,
];

export type ParsedVerifyArgv =
  | {
      readonly ok: true;
      readonly instanceName: string;
      readonly clean: boolean;
      readonly list: boolean;
      readonly orcaArgs: readonly string[];
    }
  | { readonly ok: false; readonly reason: string };

/** Environment variable that swaps in a stand-in server entry (tests); a stand-in serves no board, so none is built. */
const ORCA_SERVER_ENTRY_ENV = "ORCA_SERVER_ENTRY";

/** Commands that start the backend and therefore need the board front end built into the instance directory. */
function startsBackend(orcaArgs: readonly string[]): boolean {
  if (orcaArgs.some((arg) => arg === "-h" || arg === "--help")) return false;
  return orcaArgs[0] === "serve" || (orcaArgs[0] === "service" && orcaArgs[1] === "install");
}

export interface RealVerifyPlan {
  readonly instanceName: string;
  readonly verifyRoot: string;
  readonly instanceDir: string;
  readonly port: number;
  readonly serviceName: string;
  readonly hcSession: string;
  readonly ownedRuntimeDir: string | null;
  readonly ignoredOuterHcSession: string | null;
  readonly clean: boolean;
  readonly list: boolean;
  readonly orcaArgs: readonly string[];
  /** Where the board front end is built (inside `instanceDir`, so `--clean` removes it). */
  readonly boardDistDir: string;
  /** Whether this run must build the board front end into `boardDistDir` before starting the CLI. */
  readonly buildsBoard: boolean;
  readonly verifyEnv: Readonly<Record<string, string | undefined>>;
}

export type PlanRealVerifyResult =
  | { readonly ok: true; readonly plan: RealVerifyPlan }
  | { readonly ok: false; readonly reason: string };

interface ArgInspectionResult {
  readonly refusal: string | null;
  readonly cliPort: string | undefined;
}

type InstanceTokenResult =
  | { readonly matched: false }
  | { readonly matched: true; readonly ok: false; readonly reason: string }
  | { readonly matched: true; readonly ok: true; readonly value: string; readonly step: number };

function readInlineFlagValue(token: string, prefix: string): string | null {
  return token.startsWith(prefix) ? token.slice(prefix.length) : null;
}

function consumeInstanceToken(
  args: readonly string[],
  idx: number,
  alreadySet: boolean,
): InstanceTokenResult {
  const token = args[idx];
  if (token === undefined) return { matched: false };
  const inline = readInlineFlagValue(token, "--instance=");
  if (inline === null && token !== "--instance") return { matched: false };
  if (alreadySet) {
    return { matched: true, ok: false, reason: "Refused: --instance may only be specified once." };
  }
  const value = inline ?? args[idx + 1];
  if (value === undefined) {
    return { matched: true, ok: false, reason: "Refused: --instance requires a value." };
  }
  return { matched: true, ok: true, value, step: inline !== null ? 1 : 2 };
}

export function parseVerifyArgv(rawArgv: readonly string[]): ParsedVerifyArgv {
  const args = rawArgv[0] === "--" ? rawArgv.slice(1) : rawArgv;
  let instanceName: string | undefined;
  let clean = false;
  let list = false;
  let idx = 0;

  while (idx < args.length) {
    if (args[idx] === "--clean") {
      clean = true;
      idx += 1;
      continue;
    }
    if (args[idx] === "--list") {
      list = true;
      idx += 1;
      continue;
    }
    const inst = consumeInstanceToken(args, idx, instanceName !== undefined);
    if (!inst.matched) break;
    if (!inst.ok) return { ok: false, reason: inst.reason };
    instanceName = inst.value;
    idx += inst.step;
  }

  const finalName = instanceName ?? DEFAULT_INSTANCE_NAME;
  if (!INSTANCE_NAME_RE.test(finalName)) {
    return {
      ok: false,
      reason: `Refused: invalid --instance name "${finalName}". Only lowercase letters, digits, and hyphens are allowed.`,
    };
  }
  return { ok: true, instanceName: finalName, clean, list, orcaArgs: args.slice(idx) };
}

function firstCollisionRefusal(
  label: string,
  input: Parameters<typeof findOwnerCopyCollisions>[0],
): string | null {
  const first = findOwnerCopyCollisions(input)[0];
  return first !== undefined
    ? `Refused: ${label} collides with the owner's copy (${first.message}).`
    : null;
}

function checkPortRefusal(label: string, rawPort: string): string | null {
  const parsed = parsePortValue(rawPort, "listen");
  return parsed !== null ? firstCollisionRefusal(`${label}=${rawPort}`, { ports: [parsed] }) : null;
}

function checkUrlRefusal(label: string, rawUrl: string): string | null {
  const port = extractPortFromUrl(rawUrl);
  return port !== null ? firstCollisionRefusal(`${label} (${rawUrl})`, { ports: [port] }) : null;
}

function instanceOnlyRefusal(source: string, collision: string | null): string {
  return collision !== null
    ? `${collision} ${source} is not allowed in verify:real; use --instance <name> instead.`
    : `Refused: ${source} is not allowed in verify:real; use --instance <name> instead.`;
}

function checkExternalEnvRefusals(
  env: Readonly<Record<string, string | undefined>>,
): string | null {
  const rawOrcaHome = env[ORCA_HOME_ENV];
  if (rawOrcaHome !== undefined && rawOrcaHome.trim().length === 0) {
    return `Refused: ${ORCA_HOME_ENV} is set to an empty or whitespace-only value.`;
  }
  for (const key of DIR_ENV_KEYS) {
    const val = readNonEmptyEnv(env, key);
    const refusal = val !== undefined ? firstCollisionRefusal(key, { dirs: [val] }) : null;
    if (refusal !== null) return refusal;
  }
  const rawPort = readNonEmptyEnv(env, ORCA_PORT_ENV);
  const portRefusal = rawPort !== undefined ? checkPortRefusal(ORCA_PORT_ENV, rawPort) : null;
  if (portRefusal !== null) return portRefusal;
  const rawUrl = readNonEmptyEnv(env, ORCA_URL_ENV);
  return rawUrl !== undefined
    ? instanceOnlyRefusal(ORCA_URL_ENV, checkUrlRefusal(ORCA_URL_ENV, rawUrl))
    : null;
}

type InspectedFlag = "--orca-home" | "--port" | "--url" | "--name";
const INSPECTED_FLAGS: readonly InspectedFlag[] = ["--orca-home", "--port", "--url", "--name"];

interface MatchedFlag {
  readonly flag: InspectedFlag;
  readonly value: string | undefined;
  readonly step: number;
}

function matchInspectedFlag(args: readonly string[], idx: number): MatchedFlag | null {
  const token = args[idx];
  if (token === undefined) return null;
  for (const flag of INSPECTED_FLAGS) {
    if (token === flag) {
      const value = args[idx + 1];
      return { flag, value, step: value !== undefined ? 2 : 1 };
    }
    const inline = readInlineFlagValue(token, `${flag}=`);
    if (inline !== null) return { flag, value: inline, step: 1 };
  }
  return null;
}

function checkSingleFlagValue(flag: InspectedFlag, value: string | undefined): string | null {
  switch (flag) {
    case "--orca-home":
      return instanceOnlyRefusal(
        "--orca-home",
        value !== undefined && value.trim().length > 0
          ? firstCollisionRefusal("--orca-home", { dirs: [value] })
          : null,
      );
    case "--port":
      return value !== undefined ? checkPortRefusal("--port", value) : null;
    case "--url":
      return instanceOnlyRefusal("--url", value !== undefined ? checkUrlRefusal("--url", value) : null);
    case "--name":
      return instanceOnlyRefusal(
        "--name",
        value !== undefined
          ? firstCollisionRefusal(`--name "${value}"`, { serviceNames: [value] })
          : null,
      );
  }
}

function inspectOrcaArgs(orcaArgs: readonly string[]): ArgInspectionResult {
  let cliPort: string | undefined;
  let idx = 0;
  while (idx < orcaArgs.length) {
    const token = orcaArgs[idx];
    if (token === undefined || token === "--") break;
    const matched = matchInspectedFlag(orcaArgs, idx);
    if (matched === null) {
      idx += 1;
      continue;
    }
    if (matched.flag === "--port" && matched.value !== undefined) cliPort = matched.value;
    const refusal = checkSingleFlagValue(matched.flag, matched.value);
    if (refusal !== null) return { refusal, cliPort };
    idx += matched.step;
  }
  return { refusal: null, cliPort };
}

function resolveInstanceTarget(params: {
  readonly instanceName: string;
  readonly clean: boolean;
  readonly list: boolean;
  readonly orcaArgs: readonly string[];
  readonly cliPort: string | undefined;
  readonly env: Readonly<Record<string, string | undefined>>;
}): PlanRealVerifyResult {
  const verifyRoot = resolve(resolveXdgCacheHome({ env: params.env }), VERIFY_CACHE_SUBDIR);
  const instanceDir = resolve(verifyRoot, params.instanceName);
  if (dirname(instanceDir) !== verifyRoot || !instanceDir.startsWith(`${verifyRoot}${sep}`)) {
    return { ok: false, reason: `Refused: --instance "${params.instanceName}" resolves outside ${VERIFY_CACHE_SUBDIR}.` };
  }
  const verifyEnv = buildRealVerifyEnv(instanceDir, params.env);
  const ownedRuntimeDir = resolveRealVerifyRuntimeDir(instanceDir, params.env);
  const runtimeDirPath = ownedRuntimeDir.owned ? ownedRuntimeDir.dir : null;
  const isolatedPort = deriveIsolatedPort(instanceDir);
  const portRes = resolveRuntimePort({ purpose: "listen", env: verifyEnv, paths: { isolated: true, defaultPort: isolatedPort }, ...(params.cliPort !== undefined ? { portOverride: params.cliPort } : {}) });
  const port = portRes.ok ? portRes.port : isolatedPort;
  const serviceName = deriveIsolatedServiceIdentity(instanceDir).serviceName;
  const collision = firstCollisionRefusal("resolved target", { dirs: runtimeDirPath !== null ? [instanceDir, runtimeDirPath] : [instanceDir], ports: [port], serviceNames: [serviceName] });
  if (collision !== null) return { ok: false, reason: collision };
  return {
    ok: true,
    plan: {
      instanceName: params.instanceName, verifyRoot, instanceDir, port, serviceName,
      hcSession: deriveRealVerifyHcSession(instanceDir),
      ownedRuntimeDir: runtimeDirPath,
      ignoredOuterHcSession: readNonEmptyEnv(params.env, HC_SESSION_ENV) ?? null,
      clean: params.clean, list: params.list, orcaArgs: params.orcaArgs,
      boardDistDir: join(instanceDir, REAL_VERIFY_BOARD_DIST_SUBDIR),
      buildsBoard: !params.clean && !params.list && startsBackend(params.orcaArgs) && readNonEmptyEnv(verifyEnv, ORCA_SERVER_ENTRY_ENV) === undefined,
      verifyEnv,
    },
  };
}

export function planRealVerifyRun(rawArgv: readonly string[], env: Readonly<Record<string, string | undefined>>): PlanRealVerifyResult {
  const parsed = parseVerifyArgv(rawArgv);
  if (!parsed.ok) return parsed;
  const envRefusal = checkExternalEnvRefusals(env);
  if (envRefusal !== null) return { ok: false, reason: envRefusal };
  const inspected = inspectOrcaArgs(parsed.orcaArgs);
  if (inspected.refusal !== null) return { ok: false, reason: inspected.refusal };
  if (parsed.list && parsed.clean) return { ok: false, reason: `Refused: --list cannot be combined with --clean. ${USAGE}` };
  if (parsed.list && parsed.orcaArgs.length > 0) return { ok: false, reason: `Refused: --list cannot be combined with orca arguments (${parsed.orcaArgs.join(" ")}). ${USAGE}` };
  if (parsed.clean && parsed.orcaArgs.length > 0) return { ok: false, reason: `Refused: --clean cannot be combined with orca arguments (${parsed.orcaArgs.join(" ")}). ${USAGE}` };
  if (!parsed.clean && !parsed.list && parsed.orcaArgs.length === 0) return { ok: false, reason: `Missing orca command arguments. ${USAGE}` };
  return resolveInstanceTarget({ instanceName: parsed.instanceName, clean: parsed.clean, list: parsed.list, orcaArgs: parsed.orcaArgs, cliPort: inspected.cliPort, env });
}
