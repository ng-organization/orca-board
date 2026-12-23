import {
  LOCAL_MACHINE_CODE,
  type AiProgramEntry,
} from "@orca-board/contract";
import { exitDetail, failureCode } from "../adapters/failure-code.ts";
import type { HerdrClientPort, RemoteExecParams } from "../adapters/herdr-types.ts";
import {
  evaluateVendorDifference,
  type VendorCheckPeer,
} from "./work-group-vendor-check.ts";

export {
  evaluateVendorDifference,
  type VendorCheckPeer,
};

const DEFAULT_CACHE_TTL_MS = 60_000;
const MODEL_CHECK_TIMEOUT_SECONDS = 30;

export interface TargetModelCheckerDeps {
  readonly client: Pick<HerdrClientPort, "execOnMachine">;
  readonly now: () => number;
  readonly ttlMs?: number;
}

interface TargetModelCheckInput {
  readonly machine: string;
  readonly program: AiProgramEntry;
  readonly model: string;
  readonly requireVerified?: boolean;
  /** Per-account check: the account short name and the account-wrapped model-list command line. */
  readonly accountAlias?: string;
  readonly argv?: readonly string[];
}

interface ModelCheckFailure {
  readonly ok: false;
  readonly reason: string;
  /** Names the device, program and model; never what the command printed or what was thrown. */
  readonly message: string;
  /** Set when the command ran and ended with an error. */
  readonly exitCode?: number | null | undefined;
}

export type TargetModelCheckResult =
  | { readonly ok: true; readonly verified: true; readonly models?: ReadonlySet<string> }
  | {
      readonly ok: true;
      readonly verified: false;
      readonly reason: "no_model_check_command";
    }
  | ModelCheckFailure;

/**
 * Why the command of a role's own model check could not be run. Kept beside the result, whose shape callers compare;
 * the vendor count describes its failures by reason alone.
 */
const couldNotRunCodes = new WeakMap<ModelCheckFailure, string>();

/** Why a model check failed, without anything the command printed. */
export function describeModelCheckFailure(failure: ModelCheckFailure): string {
  const { reason, exitCode } = failure;
  if (exitCode !== undefined) return `${reason}, ${exitDetail({ code: exitCode })}`;
  const code = couldNotRunCodes.get(failure);
  return code === undefined ? reason : `${reason}, ${code}`;
}

export interface TargetModelChecker {
  check(input: TargetModelCheckInput): Promise<TargetModelCheckResult>;
}

interface CachedModelList {
  readonly models: ReadonlySet<string>;
  readonly expiresAt: number;
}

function buildExecParams(
  machine: string,
  argv: readonly string[],
): RemoteExecParams {
  const isLocal = machine === LOCAL_MACHINE_CODE;
  return {
    machineName: machine,
    ...(isLocal ? { onLocalCore: true } : {}),
    argv,
    timeoutSeconds: MODEL_CHECK_TIMEOUT_SECONDS,
  };
}

function parseModelList(stdout: Buffer): ReadonlySet<string> {
  const models = new Set<string>();
  const text = stdout.toString("utf8");
  for (const rawLine of text.split(/\r?\n/u)) {
    const line = rawLine.trim();
    if (line.length === 0) continue;
    const id = line.split(/\s+/u)[0];
    if (id !== undefined && id.length > 0) {
      models.add(id);
    }
  }
  return models;
}

function formatCheckFailure(
  machine: string,
  programId: string,
  model: string,
  detail: string,
): string {
  return `Model check failed on machine "${machine}" for AI program "${programId}" and model "${model}": ${detail}`;
}

function cacheKey(
  machine: string,
  programId: string,
  accountAlias: string | undefined,
  command: readonly string[],
): string {
  return JSON.stringify([machine, programId, accountAlias ?? null, command]);
}

const ISOLATION_UNAVAILABLE_PATTERN = /isolat/iu;
const ISOLATION_FAILURE_PATTERN = /unavailable|unsupported|not support|cannot|can't|unable/iu;

/**
 * Account-wrapped checks run through an account switcher that may print account e-mails or tokens on stderr.
 * Failures are classified from stderr here and then reduced to an exit-code-only message: raw stderr/stdout
 * never leaves this function.
 */
