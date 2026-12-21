import {
  LOCAL_MACHINE_CODE,
  SlotScopeSchema,
  isMasterPinnedRole,
  normalizeRoleAccountAliases,
  resolveAccountBindingForMachine,
  wrapCommandWithAccountBinding,
  type AccountBindingEntry,
  type AiProgramEntry,
  type RoleEntry,
  type SpawnWorkGroupInput,
  type WorkGroupRosterDoc,
} from "@orca-board/contract";
import type { HerdrClientPort, HerdrMachineView } from "../adapters/herdr-types.ts";
import type { StoragePort } from "../adapters/sqlite-store.ts";
import type { BoardService } from "./board-service.ts";
import type { WorkGroupServiceError } from "./work-group-access.ts";
import { runDeviceExec } from "./work-group-device-check-shims.ts";
import {
  geminiAppSlotScope,
  selectGeminiAppDevice,
  type GeminiAppDeviceSelectionResult,
} from "./work-group-gemini-adapter.ts";
import type { GeminiAppPreflightChecker } from "./work-group-gemini-preflight.ts";
import {
  resolveTargetMachineFromViews,
  type ResolvedSpawnTargetMachine,
  type ValidatedRoleAndTarget,
} from "./work-group-spawn-checks.ts";
import {
  buildSlotReservations,
  type SlotReservationSpec,
} from "./work-group-spawn-helpers.ts";

function invalidRoleOrMachine(field: "role" | "machine", message: string): WorkGroupServiceError {
  return { ok: false, code: "INVALID_INPUT", field, message };
}

function checkBindingAdapterCompatibility(
  binding: AccountBindingEntry,
  accountAlias: string,
  program: AiProgramEntry,
): WorkGroupServiceError | null {
  if (binding.adapter === "cswap" && program.adapter !== "builtin:claude_code") {
    return invalidRoleOrMachine(
      "role",
      `Account binding adapter "cswap" for accountAlias "${accountAlias}" only matches claude_code AI programs, not "${program.id}" (${program.adapter}).`,
    );
  }
  if (binding.adapter === "agy_swap" && program.adapter !== "builtin:agy") {
    return invalidRoleOrMachine(
      "role",
      `Account binding adapter "agy_swap" for accountAlias "${accountAlias}" only matches agy AI programs, not "${program.id}" (${program.adapter}).`,
    );
  }
  if (program.mode === "gemini_app" && binding.adapter !== "default") {
    return invalidRoleOrMachine(
      "role",
      `Account binding adapter "${binding.adapter}" for accountAlias "${accountAlias}" is incompatible with gemini_app AI program "${program.id}" (only "default" is supported).`,
    );
  }
  return null;
}

/** Machine key used to resolve bindings; the local machine keeps working before its core id is known. */
export function resolveSelectionMachineId(target: { readonly isLocal: boolean; readonly hcMachineId: string | null }): string | null {
  return target.hcMachineId ?? (target.isLocal ? LOCAL_MACHINE_CODE : null);
}

export function validateRoleAccountBinding(params: {
  readonly role: RoleEntry;
  readonly program: AiProgramEntry;
  readonly target: ResolvedSpawnTargetMachine;
  readonly accountBindings: readonly AccountBindingEntry[];
  readonly localCoreId?: string | null;
}): { readonly ok: true; readonly binding: AccountBindingEntry | null } | WorkGroupServiceError {
  const { role, program, target } = params;
  const primaryAccountAlias = normalizeRoleAccountAliases(role.accountAlias)[0];
  if (primaryAccountAlias === undefined) {
    return { ok: true, binding: null };
  }
  const machineCoreId = resolveSelectionMachineId(target);
  if (machineCoreId === null) {
    return invalidRoleOrMachine(
      "role",
      `No account binding found for accountAlias "${primaryAccountAlias}" on machine "${target.hcMachineName}" (herdr-core machineId unavailable).`,
    );
  }
  const binding = resolveAccountBindingForMachine(
    params.accountBindings,
    machineCoreId,
    params.localCoreId,
    primaryAccountAlias,
  );
  if (binding === null) {
    return invalidRoleOrMachine(
      "role",
      `No account binding configured for accountAlias "${primaryAccountAlias}" on machine "${target.hcMachineName}" (machineId "${machineCoreId}").`,
    );
  }
  const incompatible = checkBindingAdapterCompatibility(binding, primaryAccountAlias, program);
  if (incompatible !== null) return incompatible;
  return { ok: true, binding };
}

