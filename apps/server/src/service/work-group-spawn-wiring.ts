import {
  LOCAL_MACHINE_CODE,
  SlotScopeSchema,
  bindingMatchesTargetMachine,
  findAccountCommandProblems,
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

interface GeminiSelectionParams {
  readonly input: SpawnWorkGroupInput;
  readonly validated: ValidatedRoleAndTarget;
  readonly machines: readonly HerdrMachineView[];
  readonly accountBindings: readonly AccountBindingEntry[];
  readonly localCoreId: string | null;
  readonly geminiPreflight: GeminiAppPreflightChecker;
  readonly boardService: BoardService;
  readonly store: StoragePort;
  readonly nowIso: string;
}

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

/** Refuses a role whose accounts on the target machine are switched by a tool that would drop a command's first word. */
export function checkRoleAccountCommands(params: {
  readonly role: Pick<RoleEntry, "accountAlias" | "allowBorrowExpiring">;
  readonly program: AiProgramEntry;
  readonly machineId: string | null;
  readonly accountBindings: readonly AccountBindingEntry[];
  readonly localCoreId?: string | null;
}): { readonly ok: false; readonly code: "INVALID_INPUT"; readonly field: "role"; readonly message: string } | null {
  const { machineId, localCoreId } = params;
  if (machineId === null) return null;
  const onMachine = params.accountBindings.filter((entry) => bindingMatchesTargetMachine(entry.machineId, machineId, localCoreId));
  const [problem] = findAccountCommandProblems(params.program, params.role, onMachine);
  return problem === undefined ? null : { ok: false, code: "INVALID_INPUT", field: "role", message: `${problem.message} ${problem.hint}` };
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
  return checkRoleAccountCommands({ ...params, machineId: machineCoreId }) ?? { ok: true, binding };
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

/** 照设备列表里的这一项认设备（按设备编号，不会认到别人）；不在线的给 null。 */
function targetOfView(params: GeminiSelectionParams, view: HerdrMachineView): ResolvedSpawnTargetMachine | null {
  const resolved = resolveTargetMachineFromViews({ ...params, rawMachine: view.id, machines: [view] });
  return resolved.ok ? resolved.target : null;
}

/**
 * 候选是认定好的设备，后面不再拿设备名重认：设备名可能正好是另一台的代号。
 * 角色表或 AI 程序配置里写的是设备名时，名字匹配优先于代号匹配。
 */
function buildGeminiCandidates(params: GeminiSelectionParams): readonly ResolvedSpawnTargetMachine[] {
  const { role, program, target } = params.validated;
  const pinned = isMasterPinnedRole(role);
  const configured = pinned || params.input.machine !== undefined ? undefined : (role.machine ?? program.defaultMachine);
  const named = configured === LOCAL_MACHINE_CODE ? undefined : params.machines.find((m) => m.name === configured);
  const preferred = named === undefined ? target : targetOfView(params, named);
  const fixed = params.input.machine !== undefined || role.machine !== undefined || pinned;
  const local = fixed ? null : resolveTargetMachineFromViews({ ...params, rawMachine: LOCAL_MACHINE_CODE });
  const others = fixed ? [] : params.machines.filter((m) => m.state === "connected").map((m) => targetOfView(params, m));
  const byName = new Map<string, ResolvedSpawnTargetMachine>();
  for (const candidate of [preferred, local?.ok === true ? local.target : null, ...others]) {
    if (candidate !== null && !byName.has(candidate.hcMachineName)) byName.set(candidate.hcMachineName, candidate);
  }
  return [...byName.values()];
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

function filterBindingEligibleCandidates(params: GeminiSelectionParams): {
  readonly candidates: readonly ResolvedSpawnTargetMachine[];
  readonly firstBindingError: WorkGroupServiceError | null;
} {
  const { role, program } = params.validated;
  const candidates: ResolvedSpawnTargetMachine[] = [];
  let firstBindingError: WorkGroupServiceError | null = null;
  for (const target of buildGeminiCandidates(params)) {
    const bindingRes = validateRoleAccountBinding({
      role, program, target, accountBindings: params.accountBindings, localCoreId: params.localCoreId,
    });
    if (bindingRes.ok) candidates.push(target);
    else firstBindingError ??= bindingRes;
  }
  return { candidates, firstBindingError };
}

export async function selectAndValidateGeminiTarget(params: GeminiSelectionParams): Promise<{ readonly ok: true; readonly value: ValidatedRoleAndTarget } | WorkGroupServiceError> {
  const { role, program } = params.validated;
  const filtered = filterBindingEligibleCandidates(params);
  if (filtered.candidates.length === 0 && filtered.firstBindingError !== null) {
    return filtered.firstBindingError;
  }
  const selected = await selectGeminiAppDevice(
    { checker: params.geminiPreflight },
    { candidates: filtered.candidates.map((candidate) => candidate.hcMachineName) },
  );
  if (!selected.ok) return formatGeminiSelectionRefusal(selected);
  const finalTarget = filtered.candidates.find((candidate) => candidate.hcMachineName === selected.machine);
  if (finalTarget === undefined) return invalidRoleOrMachine("machine", "The selected machine is not one of the candidates.");
  if (
    finalTarget.isLocal &&
    (finalTarget.hcMachineId === null || finalTarget.hcMachineId.length === 0)
  ) {
    return invalidRoleOrMachine(
      "machine",
      'Refusing local gemini_app spawn on "m1" because local herdr-core id (localCore.id) has not been received from snapshot yet.',
    );
  }
  return { ok: true, value: { role, program, target: finalTarget } };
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