async function listWrappedAccountModels(
  client: Pick<HerdrClientPort, "execOnMachine">,
  machine: string,
  programId: string,
  model: string,
  argv: readonly string[],
): Promise<
  | { readonly ok: true; readonly models: ReadonlySet<string> }
  | ModelCheckFailure
> {
  const fail = (reason: string, detail: string) => ({
    ok: false as const, reason, message: formatCheckFailure(machine, programId, model, detail),
  });
  let res;
  try {
    res = await client.execOnMachine(buildExecParams(machine, argv));
  } catch (err: unknown) {
    return isErrorCommandNotInstalled(err, errorMessage(err))
      ? fail("command_not_installed", "account switcher is not installed")
      : fail("model_check_exec_failed", `command could not be started (${failureCode(err)})`);
  }
  if (res.timed_out) return fail("model_check_timeout", "command timed out");
  if (res.code !== 0) {
    const stderr = res.stderr.toString("utf8");
    if (ISOLATION_UNAVAILABLE_PATTERN.test(stderr) && ISOLATION_FAILURE_PATTERN.test(stderr)) {
      return fail("account_isolation_unavailable", "account isolation is unavailable on this device");
    }
    return fail(
      isResultCommandNotInstalled(res.code, stderr) ? "command_not_installed" : "model_check_failed",
      `command exited with code ${String(res.code ?? "null")}`,
    );
  }
  const models = parseModelList(res.stdout);
  return models.size === 0 ? fail("model_list_empty", "command returned an empty model list") : { ok: true, models };
}

const NOT_INSTALLED_PATTERN = /\b(?:command not found|ENOENT)\b/iu;

function errorMessage(err: unknown): string {
  return err instanceof Error ? err.message : String(err);
}

function isErrorCommandNotInstalled(err: unknown, message: string): boolean {
  if (typeof err === "object" && err !== null && "code" in err && err.code === "ENOENT") {
    return true;
  }
  return NOT_INSTALLED_PATTERN.test(message);
}

function isResultCommandNotInstalled(code: number | null | undefined, stderr: string): boolean {
  return code === 127 || NOT_INSTALLED_PATTERN.test(stderr);
}

export async function listTargetDeviceModels(
  client: Pick<HerdrClientPort, "execOnMachine">,
  machine: string,
  program: AiProgramEntry,
  modelForError = "*",
  nameThrownCode = false,
): Promise<
  | { readonly ok: true; readonly models: ReadonlySet<string> }
  | ModelCheckFailure
> {
  const command = program.modelCheckCommand;
  if (command === undefined || command.length === 0) {
    return {
      ok: false,
      reason: "no_model_check_command",
      message: formatCheckFailure(machine, program.id, modelForError, "no modelCheckCommand is configured"),
    };
  }
  let res;
  try {
    res = await client.execOnMachine(buildExecParams(machine, command));
  } catch (err: unknown) {
    const failure: ModelCheckFailure = {
      ok: false,
      reason: isErrorCommandNotInstalled(err, errorMessage(err))
        ? "command_not_installed"
        : "model_check_exec_failed",
      message: formatCheckFailure(machine, program.id, modelForError, `command could not be started (${failureCode(err)})`),
    };
    if (nameThrownCode) couldNotRunCodes.set(failure, failureCode(err));
    return failure;
  }
  if (res.timed_out) {
    return {
      ok: false,
      reason: "model_check_timeout",
      message: formatCheckFailure(machine, program.id, modelForError, "command timed out"),
    };
  }
  if (res.code !== 0) {
    const stderr = res.stderr.toString("utf8");
    return {
      ok: false,
      reason: isResultCommandNotInstalled(res.code, stderr)
        ? "command_not_installed"
        : "model_check_failed",
      message: formatCheckFailure(machine, program.id, modelForError, `command exited with code ${String(res.code ?? "null")}`),
      exitCode: res.code,
    };
  }
  const models = parseModelList(res.stdout);
  if (models.size === 0) {
    return {
      ok: false,
      reason: "model_list_empty",
      message: formatCheckFailure(machine, program.id, modelForError, "command returned an empty model list"),
    };
  }
  return { ok: true, models };
}

const BUILTIN_EXECUTABLES: Readonly<Partial<Record<AiProgramEntry["adapter"], string>>> = {
  "builtin:claude_code": "claude", "builtin:agy": "agy", "builtin:codex": "codex",
};

/** Answers whether a CLI program is certainly absent from a device. */
export type ProgramMissingProbe = (machine: string, program: AiProgramEntry) => Promise<boolean>;