export function applyAccountBindingToCommand(params: {
  readonly command: readonly string[];
  readonly role: RoleEntry;
  readonly targetMachineCoreId: string | null;
  readonly targetMachineName: string;
  readonly accountBindings: readonly AccountBindingEntry[];
  readonly localCoreId?: string | null;
}): readonly string[] {
  const first = params.command[0];
  const primaryAccountAlias = normalizeRoleAccountAliases(params.role.accountAlias)[0];
  const machineId = params.targetMachineCoreId ?? (params.targetMachineName === LOCAL_MACHINE_CODE ? LOCAL_MACHINE_CODE : null);
  if (first === undefined || primaryAccountAlias === undefined || machineId === null) {
    return params.command;
  }
  return wrapCommandWithAccountBinding({
    bindings: [...params.accountBindings],
    machineId,
    localCoreId: params.localCoreId,
    accountAlias: primaryAccountAlias,
    machineDisplayName: params.targetMachineName,
    innerCommand: first,
    innerArgs: params.command.slice(1),
  }).argv;
}

export async function probeGeminiAppLoggedIn(
  client: Pick<HerdrClientPort, "execOnMachine">,
  machine: string,
): Promise<boolean> {
  const res = await runDeviceExec(client, machine, ["pgrep", "-f", "Gemini.app/Contents/MacOS"]);
  return res.ok && res.result.code === 0 && res.result.stdout.toString("utf8").trim().length > 0;
}

function buildGeminiCandidateNames(params: {
  readonly input: SpawnWorkGroupInput;
  readonly validated: ValidatedRoleAndTarget;
  readonly machines: readonly HerdrMachineView[];
}): readonly string[] {
  const { role, target } = params.validated;
  if (
    params.input.machine !== undefined ||
    role.machine !== undefined ||
    isMasterPinnedRole(role)
  ) {
    return [target.hcMachineName];
  }
  const seen = new Set<string>();
  const ordered: string[] = [];
  const pushUnique = (name: string): void => {
    if (!seen.has(name)) {
      seen.add(name);
      ordered.push(name);
    }
  };
  pushUnique(target.hcMachineName);
  pushUnique(LOCAL_MACHINE_CODE);
  for (const m of params.machines) {
    if (m.state === "connected") pushUnique(m.name);
  }
  return ordered;
}

function formatGeminiSelectionRefusal(
  selected: Extract<GeminiAppDeviceSelectionResult, { readonly ok: false }>,
): WorkGroupServiceError {
  const missing = new Set<string>();
  for (const dev of selected.devices) {
    for (const dep of dev.missingDependencies) missing.add(dep);
  }
  const consentHint =
    missing.size > 0
      ? ` Missing helper dependencies (${[...missing].join(", ")}); one-time owner install consent is required to install them under the target user's home directory.`
      : "";
  return invalidRoleOrMachine("machine", `${selected.message}${consentHint}`);
}

function filterBindingEligibleCandidates(params: {
  readonly rawCandidates: readonly string[];
  readonly role: RoleEntry;
  readonly program: AiProgramEntry;
  readonly machines: readonly HerdrMachineView[];
  readonly accountBindings: readonly AccountBindingEntry[];
  readonly localCoreId: string | null;
  readonly boardService: BoardService;
  readonly store: StoragePort;
  readonly nowIso: string;
}): {
  readonly candidates: readonly string[];
  readonly firstBindingError: WorkGroupServiceError | null;
} {
  const candidates: string[] = [];
  let firstBindingError: WorkGroupServiceError | null = null;
  for (const candidateName of params.rawCandidates) {
    const resolved = resolveTargetMachineFromViews({
      rawMachine: candidateName,
      machines: params.machines,
      boardService: params.boardService,
      store: params.store,
      nowIso: params.nowIso,
      localCoreId: params.localCoreId,
    });
    if (!resolved.ok) continue;
    const bindingRes = validateRoleAccountBinding({
      role: params.role,
      program: params.program,
      target: resolved.target,
      accountBindings: params.accountBindings,
      localCoreId: params.localCoreId,
    });
    if (bindingRes.ok) candidates.push(resolved.target.hcMachineName);
    else firstBindingError ??= bindingRes;
  }
  return { candidates, firstBindingError };
}

