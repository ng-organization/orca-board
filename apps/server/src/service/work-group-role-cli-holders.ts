import {
  LOCAL_MACHINE_CODE,
  ORCA_BASE_ROLE_LABEL,
  WORK_GROUPS_INDEX_DOC_NAME,
  WorkGroupIndexDocSchema,
  WorkGroupRosterDocSchema,
  workGroupRosterDocName,
  type WorkGroupMemberRecord,
} from "@orca-board/contract";
import type { HerdrClientPort, HerdrTerminal } from "../adapters/herdr-types.ts";
import type { StoragePort } from "../adapters/sqlite-store.ts";
import type { BoardService } from "./board-service.ts";
import { readDocOrNull } from "./work-group-doc-cas.ts";
import { roleDirFromArgv } from "./work-group-role-cli-device.ts";
import { buildStrictMachineLookupFromViews, resolveTerminalRef } from "./work-group-terminal-address.ts";

/** 手里可能有 `orca` 的一个正在跑的角色。 */
export interface RoleCliHolder {
  /** 看板上的编号，如 `m2:t101`。 */
  readonly id: string;
  readonly name: string;
  /** 给人认的名字；没起名字为 null，角色名不算。 */
  readonly ownName: string | null;
  readonly machineCode: string;
  readonly machine: string;
  readonly online: boolean;
  readonly dir: string | null;
  readonly pid: number | null;
  /** 旁活手里本来就没有 `orca`，没找到不算没换成。 */
  readonly side: boolean;
  /** 不在线的设备问不到，为 null。 */
  readonly createdMs: number | null;
}

export interface RoleCliHolders {
  readonly holders: readonly RoleCliHolder[];
  readonly connectedMachines: ReadonlySet<string>;
  /** 没读到的花名册各自的报错；有的话，认不出目录的先别下结论。 */
  readonly rosterFailures: readonly unknown[];
}

export interface RoleCliHolderDeps {
  readonly herdrClient: HerdrClientPort;
  readonly boardService: Pick<BoardService, "listMachineStates">;
  readonly store: Pick<StoragePort, "ensureMachineCode">;
  readonly now: () => Date;
}

/** 一份花名册坏了不耽误别的组。 */
async function readMembers(client: HerdrClientPort): Promise<{ readonly members: readonly WorkGroupMemberRecord[]; readonly failures: readonly unknown[] }> {
  const [index] = await Promise.allSettled([readDocOrNull(client, WORK_GROUPS_INDEX_DOC_NAME, (raw) => WorkGroupIndexDocSchema.parse(raw))]);
  if (index.status === "rejected") return { members: [], failures: [index.reason] };
  const rosters = await Promise.allSettled((index.value.value?.groups ?? []).map((groupId) =>
    readDocOrNull(client, workGroupRosterDocName(groupId), (raw) => WorkGroupRosterDocSchema.parse(raw))));
  return {
    members: rosters.flatMap((res) => (res.status === "fulfilled" ? res.value.value?.members ?? [] : [])),
    failures: rosters.flatMap((res): unknown[] => (res.status === "rejected" ? [res.reason] : [])),
  };
}

/** 产品起的角色才算：交办人自己开的、从看板起的 AI 手里没有这份 `orca`。 */
function isRoleTerminal(labels: Readonly<Record<string, string>>, dir: string | null): boolean {
  const role = labels["orca.role"];
  if (role === ORCA_BASE_ROLE_LABEL) return false;
  return dir !== null ? role !== undefined || labels["orca.managed"] === "1"
    : role !== undefined && (labels["group"] !== undefined || labels["orca.dispatch"] !== undefined);
}

function liveHolder(terminal: HerdrTerminal, id: string, online: boolean, recordedDir: string | undefined): RoleCliHolder | null {
  const { labels } = terminal;
  const dir = recordedDir ?? roleDirFromArgv(terminal.argv);
  if (terminal.state !== "live" || (recordedDir === undefined && !isRoleTerminal(labels, dir))) return null;
  const slash = terminal.address.indexOf("/");
  const ownName = labels["orca.name"]?.trim() ?? "";
  return {
    id, dir, online,
    name: labels["orca.name"] ?? labels["orca.role"] ?? "role",
    ownName: ownName === "" ? null : ownName,
    machineCode: id.slice(0, id.indexOf(":")),
    machine: slash > 0 ? terminal.address.slice(0, slash) : LOCAL_MACHINE_CODE,
    pid: terminal.pid ?? null,
    side: labels["orca.side"] === "1",
    createdMs: terminal.created_ms,
  };
}

/** 列出正在跑的角色和各自的目录：花名册记着的优先，其次看启动参数；不在线的设备只能照花名册列。 */
export async function listRoleCliHolders(deps: RoleCliHolderDeps): Promise<RoleCliHolders> {
  const [roster, listed] = await Promise.all([readMembers(deps.herdrClient), deps.herdrClient.listTerminals(true)]);
  const ctx = buildStrictMachineLookupFromViews({ boardService: deps.boardService, store: deps.store, machines: listed.machines, nowIso: deps.now().toISOString() });
  const members = roster.members.map((member) => ({ member, ref: resolveTerminalRef(member.agentId ?? member.terminalId, ctx) }));
  const recorded = new Map(members.map(({ member, ref }) => [ref.terminalId, member.stagedDir]));
  const live = listed.terminals.flatMap((terminal) => {
    const ref = resolveTerminalRef(terminal.address, ctx);
    return liveHolder(terminal, ref.terminalId, !ref.isOffline, recorded.get(ref.terminalId)) ?? [];
  });
  const seen = new Set(live.map((holder) => holder.id));
  const offline = members.flatMap(({ member, ref }): RoleCliHolder[] => {
    if (!ref.isOffline || seen.has(ref.terminalId) || member.stagedDir === undefined) return [];
    const machineCode = ref.terminalId.slice(0, ref.terminalId.indexOf(":"));
    return [{ id: ref.terminalId, name: member.role, ownName: null, machineCode, machine: machineCode, online: false, dir: member.stagedDir, pid: null, side: false, createdMs: null }];
  });
  const connected = [...ctx.byCode.values()].filter((info) => info.state === "connected").map((info) => info.machineCode);
  return { holders: [...live, ...offline], connectedMachines: new Set([LOCAL_MACHINE_CODE, ...connected]), rosterFailures: roster.failures };
}
