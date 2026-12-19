import {
  LOCAL_MACHINE_CODE,
  resolveModelVendor,
  type AiProgramEntry,
  type RoleEntry,
} from "@orca-board/contract";
import type { HerdrClientPort, RemoteExecParams } from "../adapters/herdr-types.ts";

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
}

type TargetModelCheckResult =
  | { readonly ok: true; readonly verified: true }
  | {
      readonly ok: true;
      readonly verified: false;
      readonly reason: "no_model_check_command";
    }
  | { readonly ok: false; readonly reason: string; readonly message: string };

export interface TargetModelChecker {
  check(input: TargetModelCheckInput): Promise<TargetModelCheckResult>;
}

interface VendorCheckPeer {
  readonly roleId: string;
  readonly aiProgram: string;
  readonly model: string;
}

export interface EvaluateVendorDifferenceInput {
  readonly role: Pick<
    RoleEntry,
    "id" | "aiProgram" | "model" | "mustDifferVendorFrom"
  >;
  readonly peers: readonly VendorCheckPeer[];
  readonly programs: readonly AiProgramEntry[];
  readonly availableVendors: readonly string[];
}

export type EvaluateVendorDifferenceResult =
  | {
      readonly ok: true;
      readonly degradedToSameVendor: boolean;
      readonly warning?: string;
    }
  | { readonly ok: false; readonly reason: string; readonly message: string };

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
    if (line.length > 0) {
      models.add(line);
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
  command: readonly string[],
): string {
  return JSON.stringify([machine, programId, command]);
}

function errorMessage(err: unknown): string {
  return err instanceof Error ? err.message : String(err);
}

async function fetchModelsFromTarget(
  deps: TargetModelCheckerDeps,
  machine: string,
  programId: string,
  model: string,
  command: readonly string[],
): Promise<
  | { readonly ok: true; readonly models: ReadonlySet<string> }
  | { readonly ok: false; readonly reason: string; readonly message: string }
> {
  let res;
  try {
    res = await deps.client.execOnMachine(buildExecParams(machine, command));
  } catch (err: unknown) {
    return {
      ok: false,
      reason: "model_check_exec_failed",
      message: formatCheckFailure(machine, programId, model, errorMessage(err)),
    };
  }
  if (res.timed_out) {
    return {
      ok: false,
      reason: "model_check_timeout",
      message: formatCheckFailure(machine, programId, model, "command timed out"),
    };
  }
  if (res.code !== 0) {
    const stderr = res.stderr.toString("utf8").trim();
    const detail =
      stderr.length > 0 ? stderr : `command exited with code ${String(res.code ?? "null")}`;
    return {
      ok: false,
      reason: "model_check_failed",
      message: formatCheckFailure(machine, programId, model, detail),
    };
  }
  const models = parseModelList(res.stdout);
  if (models.size === 0) {
    return {
      ok: false,
      reason: "model_list_empty",
      message: formatCheckFailure(machine, programId, model, "command returned an empty model list"),
    };
  }
  return { ok: true, models };
}

function missingCommandResult(input: TargetModelCheckInput): TargetModelCheckResult {
  if (input.requireVerified === true) {
    return {
      ok: false,
      reason: "no_model_check_command",
      message: formatCheckFailure(
        input.machine,
        input.program.id,
        input.model,
        "no modelCheckCommand is configured",
      ),
    };
  }
  return { ok: true, verified: false, reason: "no_model_check_command" };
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
        return missingCommandResult(input);
      }

      const key = cacheKey(input.machine, input.program.id, command);
      const cached = cache.get(key);
      if (cached !== undefined && deps.now() < cached.expiresAt && cached.models.has(input.model)) {
        return { ok: true, verified: true };
      }

      const fetched = await fetchModelsFromTarget(
        deps,
        input.machine,
        input.program.id,
        input.model,
        command,
      );
      if (!fetched.ok) {
        cache.delete(key);
        return fetched;
      }
      if (!fetched.models.has(input.model)) {
        cache.delete(key);
        return {
          ok: false,
          reason: "model_not_available",
          message: formatCheckFailure(
            input.machine,
            input.program.id,
            input.model,
            "model is not in the target device's available model list",
          ),
        };
      }
      cache.set(key, { models: fetched.models, expiresAt: deps.now() + ttlMs });
      return { ok: true, verified: true };
    },
  };
}

