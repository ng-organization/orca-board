import {
  WorkGroupTicketTablesDocSchema,
  workGroupTicketTablesDocName,
  type AiProgramEntry,
  type RoleEntry,
  type WorkGroupDocGroupId,
  type WorkGroupPinnedTables,
  type WorkGroupRosterDoc,
  type WorkGroupTicketTablesDoc,
  type WorkflowNode,
} from "@orca-board/contract";
import type { HerdrDispatchPort } from "../adapters/herdr-dispatch.ts";
import type { HerdrClientPort, HerdrTerminal } from "../adapters/herdr-types.ts";
import { DocBackendUnavailableError, casUpdateDoc, readDocOrNull } from "./work-group-doc-cas.ts";

export interface LiveConfigTables {
  readonly roles: readonly RoleEntry[];
  readonly aiPrograms: readonly AiProgramEntry[];
  readonly workflow: readonly WorkflowNode[];
}

const POSITIVE_INT_PATTERN = /^[1-9]\d*$/u;

function parseTicketTablesDoc(raw: unknown): WorkGroupTicketTablesDoc {
  return WorkGroupTicketTablesDocSchema.parse(raw);
}

function toPinnedTables(tables: LiveConfigTables): WorkGroupPinnedTables {
  return {
    roles: [...tables.roles],
    aiPrograms: [...tables.aiPrograms],
    workflow: [...tables.workflow],
  };
}

function parseTicketLabel(raw: string | undefined): number | null {
  if (raw === undefined || !POSITIVE_INT_PATTERN.test(raw)) return null;
  const parsed = Number(raw);
  return Number.isSafeInteger(parsed) ? parsed : null;
}

/** 收集老组已有记录的所有单号：手上那张、做完的单、花名册里的记录，以及起角色之前的同组终端标签。 */
function collectLegacyGroupIssueNumbers(
  roster: WorkGroupRosterDoc,
  terminals?: readonly HerdrTerminal[],
): number[] {
  const seen = new Set<number>([roster.issueNumber, ...roster.completedIssues]);
  const records = [
    ...roster.worktrees,
    ...roster.scratchDirs,
    ...roster.pendingCleanupDirs,
    ...roster.isolatedSessions,
  ];
  for (const record of records) {
    if (record.issueNumber !== undefined) seen.add(record.issueNumber);
  }
  for (const member of roster.members) {
    if (member.closed !== undefined) seen.add(member.closed.issueNumber);
  }
  if (terminals !== undefined) {
    for (const terminal of terminals) {
      if (terminal.labels["group"] !== roster.groupId) continue;
      const ticket = parseTicketLabel(terminal.labels["orca.ticket"]);
      if (ticket !== null) seen.add(ticket);
    }
  }
  return [...seen];
}

/** 起组时写 `owp-<组号>`：整份覆盖，只记负责人那张单对应的起组版本，快照栏留空。 */
export async function writeInitialTicketTables(params: {
  readonly herdrClient: HerdrClientPort;
  readonly herdrDispatch: HerdrDispatchPort;
  readonly groupId: WorkGroupDocGroupId;
  readonly issueNumber: number;
  readonly configVersion: string;
}): Promise<void> {
  const tickets: Record<string, string> = { [String(params.issueNumber)]: params.configVersion };
  await casUpdateDoc<WorkGroupTicketTablesDoc, undefined>({
    herdrClient: params.herdrClient,
    herdrDispatch: params.herdrDispatch,
    docName: workGroupTicketTablesDocName(params.groupId),
    parseDoc: parseTicketTablesDoc,
    mutate: () => ({ nextDoc: { tickets, tables: {} }, shouldWrite: true, result: undefined }),
  });
}

/**
 * 按单读配置：记过 → 等于起组版本读花名册 `pinnedTables`，否则读本组 `owp` 的 `tables`（找不到快照直接报错）；
 * 没记过 → 当前配置；老组无 `owp` 时已有单号（含同组终端标签）用花名册 `pinnedTables`。
 */