async function probeProgramMissing(client: Pick<HerdrClientPort, "execOnMachine">, machine: string, program: AiProgramEntry): Promise<boolean> {
  const executable = program.adapter === "custom" ? program.command?.[0] : BUILTIN_EXECUTABLES[program.adapter];
  // A template or a path relative to the role's directory cannot be looked up from here.
  if (executable === undefined || /[{}]|^[^/].*\//u.test(executable)) return false;
  try {
    const res = await client.execOnMachine(buildExecParams(machine, ["sh", "-c", 'command -v "$1" >/dev/null 2>&1 || exit 127', "sh", executable]));
    return !res.timed_out && isResultCommandNotInstalled(res.code, res.stderr.toString("utf8"));
  } catch (err: unknown) {
    return isErrorCommandNotInstalled(err, errorMessage(err));
  }
}

/** Only looks the executable up, never runs it; any unclear answer counts as installed. Asks once per device and program. */
export function createProgramMissingProbe(client: Pick<HerdrClientPort, "execOnMachine">): ProgramMissingProbe {
  const answers = new Map<string, Promise<boolean>>();
  return (machine, program) => {
    const key = JSON.stringify([machine, program.id]);
    const answer = answers.get(key) ?? probeProgramMissing(client, machine, program);
    answers.set(key, answer);
    return answer;
  };
}

async function verifyWrappedAccountModel(
  client: Pick<HerdrClientPort, "execOnMachine">,
  input: TargetModelCheckInput,
  argv: readonly string[],
): Promise<TargetModelCheckResult> {
  const fetched = await listWrappedAccountModels(client, input.machine, input.program.id, input.model, argv);
  if (!fetched.ok) return fetched;
  if (!fetched.models.has(input.model)) {
    return {
      ok: false,
      reason: "model_not_available",
      message: formatCheckFailure(input.machine, input.program.id, input.model, "model is not in the account's available model list"),
    };
  }
  return { ok: true, verified: true, models: fetched.models };
}

export async function verifyTargetDeviceModelUncached(
  client: Pick<HerdrClientPort, "execOnMachine">,
  input: TargetModelCheckInput,
): Promise<TargetModelCheckResult> {
  if (input.argv !== undefined && input.argv.length > 0) return verifyWrappedAccountModel(client, input, input.argv);
  const command = input.program.modelCheckCommand;
  if (command === undefined || command.length === 0) {
    if (input.requireVerified === true) {
      return {
        ok: false,
        reason: "no_model_check_command",
        message: formatCheckFailure(input.machine, input.program.id, input.model, "no modelCheckCommand is configured"),
      };
    }
    return { ok: true, verified: false, reason: "no_model_check_command" };
  }
  const fetched = await listTargetDeviceModels(client, input.machine, input.program, input.model, true);
  if (!fetched.ok) return fetched;
  if (!fetched.models.has(input.model)) {
    return {
      ok: false,
      reason: "model_not_available",
      message: formatCheckFailure(input.machine, input.program.id, input.model, "model is not in the target device's available model list"),
    };
  }
  return { ok: true, verified: true, models: fetched.models };
}

export function createTargetModelChecker(
  deps: TargetModelCheckerDeps,
): TargetModelChecker {
  const ttlMs = deps.ttlMs ?? DEFAULT_CACHE_TTL_MS;
  const cache = new Map<string, CachedModelList>();

  return {
    async check(input: TargetModelCheckInput): Promise<TargetModelCheckResult> {
      const command = input.program.modelCheckCommand;
      if (command === undefined || command.length === 0) {
        return verifyTargetDeviceModelUncached(deps.client, input);
      }

      const key = cacheKey(input.machine, input.program.id, input.accountAlias, input.argv ?? command);
      const cached = cache.get(key);
      if (cached !== undefined && deps.now() < cached.expiresAt && cached.models.has(input.model)) {
        return { ok: true, verified: true };
      }

      const verified = await verifyTargetDeviceModelUncached(deps.client, input);
      if (!verified.ok) {
        cache.delete(key);
        return verified;
      }
      if (verified.verified && verified.models !== undefined) {
        cache.set(key, { models: verified.models, expiresAt: deps.now() + ttlMs });
        return { ok: true, verified: true };
      }
      return verified;
    },
  };
}
