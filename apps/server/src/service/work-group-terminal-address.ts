import {
  LOCAL_MACHINE_CODE,
  MachineCodeSchema,
  type MachineCode,
} from "@orca-board/contract";
import type {
  HerdrClientPort,
  HerdrMachineState,
  HerdrMachineView,
} from "../adapters/herdr-types.ts";
import type { StoragePort } from "../adapters/sqlite-store.ts";
import type { BoardService } from "./board-service.ts";

interface KnownMachineEntry {
  readonly machineCode: MachineCode;
  readonly hcMachineName: string;
  readonly hcMachineId: string;
  readonly state: HerdrMachineState;
}

export interface MachineLookupContext {
  readonly byCode: ReadonlyMap<string, KnownMachineEntry>;
  readonly byName: ReadonlyMap<string, KnownMachineEntry>;
}

export interface ResolvedTerminalRef {
  readonly terminalId: string;
  readonly address: string;
  readonly machineState: HerdrMachineState;
  readonly isOffline: boolean;
}

interface NamedDevice {
  readonly hcMachineName: string;
  readonly machineCode: string;
  readonly hcMachineId?: string;
}

/** 名字是 `ref`、同时 `ref` 又是另一台设备（含主控机）代号的那一台；没撞上给 null。 */
export function findNameCodeClash<T extends NamedDevice>(ref: string, devices: readonly T[]): T | null {
  const named = devices.find((device) => device.hcMachineName === ref && device.machineCode !== ref);
  if (named === undefined) return null;
  return ref === LOCAL_MACHINE_CODE || devices.some((device) => device.machineCode === ref) ? named : null;
}

/** 短于三个字的名字出口清洗不换；再长的会被换成代号，话里就不写它，也不给整条命令。 */
const survivesScrubbing = (name: string): boolean => name.length < 3;

function renameHint(name: string): string {
  return survivesScrubbing(name)
    ? `Rename that device on the controller: \`hc machine rename ${name} ${name}-device\`.`
    : "Rename that device on the controller with the rename subcommand of hc machine.";
}

export function nameClashMessage(name: string, namedCode: string): string {
  const which = survivesScrubbing(name)
    ? `"${name}" is the name of one device (machine code ${namedCode}) and also the machine code of another device`
    : `the name of the device with machine code ${namedCode} is also the machine code of another device`;
  return `It is unclear which device is meant: ${which}. Nothing was done. ${renameHint(name)}`;
}

export type DeviceMatch<T> =
  | { readonly kind: "local" }
  | { readonly kind: "device"; readonly device: T }
  | { readonly kind: "refused"; readonly message: string }
  | { readonly kind: "unknown" };

/**
 * 认设备只走这里：`ref` 可以是代号、设备编号或设备名。`m1` 是主控机的保留代号；
 * 撞名的、远端设备名叫 `m1` 的（后面按名字发命令会发到主控机）都拒绝，不挑一台。
 */
export function identifyDevice<T extends NamedDevice>(ref: string, devices: readonly T[]): DeviceMatch<T> {
  if (ref === LOCAL_MACHINE_CODE) return { kind: "local" };
  const clash = findNameCodeClash(ref, devices);
  if (clash !== null) return { kind: "refused", message: nameClashMessage(ref, clash.machineCode) };
  const device = devices.find((one) => one.machineCode === ref)
    ?? devices.find((one) => one.hcMachineId === ref)
    ?? devices.find((one) => one.hcMachineName === ref);
  if (device === undefined) return { kind: "unknown" };
  if (device.hcMachineName !== LOCAL_MACHINE_CODE) return { kind: "device", device };
  return {
    kind: "refused",
    message: `The device with machine code ${device.machineCode} is named "${LOCAL_MACHINE_CODE}", which is the machine code of the controller. Nothing was done. ${renameHint(LOCAL_MACHINE_CODE)}`,
  };
}

const REMOTE_SCOPED_PREFIX_PATTERN = /^m[2-9][0-9]{0,5}:/u;

function buildLookupInternal(
  params: {
    readonly boardService: Pick<BoardService, "listMachineStates">;
    readonly store: Pick<StoragePort, "ensureMachineCode">;
    readonly machines: readonly HerdrMachineView[];
    readonly nowIso: string;
  },
  cachedStateOverride?: HerdrMachineState,
): MachineLookupContext {
  const byCode = new Map<string, KnownMachineEntry>();
  const byName = new Map<string, KnownMachineEntry>();
  for (const info of params.boardService.listMachineStates()) {
    const entry: KnownMachineEntry = {
      machineCode: info.machineCode,
      hcMachineName: info.hcMachineName,
      hcMachineId: info.hcMachineId,
      state: cachedStateOverride ?? info.state,
    };
    byCode.set(info.machineCode, entry);
    byName.set(info.hcMachineName, entry);
  }
  for (const view of params.machines) {
    const code = params.store.ensureMachineCode({
      hcMachineId: view.id,
      hcSession: view.session ?? "",
      hcName: view.name,
      nowIso: params.nowIso,
    });
    const entry: KnownMachineEntry = {
      machineCode: code,
      hcMachineName: view.name,
      hcMachineId: view.id,
      state: view.state,
    };
    byCode.set(code, entry);
    byName.set(view.name, entry);
  }
  return { byCode, byName };
}