function normalizeVendorName(raw: string): string {
  return raw.trim().toLowerCase();
}

function resolveRoleVendor(
  label: string,
  programId: string,
  model: string,
  programsById: ReadonlyMap<string, AiProgramEntry>,
):
  | { readonly ok: true; readonly vendor: string }
  | { readonly ok: false; readonly reason: string; readonly message: string } {
  const program = programsById.get(programId);
  if (program === undefined) {
    return {
      ok: false,
      reason: "unknown_ai_program",
      message: `${label} references unknown AI program "${programId}"`,
    };
  }
  const vendor = resolveModelVendor(model, program);
  if (vendor === null || normalizeVendorName(vendor).length === 0) {
    return {
      ok: false,
      reason: "unknown_model_vendor",
      message: `Cannot resolve model vendor for ${label} (program "${programId}", model "${model}")`,
    };
  }
  return { ok: true, vendor: normalizeVendorName(vendor) };
}

function buildAvailableVendorSet(availableVendors: readonly string[]): ReadonlySet<string> {
  const set = new Set<string>();
  for (const raw of availableVendors) {
    const normalized = normalizeVendorName(raw);
    if (normalized.length > 0) {
      set.add(normalized);
    }
  }
  return set;
}

export function evaluateVendorDifference(
  input: EvaluateVendorDifferenceInput,
): EvaluateVendorDifferenceResult {
  if (input.role.mustDifferVendorFrom.length === 0) {
    return { ok: true, degradedToSameVendor: false };
  }
  const requiredRoles = new Set(input.role.mustDifferVendorFrom);
  const matchingPeers = input.peers.filter((peer) => requiredRoles.has(peer.roleId));
  if (matchingPeers.length === 0) {
    return { ok: true, degradedToSameVendor: false };
  }

  const programsById = new Map(input.programs.map((program) => [program.id, program]));
  const roleVendorRes = resolveRoleVendor(
    `role "${input.role.id}"`,
    input.role.aiProgram,
    input.role.model,
    programsById,
  );
  if (!roleVendorRes.ok) return roleVendorRes;

  const availableSet = buildAvailableVendorSet(input.availableVendors);
  const degradedDetails: string[] = [];

  for (const peer of matchingPeers) {
    const peerVendorRes = resolveRoleVendor(
      `peer role "${peer.roleId}"`,
      peer.aiProgram,
      peer.model,
      programsById,
    );
    if (!peerVendorRes.ok) return peerVendorRes;
    if (peerVendorRes.vendor !== roleVendorRes.vendor) continue;

    if (normalizeVendorName(input.role.model) === normalizeVendorName(peer.model)) {
      return {
        ok: false,
        reason: "same_model_conflict",
        message: `Role "${input.role.id}" cannot use the exact same model "${input.role.model}" (vendor "${roleVendorRes.vendor}") as peer role "${peer.roleId}"`,
      };
    }
    if (availableSet.size === 1 && availableSet.has(roleVendorRes.vendor)) {
      degradedDetails.push(`${peer.roleId}:${peer.model}`);
      continue;
    }
    return {
      ok: false,
      reason: "same_vendor_conflict",
      message: `Role "${input.role.id}" (model "${input.role.model}") shares vendor "${roleVendorRes.vendor}" with peer role "${peer.roleId}" (model "${peer.model}") while ${String(availableSet.size)} vendor(s) are available`,
    };
  }

  if (degradedDetails.length > 0) {
    return {
      ok: true,
      degradedToSameVendor: true,
      warning: `Degraded to same vendor "${roleVendorRes.vendor}" with a different model ("${input.role.model}" vs ${degradedDetails.join(", ")}) because only one model vendor is available`,
    };
  }
  return { ok: true, degradedToSameVendor: false };
}
