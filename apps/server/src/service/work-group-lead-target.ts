import {
  LOCAL_MACHINE_CODE,
  isMasterPinnedRole,
  resolveRoleTargetMachine,
  type AiProgramEntry,
  type RoleEntry,
  type StartWorkGroupInput,
} from "@orca-board/contract";
import type { HerdrMachineView } from "../adapters/herdr-types.ts";
import type { StoragePort } from "../adapters/sqlite-store.ts";
import type { BoardService } from "./board-service.ts";
import type { WorkGroupServiceError } from "./work-group-access.ts";
import type { ResolvedSpawnTargetMachine } from "./work-group-spawn-checks.ts";
import { resolveSpawnBackendUrl } from "./work-group-spawn-rollback.ts";
import { buildStrictMachineLookupFromViews, identifyDevice } from "./work-group-terminal-address.ts";

export interface DirectLeadTargetDeps {
  readonly boardService?: Pick<BoardService, "listMachineStates">;
  readonly store?: Pick<StoragePort, "ensureMachineCode">;
  readonly nowIso?: string;
  readonly localCoreId: string | null;
  readonly getApiBaseUrl: () => string;
  readonly getRemoteApiBaseUrl?: () => string | null;
  readonly allowInsecureRemoteSpawnUrl?: boolean;
}

function invalidInput(field: string, message: string): WorkGroupServiceError {
  return { ok: false, code: "INVALID_INPUT", field, message };
}

/**
 * Resolves the target machine for a direct lead launch.
 * Liaison and layer-1 spawning roles remain pinned to `m1`;
 * disconnected dev machines are refused immediately with a 4xx error
 * (never falling back to `m1`).
 */
export function resolveDirectLeadTarget(params: {
  readonly deps: DirectLeadTargetDeps;
  readonly input: StartWorkGroupInput;
  readonly role: RoleEntry;
  readonly program: AiProgramEntry;
  readonly machines: readonly HerdrMachineView[];
}): { readonly ok: true; readonly target: ResolvedSpawnTargetMachine } | WorkGroupServiceError {
  const { deps, input, role, program, machines } = params;
  const pinned = isMasterPinnedRole(role);
  if (pinned && input.machine !== undefined && input.machine !== LOCAL_MACHINE_CODE) {
    return invalidInput(
      "machine",
      `Role "${role.id}" is pinned to master machine ${LOCAL_MACHINE_CODE}; it cannot run on remote machine "${input.machine}".`,
    );
  }
  if (pinned && role.machine !== undefined && role.machine !== LOCAL_MACHINE_CODE) {
    return invalidInput(
      "machine",
      `Role "${role.id}" is pinned to master machine ${LOCAL_MACHINE_CODE} and cannot run on remote machine "${role.machine}".`,
    );
  }
  const effectiveRawMachine = input.machine ?? resolveRoleTargetMachine(role, program);
  if (pinned && effectiveRawMachine !== LOCAL_MACHINE_CODE) {
    return invalidInput(
      "machine",
      `Role "${role.id}" must run on master machine ${LOCAL_MACHINE_CODE} (got "${effectiveRawMachine}").`,
    );
  }
  if (effectiveRawMachine === LOCAL_MACHINE_CODE) {
    return {
      ok: true,
      target: {
        isLocal: true,
        machineCode: LOCAL_MACHINE_CODE,
        hcMachineName: LOCAL_MACHINE_CODE,
        hcMachineId: deps.localCoreId,
      },
    };
  }
  if (deps.boardService === undefined || deps.store === undefined) {
    return invalidInput("machine", `Cannot resolve remote target machine "${effectiveRawMachine}": machine registry unavailable.`);
  }
  const lookup = buildStrictMachineLookupFromViews({
    boardService: deps.boardService,
    store: deps.store,
    machines,
    nowIso: deps.nowIso ?? new Date().toISOString(),
  });
  const found = identifyDevice(effectiveRawMachine, [...lookup.byCode.values()]);
  if (found.kind === "refused") return invalidInput("machine", found.message);
  if (found.kind !== "device") return invalidInput("machine", `Unknown target machine "${effectiveRawMachine}".`);
  const { hcMachineName, hcMachineId, machineCode, state } = found.device;
  if (state !== "connected") {
    const label =
      effectiveRawMachine === machineCode
        ? `"${effectiveRawMachine}"`
        : `"${effectiveRawMachine}" (${machineCode})`;
    return invalidInput(
      "machine",
      `Target device ${label} is disconnected (state: ${state}); cannot start lead. Reconnect "${effectiveRawMachine}" before starting (will not fall back to ${LOCAL_MACHINE_CODE}).`,
    );
  }
  return { ok: true, target: { isLocal: false, machineCode, hcMachineName, hcMachineId } };
}

export function resolveDirectLeadBackendUrl(
  deps: DirectLeadTargetDeps,
  isLocal: boolean,
): { readonly ok: true; readonly url: string } | WorkGroupServiceError {
  return resolveSpawnBackendUrl(
    {
      getApiBaseUrl: deps.getApiBaseUrl,
      ...(deps.getRemoteApiBaseUrl !== undefined ? { getRemoteApiBaseUrl: deps.getRemoteApiBaseUrl } : {}),
      ...(deps.allowInsecureRemoteSpawnUrl !== undefined ? { allowInsecureRemoteSpawnUrl: deps.allowInsecureRemoteSpawnUrl } : {}),
    },
    isLocal,
  );
}