export function buildMachineLookupFromViews(params: {
  readonly boardService: Pick<BoardService, "listMachineStates">;
  readonly store: Pick<StoragePort, "ensureMachineCode">;
  readonly machines: readonly HerdrMachineView[];
  readonly nowIso: string;
}): MachineLookupContext {
  return buildLookupInternal(params);
}

/**
 * Strict lookup for slot auto-reclamation: retains cached machineCode/name
 * mappings for identity matching, but treats every machine absent from the
 * fresh `machines` snapshot as `unreachable` (never trusting cached `connected`).
 */
export function buildStrictMachineLookupFromViews(params: {
  readonly boardService: Pick<BoardService, "listMachineStates">;
  readonly store: Pick<StoragePort, "ensureMachineCode">;
  readonly machines: readonly HerdrMachineView[];
  readonly nowIso: string;
}): MachineLookupContext {
  return buildLookupInternal(params, "unreachable");
}

export async function loadFreshMachineLookup(params: {
  readonly herdrClient: HerdrClientPort;
  readonly boardService: BoardService;
  readonly store: StoragePort;
  readonly nowIso: string;
}): Promise<MachineLookupContext> {
  const machines = await params.herdrClient.listMachines();
  return buildMachineLookupFromViews({
    boardService: params.boardService,
    store: params.store,
    machines,
    nowIso: params.nowIso,
  });
}

function resolveRemoteScopedRef(
  rawRef: string,
  ctx: MachineLookupContext,
): ResolvedTerminalRef {
  const colonIdx = rawRef.indexOf(":");
  const rawCode = rawRef.slice(0, colonIdx);
  const localId = rawRef.slice(colonIdx + 1);
  const parsedCode = MachineCodeSchema.safeParse(rawCode);
  const info = parsedCode.success ? ctx.byCode.get(parsedCode.data) : undefined;
  if (info === undefined) {
    return { terminalId: rawRef, address: rawRef, machineState: "unreachable", isOffline: true };
  }
  return {
    terminalId: rawRef,
    address: `${info.hcMachineName}/${localId}`,
    machineState: info.state,
    isOffline: info.state !== "connected",
  };
}

function resolveSlashAddressRef(
  rawRef: string,
  slashIdx: number,
  ctx: MachineLookupContext,
): ResolvedTerminalRef {
  const hcName = rawRef.slice(0, slashIdx);
  const localId = rawRef.slice(slashIdx + 1);
  // Responses to AI callers carry machine codes in place of names, so an address may come back as
  // `m2/t5`. The name is looked up first: a device really called `m2` must not be read as a code.
  const named = ctx.byName.get(hcName);
  if (named === undefined && hcName === LOCAL_MACHINE_CODE) {
    return resolveTerminalRef(`${LOCAL_MACHINE_CODE}:${localId}`, ctx);
  }
  const info = named ?? ctx.byCode.get(hcName);
  if (info === undefined) {
    return { terminalId: rawRef, address: rawRef, machineState: "unreachable", isOffline: true };
  }
  return {
    terminalId: `${info.machineCode}:${localId}`,
    address: `${info.hcMachineName}/${localId}`,
    machineState: info.state,
    isOffline: info.state !== "connected",
  };
}

export function resolveTerminalRef(
  rawRef: string,
  ctx: MachineLookupContext,
): ResolvedTerminalRef {
  if (rawRef.startsWith(`${LOCAL_MACHINE_CODE}:`)) {
    const localId = rawRef.slice(LOCAL_MACHINE_CODE.length + 1);
    return { terminalId: rawRef, address: localId, machineState: "connected", isOffline: false };
  }
  if (REMOTE_SCOPED_PREFIX_PATTERN.test(rawRef)) {
    return resolveRemoteScopedRef(rawRef, ctx);
  }
  const slashIdx = rawRef.indexOf("/");
  if (slashIdx > 0) {
    return resolveSlashAddressRef(rawRef, slashIdx, ctx);
  }
  return {
    terminalId: `${LOCAL_MACHINE_CODE}:${rawRef}`,
    address: rawRef,
    machineState: "connected",
    isOffline: false,
  };
}

export function sameTerminalRef(
  left: string,
  right: string,
  ctx: MachineLookupContext,
): boolean {
  if (left === right) return true;
  const l = resolveTerminalRef(left, ctx);
  const r = resolveTerminalRef(right, ctx);
  return l.address === r.address || l.terminalId === r.terminalId;
}