export async function readTicketTables(
  herdrClient: HerdrClientPort,
  roster: WorkGroupRosterDoc,
  ticket: number,
  current: LiveConfigTables,
  terminals?: readonly HerdrTerminal[],
): Promise<WorkGroupPinnedTables> {
  const docName = workGroupTicketTablesDocName(roster.groupId);
  const ticketDoc = await readDocOrNull(herdrClient, docName, parseTicketTablesDoc);
  if (ticketDoc.value === null) {
    const isLegacyTicket = collectLegacyGroupIssueNumbers(roster, terminals).includes(ticket);
    return isLegacyTicket ? (roster.pinnedTables ?? toPinnedTables(current)) : toPinnedTables(current);
  }
  const recordedVersion = ticketDoc.value.tickets[String(ticket)];
  if (recordedVersion === undefined) return toPinnedTables(current);
  if (recordedVersion === roster.configVersion) {
    return roster.pinnedTables ?? toPinnedTables(current);
  }
  const snapshot = ticketDoc.value.tables[recordedVersion];
  if (snapshot !== undefined) return snapshot;
  throw new DocBackendUnavailableError(
    `work group "${roster.groupId}" ticket #${String(ticket)} references missing config snapshot "${recordedVersion}" in "${docName}"`,
  );
}

/**
 * 起角色时把单号和快照一次写进本组 `owp-<组号>`：
 * 老组无 `owp` 时按起之前的花名册与终端列表补记已有单号为起组版本；与起组版本相同或已存过的快照不重复写入。
 */
export async function recordTicketTables(params: {
  readonly herdrClient: HerdrClientPort;
  readonly herdrDispatch: HerdrDispatchPort;
  readonly roster: WorkGroupRosterDoc;
  readonly ticket: number;
  readonly configVersion: string;
  readonly tables: LiveConfigTables;
  readonly legacyTerminals?: readonly HerdrTerminal[];
}): Promise<void> {
  await casUpdateDoc<WorkGroupTicketTablesDoc, undefined>({
    herdrClient: params.herdrClient,
    herdrDispatch: params.herdrDispatch,
    docName: workGroupTicketTablesDocName(params.roster.groupId),
    parseDoc: parseTicketTablesDoc,
    mutate: (current) => {
      const key = String(params.ticket);
      if (current !== null) {
        if (current.tickets[key] !== undefined) {
          return { nextDoc: current, shouldWrite: false, result: undefined };
        }
        const needSnapshot =
          params.configVersion !== params.roster.configVersion &&
          current.tables[params.configVersion] === undefined;
        return {
          nextDoc: {
            tickets: { ...current.tickets, [key]: params.configVersion },
            tables: needSnapshot
              ? { ...current.tables, [params.configVersion]: toPinnedTables(params.tables) }
              : current.tables,
          },
          shouldWrite: true,
          result: undefined,
        };
      }
      const seeded: Record<string, string> = {};
      for (const legacyIssue of collectLegacyGroupIssueNumbers(params.roster, params.legacyTerminals)) {
        seeded[String(legacyIssue)] = params.roster.configVersion;
      }
      const assigned = seeded[key] ?? params.configVersion;
      seeded[key] = assigned;
      const tables =
        assigned !== params.roster.configVersion
          ? { [assigned]: toPinnedTables(params.tables) }
          : {};
      return { nextDoc: { tickets: seeded, tables }, shouldWrite: true, result: undefined };
    },
  });
}

/** 解散时直接删 `owp-<组号>`；不解析、不核快照齐不齐，文档坏了也删得掉。 */
export async function deleteTicketTables(params: {
  readonly herdrClient: HerdrClientPort;
  readonly herdrDispatch: HerdrDispatchPort;
  readonly groupId: WorkGroupDocGroupId;
}): Promise<void> {
  await casUpdateDoc<unknown, undefined>({
    herdrClient: params.herdrClient,
    herdrDispatch: params.herdrDispatch,
    docName: workGroupTicketTablesDocName(params.groupId),
    parseDoc: (raw) => raw,
    mutate: (current) => ({ nextDoc: null, shouldWrite: current !== null, result: undefined }),
  });
}