export async function selectAndValidateGeminiTarget(params: {
  readonly input: SpawnWorkGroupInput;
  readonly validated: ValidatedRoleAndTarget;
  readonly machines: readonly HerdrMachineView[];
  readonly accountBindings: readonly AccountBindingEntry[];
  readonly localCoreId: string | null;
  readonly geminiPreflight: GeminiAppPreflightChecker;
  readonly boardService: BoardService;
  readonly store: StoragePort;
  readonly nowIso: string;
}): Promise<{ readonly ok: true; readonly value: ValidatedRoleAndTarget } | WorkGroupServiceError> {
  const { role, program } = params.validated;
  const rawCandidates = buildGeminiCandidateNames(params);
  const filtered = filterBindingEligibleCandidates({ ...params, rawCandidates, role, program });
  if (filtered.candidates.length === 0 && filtered.firstBindingError !== null) {
    return filtered.firstBindingError;
  }
  const selected = await selectGeminiAppDevice(
    { checker: params.geminiPreflight },
    { candidates: filtered.candidates },
  );
  if (!selected.ok) return formatGeminiSelectionRefusal(selected);
  const finalTargetRes = resolveTargetMachineFromViews({
    rawMachine: selected.machine,
    machines: params.machines,
    boardService: params.boardService,
    store: params.store,
    nowIso: params.nowIso,
    localCoreId: params.localCoreId,
  });
  if (!finalTargetRes.ok) return finalTargetRes;
  if (
    finalTargetRes.target.isLocal &&
    (finalTargetRes.target.hcMachineId === null || finalTargetRes.target.hcMachineId.length === 0)
  ) {
    return invalidRoleOrMachine(
      "machine",
      'Refusing local gemini_app spawn on "m1" because local herdr-core id (localCore.id) has not been received from snapshot yet.',
    );
  }
  return { ok: true, value: { role, program, target: finalTargetRes.target } };
}

export function buildEffectiveSlotReservations(params: {
  readonly roster: WorkGroupRosterDoc;
  readonly validated: ValidatedRoleAndTarget;
  readonly extraScopes: readonly string[] | undefined;
}): { readonly ok: true; readonly specs: SlotReservationSpec[] } | WorkGroupServiceError {
  const specs = buildSlotReservations(
    params.roster,
    params.validated.role,
    params.extraScopes,
  );
  if (params.validated.program.mode !== "gemini_app") {
    return { ok: true, specs };
  }
  const machineCoreId = params.validated.target.hcMachineId;
  if (params.validated.target.isLocal && (machineCoreId === null || machineCoreId.length === 0)) {
    return invalidRoleOrMachine(
      "machine",
      'Refusing local gemini_app spawn on "m1" because local herdr-core id (localCore.id) has not been received from snapshot yet.',
    );
  }
  if (machineCoreId === null || machineCoreId.length === 0) {
    return invalidRoleOrMachine(
      "machine",
      `Refusing gemini_app spawn on "${params.validated.target.hcMachineName}" because herdr-core machineId is unavailable.`,
    );
  }
  const primaryAccountAlias = normalizeRoleAccountAliases(
    params.validated.role.accountAlias,
  )[0];
  const resourceScope = SlotScopeSchema.parse(
    geminiAppSlotScope(machineCoreId, primaryAccountAlias),
  );
  if (specs.some((spec) => spec.scope === resourceScope)) {
    return {
      ok: true,
      specs: specs.map((spec) =>
        spec.scope === resourceScope ? { scope: resourceScope, limit: 1 } : spec,
      ),
    };
  }
  specs.push({ scope: resourceScope, limit: 1 });
  return { ok: true, specs };
}
