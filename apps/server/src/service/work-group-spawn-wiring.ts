import {
  LOCAL_MACHINE_CODE,
  SlotScopeSchema,
  isMasterPinnedRole,
  resolveAccountBinding,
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

export const GEMINI_APP_RUNNER_FILENAME = "orca-gemini-app-runner.mjs";

function invalidRoleOrMachine(field: "role" | "machine", message: string): WorkGroupServiceError {
  return { ok: false, code: "INVALID_INPUT", field, message };
}

function checkBindingAdapterCompatibility(
  binding: AccountBindingEntry,
  role: RoleEntry,
  program: AiProgramEntry,
): WorkGroupServiceError | null {
  if (binding.adapter === "cswap" && program.adapter !== "builtin:claude_code") {
    return invalidRoleOrMachine(
      "role",
      `Account binding adapter "cswap" for accountAlias "${role.accountAlias ?? ""}" only matches claude_code AI programs, not "${program.id}" (${program.adapter}).`,
    );
  }
  if (binding.adapter === "agy_swap" && program.adapter !== "builtin:agy") {
    return invalidRoleOrMachine(
      "role",
      `Account binding adapter "agy_swap" for accountAlias "${role.accountAlias ?? ""}" only matches agy AI programs, not "${program.id}" (${program.adapter}).`,
    );
  }
  if (program.mode === "gemini_app" && binding.adapter !== "default") {
    return invalidRoleOrMachine(
      "role",
      `Account binding adapter "${binding.adapter}" for accountAlias "${role.accountAlias ?? ""}" is incompatible with gemini_app AI program "${program.id}" (only "default" is supported).`,
    );
  }
  return null;
}

export function validateRoleAccountBinding(params: {
  readonly role: RoleEntry;
  readonly program: AiProgramEntry;
  readonly target: ResolvedSpawnTargetMachine;
  readonly accountBindings: readonly AccountBindingEntry[];
}): { readonly ok: true; readonly binding: AccountBindingEntry | null } | WorkGroupServiceError {
  const { role, program, target } = params;
  if (role.accountAlias === undefined) {
    return { ok: true, binding: null };
  }
  const machineCoreId = target.hcMachineId;
  if (machineCoreId === null) {
    return invalidRoleOrMachine(
      "role",
      `No account binding found for accountAlias "${role.accountAlias}" on machine "${target.hcMachineName}" (herdr-core machineId unavailable).`,
    );
  }
  const binding = resolveAccountBinding({
    bindings: [...params.accountBindings],
    machineId: machineCoreId,
    accountAlias: role.accountAlias,
    machineDisplayName: target.hcMachineName,
  });
  if (binding === null) {
    return invalidRoleOrMachine(
      "role",
      `No account binding configured for accountAlias "${role.accountAlias}" on machine "${target.hcMachineName}" (machineId "${machineCoreId}").`,
    );
  }
  const incompatible = checkBindingAdapterCompatibility(binding, role, program);
  if (incompatible !== null) return incompatible;
  return { ok: true, binding };
}

export function applyAccountBindingToCommand(params: {
  readonly command: readonly string[];
  readonly role: RoleEntry;
  readonly targetMachineCoreId: string | null;
  readonly targetMachineName: string;
  readonly accountBindings: readonly AccountBindingEntry[];
}): readonly string[] {
  const first = params.command[0];
  if (
    first === undefined ||
    params.role.accountAlias === undefined ||
    params.targetMachineCoreId === null
  ) {
    return params.command;
  }
  return wrapCommandWithAccountBinding({
    bindings: [...params.accountBindings],
    machineId: params.targetMachineCoreId,
    accountAlias: params.role.accountAlias,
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
  return { ok: true, value: { role, program, target: finalTargetRes.target } };
}

export function buildEffectiveSlotReservations(params: {
  readonly roster: WorkGroupRosterDoc;
  readonly validated: ValidatedRoleAndTarget;
  readonly extraScopes: readonly string[] | undefined;
}): SlotReservationSpec[] {
  const specs = buildSlotReservations(
    params.roster,
    params.validated.role,
    params.extraScopes,
  );
  if (params.validated.program.mode !== "gemini_app") {
    return specs;
  }
  const machineCoreId =
    params.validated.target.hcMachineId ?? params.validated.target.hcMachineName;
  const resourceScope = SlotScopeSchema.parse(
    geminiAppSlotScope(machineCoreId, params.validated.role.accountAlias),
  );
  if (!specs.some((spec) => spec.scope === resourceScope)) {
    specs.push({ scope: resourceScope, limit: 1 });
  }
  return specs;
}

export function buildGeminiAppRunnerScript(): string {
  return [
    "#!/usr/bin/env node",
    'import { spawnSync } from "node:child_process";',
    'import { existsSync } from "node:fs";',
    'import { homedir } from "node:os";',
    'import { join } from "node:path";',
    "const emitOsc = (state, msg, kind) => {",
    '  const payload = { state, app: "gemini_app", ...(kind ? { kind } : {}), ...(msg ? { msg } : {}) };',
    '  process.stdout.write(`\\u001b]7501;${JSON.stringify(payload)}\\u0007`);',
    "};",
    "const roleDirIdx = process.argv.indexOf('--role-dir');",
    "const roleDir = roleDirIdx >= 0 ? (process.argv[roleDirIdx + 1] ?? process.cwd()) : process.cwd();",
    "const reportStuck = (code, tried, needs) => {",
    '  emitOsc("blocked", `${code}: ${tried}`, code === "SESSION_LOGGED_OUT" ? "auth" : "permission");',
    '  spawnSync(process.execPath, [join(roleDir, "orca"), "work-group", "report", "stuck", "--where", `gemini_app (${code})`, "--tried", tried, "--needs", needs], { stdio: "inherit" });',
    "};",
    'emitOsc("working", "Running gemini_app role task");',
    'const lockCheck = spawnSync("ioreg", ["-n", "Root", "-d1", "-a"], { encoding: "utf8" });',
    'if (/<key>CGSSessionScreenIsLocked<\\/key>\\s*<true\\s*\\/>/iu.test(lockCheck.stdout ?? "")) {',
    '  reportStuck("SCREEN_LOCKED", "macOS screen locked before task execution (0 retries)", "Unlock the macOS target screen manually and resume.");',
    "  process.exit(1);",
    "}",
    'const loginCheck = spawnSync("pgrep", ["-f", "Gemini.app/Contents/MacOS"], { encoding: "utf8" });',
    "if (loginCheck.status !== 0) {",
    '  reportStuck("SESSION_LOGGED_OUT", "Gemini App process not active/signed in (0 retries)", "Open Gemini App on macOS, sign in, and resume.");',
    "  process.exit(1);",
    "}",
    'const ctlScript = join(homedir(), ".agents", "skills", "gemini-task-worker", "scripts", "gemini_ctl.py");',
    'const promptFile = join(roleDir, "task-prompt.md");',
    "if (existsSync(ctlScript) && existsSync(promptFile)) {",
    '  const run = spawnSync("python3", [ctlScript, "run", "--task-file", promptFile], { encoding: "utf8" });',
    "  if (run.status !== 0) {",
    '    emitOsc("error", (run.stderr || run.stdout || "gemini_ctl failed").trim());',
    "    process.exit(run.status ?? 1);",
    "  }",
    "}",
    'emitOsc("done", "gemini_app task completed");',
    "",
  ].join("\n");
}
