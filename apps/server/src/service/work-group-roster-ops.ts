import { randomBytes } from "node:crypto";
import {
  LOCAL_MACHINE_CODE,
  WORK_GROUPS_INDEX_DOC_NAME,
  WorkGroupDocGroupIdSchema,
  WorkGroupInboxDocSchema,
  WorkGroupIndexDocSchema,
  WorkGroupRosterDocSchema,
  workGroupInboxDocName,
  workGroupRosterDocName,
  type DisbandWorkGroupOutput,
  type GetWorkGroupOutput,
  type ListWorkGroupsOutput,
  type StartWorkGroupInput,
  type StartWorkGroupOutput,
  type WorkGroupDisbandWorktreeItem,
  type WorkGroupDocGroupId,
  type WorkGroupMemberRecord,
  type WorkGroupPendingCleanupDirRecord,
  type WorkGroupPinnedTables,
  type WorkGroupRosterDoc,
  type WorkGroupWorktreeRecord,
} from "@orca-board/contract";
import { extractHerdrRpcErrorKind } from "../adapters/herdr-actions.ts";
import type { HerdrDispatchPort } from "../adapters/herdr-dispatch.ts";
import type { HerdrClientPort, HerdrTerminal } from "../adapters/herdr-types.ts";
import type { ServerLogger } from "../adapters/logger.ts";
import type { StoragePort } from "../adapters/sqlite-store.ts";
import type { BoardService } from "./board-service.ts";
import { pruneDesktopRegistry, resolveDesktopRegistryWorktrees, type DesktopRegistryPath, type DesktopRegistryWorktree } from "./work-group-desktop-registry.ts";
import { cleanupDisbandedRosterAssets, removeDisbandedWorktree } from "./work-group-disband-cleanup.ts";
import { DocBackendUnavailableError, casUpdateDoc, readDocOrNull } from "./work-group-doc-cas.ts";
import { parseRoleLabelOrDefault } from "./work-group-inbox.ts";
import { notifyInboxChanged } from "./work-group-inbox-changes.ts";
import { releaseGroupHoldersInDoc } from "./work-group-slots.ts";
import {
  buildMachineLookupFromViews,
  resolveTerminalRef,
  sameTerminalRef,
  type MachineLookupContext,
} from "./work-group-terminal-address.ts";

const GROUP_SUFFIX_ALPHABET = "0123456789abcdefghijklmnopqrstuvwxyz";
const GROUP_SUFFIX_LENGTH = 6;

export interface RosterOpContext {
  readonly herdrClient: HerdrClientPort;
  readonly herdrDispatch: HerdrDispatchPort;
  readonly boardService: BoardService;
  readonly store: StoragePort;
  readonly configVersion: string;
  readonly pinnedTables?: WorkGroupPinnedTables;
  readonly desktopRegistryPath?: DesktopRegistryPath;
  readonly logger: ServerLogger;
  readonly nowIso: string;
}

export function generateGroupId(issueNumber: number): WorkGroupDocGroupId {
  const bytes = randomBytes(GROUP_SUFFIX_LENGTH);
  let suffix = "";
  for (const byte of bytes) suffix += GROUP_SUFFIX_ALPHABET[byte % GROUP_SUFFIX_ALPHABET.length] ?? "0";
  return WorkGroupDocGroupIdSchema.parse(`wg-${String(issueNumber)}-${suffix}`);
}

export function mergeLiveGroupMembers(
  roster: WorkGroupRosterDoc,
  terminals: readonly HerdrTerminal[],
  machineCtx: MachineLookupContext,
): WorkGroupRosterDoc {
  const members: WorkGroupMemberRecord[] = [...roster.members];
  for (const terminal of terminals) {
    if (terminal.labels["group"] !== roster.groupId) continue;
    const resolved = resolveTerminalRef(terminal.address, machineCtx);
    if (sameTerminalRef(resolved.address, roster.leadTerminalId, machineCtx)) continue;
    const exists = members.some(
      (m) => sameTerminalRef(m.terminalId, resolved.terminalId, machineCtx) || sameTerminalRef(m.address, resolved.address, machineCtx),
    );
    if (!exists) {
      members.push({
        terminalId: resolved.terminalId, address: resolved.address,
        role: parseRoleLabelOrDefault(terminal.labels["orca.role"]), deliveredReportSeq: 0,
      });
    }
  }
  return { ...roster, members };
}

async function updateIndexDoc(
  ctx: Pick<RosterOpContext, "herdrClient" | "herdrDispatch">,
  groupId: WorkGroupDocGroupId,
  mode: "add" | "remove",
): Promise<void> {
  await casUpdateDoc({
    herdrClient: ctx.herdrClient, herdrDispatch: ctx.herdrDispatch,
    docName: WORK_GROUPS_INDEX_DOC_NAME, parseDoc: (raw) => WorkGroupIndexDocSchema.parse(raw),
    mutate: (current) => {
      const prev = current?.groups ?? [];
      const has = prev.includes(groupId);
      if (mode === "add") return { nextDoc: { groups: has ? prev : [...prev, groupId] }, shouldWrite: !has, result: undefined };
      return { nextDoc: { groups: prev.filter((id) => id !== groupId) }, shouldWrite: has, result: undefined };
    },
  });
}

type StartWorkGroupInDocsInput = Pick<StartWorkGroupInput, "projectId" | "issueNumber"> & { readonly leadTerminalId: string; readonly groupId?: WorkGroupDocGroupId };

async function allocateFreshGroupRoster(ctx: RosterOpContext, input: StartWorkGroupInDocsInput, issueQueue: readonly number[]): Promise<WorkGroupRosterDoc> {
  const candidates = input.groupId !== undefined ? [input.groupId] : Array.from({ length: 8 }, () => generateGroupId(input.issueNumber));
  for (const groupId of candidates) {
    const roster: WorkGroupRosterDoc = {
      groupId, projectId: input.projectId, issueNumber: input.issueNumber,
      issueQueue: [...issueQueue], completedIssues: [], leadTerminalId: input.leadTerminalId,
      configVersion: ctx.configVersion, createdAt: ctx.nowIso, members: [], worktrees: [],
      scratchDirs: [], pendingCleanupDirs: [], isolatedSessions: [],
      ...(ctx.pinnedTables !== undefined ? { pinnedTables: ctx.pinnedTables } : {}),
    };
    const created = await casUpdateDoc({
      herdrClient: ctx.herdrClient, herdrDispatch: ctx.herdrDispatch,
      docName: workGroupRosterDocName(groupId), parseDoc: (raw) => WorkGroupRosterDocSchema.parse(raw),
      mutate: (current) => (current === null
        ? { nextDoc: roster, shouldWrite: true, result: true }
        : { nextDoc: current, shouldWrite: false, result: false }),
    });
    if (created) return roster;
  }
  throw new DocBackendUnavailableError("failed to allocate unique work group id");
}

export async function startWorkGroupInDocs(ctx: RosterOpContext, input: StartWorkGroupInDocsInput, issueQueue: readonly number[] = []): Promise<StartWorkGroupOutput> {
  const roster = await allocateFreshGroupRoster(ctx, input, issueQueue);
  await casUpdateDoc({
    herdrClient: ctx.herdrClient, herdrDispatch: ctx.herdrDispatch,
    docName: workGroupInboxDocName(roster.groupId), parseDoc: (raw) => WorkGroupInboxDocSchema.parse(raw),
    mutate: (current) => ({ nextDoc: current ?? { groupId: roster.groupId, entries: [] }, shouldWrite: current === null, result: undefined }),
  });
  await updateIndexDoc(ctx, roster.groupId, "add");
  return { groupId: roster.groupId, configVersion: roster.configVersion, workGroup: roster };
}

export async function registerSpawnedMemberInRoster(params: {
  readonly herdrClient: HerdrClientPort;
  readonly herdrDispatch: HerdrDispatchPort;
  readonly groupId: WorkGroupDocGroupId;
  readonly member: WorkGroupMemberRecord;
  readonly worktree?: WorkGroupWorktreeRecord;
  /** 角色临时目录：落盘就登记，进程内存清空后下一轮清扫仍能按它清理。 */
  readonly pendingCleanupDir?: WorkGroupPendingCleanupDirRecord;
  readonly machineCtx: MachineLookupContext;
}): Promise<boolean> {
  return casUpdateDoc({
    herdrClient: params.herdrClient, herdrDispatch: params.herdrDispatch,
    docName: workGroupRosterDocName(params.groupId), parseDoc: (raw) => WorkGroupRosterDocSchema.parse(raw),
    mutate: (current) => {
      if (current === null) return { nextDoc: null, shouldWrite: false, result: false };
      const idx = current.members.findIndex(
        (m) => sameTerminalRef(m.terminalId, params.member.terminalId, params.machineCtx) || sameTerminalRef(m.address, params.member.address, params.machineCtx),
      );
      const members = idx >= 0
        ? current.members.map((m, i) => (i === idx ? { ...m, ...params.member, deliveredReportSeq: m.deliveredReportSeq } : m))
        : [...current.members, params.member];
      const wt = params.worktree;
      const hasWt = wt !== undefined && current.worktrees.some(
        (item) => item.machineCode === wt.machineCode && item.worktreePath !== undefined && item.worktreePath === wt.worktreePath,
      );
      const worktrees = wt === undefined || hasWt ? current.worktrees : [...current.worktrees, wt];
      const dir = params.pendingCleanupDir;
      const hasDir = dir !== undefined && current.pendingCleanupDirs.some((item) => item.machineCode === dir.machineCode && item.dirPath === dir.dirPath);
      const pendingCleanupDirs = dir === undefined || hasDir ? current.pendingCleanupDirs : [...current.pendingCleanupDirs, dir];
      return { nextDoc: { ...current, members, worktrees, pendingCleanupDirs }, shouldWrite: true, result: true };
    },
  });
}

export async function listWorkGroupsFromDocs(ctx: RosterOpContext): Promise<ListWorkGroupsOutput> {
  const [indexDoc, listed] = await Promise.all([
    readDocOrNull(ctx.herdrClient, WORK_GROUPS_INDEX_DOC_NAME, (raw) => WorkGroupIndexDocSchema.parse(raw)),
    ctx.herdrClient.listTerminals(true),
  ]);
  const machineCtx = buildMachineLookupFromViews({ boardService: ctx.boardService, store: ctx.store, machines: listed.machines, nowIso: ctx.nowIso });
  const candidateIds = new Set<WorkGroupDocGroupId>(indexDoc.value?.groups ?? []);
  for (const term of listed.terminals) {
    const parsed = WorkGroupDocGroupIdSchema.safeParse(term.labels["group"]);
    if (parsed.success) candidateIds.add(parsed.data);
  }
  const rosters: WorkGroupRosterDoc[] = [];
  for (const groupId of candidateIds) {
    const doc = await readDocOrNull(ctx.herdrClient, workGroupRosterDocName(groupId), (raw) => WorkGroupRosterDocSchema.parse(raw));
    if (doc.value !== null) rosters.push(mergeLiveGroupMembers(doc.value, listed.terminals, machineCtx));
  }
  rosters.sort((a, b) => {
    const byTime = a.createdAt.localeCompare(b.createdAt);
    return byTime !== 0 ? byTime : a.groupId.localeCompare(b.groupId);
  });
  return { workGroups: rosters };
}

export async function getWorkGroupFromDocs(ctx: RosterOpContext, groupId: WorkGroupDocGroupId): Promise<GetWorkGroupOutput | null> {
  const [rosterDoc, inboxDoc, listed] = await Promise.all([
    readDocOrNull(ctx.herdrClient, workGroupRosterDocName(groupId), (raw) => WorkGroupRosterDocSchema.parse(raw)),
    readDocOrNull(ctx.herdrClient, workGroupInboxDocName(groupId), (raw) => WorkGroupInboxDocSchema.parse(raw)),
    ctx.herdrClient.listTerminals(true),
  ]);
  if (rosterDoc.value === null) return null;
  const machineCtx = buildMachineLookupFromViews({ boardService: ctx.boardService, store: ctx.store, machines: listed.machines, nowIso: ctx.nowIso });
  return { workGroup: mergeLiveGroupMembers(rosterDoc.value, listed.terminals, machineCtx), inbox: inboxDoc.value?.entries ?? [] };
}

export async function stopMemberTerminal(dispatch: Pick<HerdrDispatchPort, "killTerminal" | "removeTerminal">, address: string): Promise<void> {
  if (dispatch.killTerminal !== undefined) {
    try { await dispatch.killTerminal({ terminal: address }); } catch (err: unknown) {
      if (extractHerdrRpcErrorKind(err) !== "not_found") throw err;
    }
  }
  if (dispatch.removeTerminal !== undefined) {
    try { await dispatch.removeTerminal({ terminal: address }); } catch (err: unknown) {
      if (extractHerdrRpcErrorKind(err) !== "not_found") throw err;
    }
  }
}

/** 目录确实不在了的才去桌面工人注册表里剔；其余状态都是留下了，条目不许动。 */
const GONE_STATUSES: ReadonlySet<WorkGroupDisbandWorktreeItem["status"]> = new Set(["removed", "already_absent"]);

async function cleanupRegisteredWorktrees(
  ctx: RosterOpContext,
  groupId: WorkGroupDocGroupId,
  worktrees: readonly WorkGroupWorktreeRecord[],
  machineCtx: MachineLookupContext,
  force: boolean,
): Promise<WorkGroupDisbandWorktreeItem[]> {
  const registered = worktrees.flatMap(({ machineCode, repoPath, worktreePath, branch }) => {
    if (repoPath === undefined || worktreePath === undefined) return [];
    const machine = machineCode === LOCAL_MACHINE_CODE ? LOCAL_MACHINE_CODE : (machineCtx.byCode.get(machineCode)?.hcMachineName ?? machineCode);
    return [{ machineCode, machine, repoPath, worktreePath, branch }];
  });
  const registryDeps = { client: ctx.herdrClient, logger: ctx.logger, registryPath: ctx.desktopRegistryPath };
  const cleaned: (DesktopRegistryWorktree & WorkGroupDisbandWorktreeItem)[] = [];
  for (const wt of await resolveDesktopRegistryWorktrees(registryDeps, registered)) {
    const outcome = await removeDisbandedWorktree(ctx, { groupId, machine: wt.machine, repoPath: wt.repoPath, worktreePath: wt.worktreePath, branch: wt.branch, force });
    cleaned.push({ ...wt, ...outcome });
  }
  await pruneDesktopRegistry(registryDeps, cleaned.filter((wt) => GONE_STATUSES.has(wt.status)));
  return cleaned.map(({ machineCode, worktreePath, status, detail }) => ({ machineCode, worktreePath, status, ...(detail !== undefined ? { detail } : {}) }));
}

export async function clearMemberStagedDirInRoster(params: {
  readonly herdrClient: HerdrClientPort;
  readonly herdrDispatch: HerdrDispatchPort;
  readonly groupId: WorkGroupDocGroupId;
  readonly terminalId: string;
  readonly machineCtx: MachineLookupContext;
}): Promise<boolean> {
  return casUpdateDoc({
    herdrClient: params.herdrClient, herdrDispatch: params.herdrDispatch,
    docName: workGroupRosterDocName(params.groupId), parseDoc: (raw) => WorkGroupRosterDocSchema.parse(raw),
    mutate: (current) => {
      if (current === null) return { nextDoc: null, shouldWrite: false, result: false };
      let changed = false;
      const members = current.members.map((m) => {
        if (m.stagedDir === undefined) return m;
        if (!sameTerminalRef(m.terminalId, params.terminalId, params.machineCtx) && m.agentId !== params.terminalId) {
          return m;
        }
        changed = true;
        const cleared: WorkGroupMemberRecord = { ...m };
        delete cleared.stagedDir;
        return cleared;
      });
      return { nextDoc: { ...current, members }, shouldWrite: changed, result: changed };
    },
  });
}

export async function disbandWorkGroupInDocs(
  ctx: RosterOpContext,
  input: {
    readonly groupId: WorkGroupDocGroupId;
    readonly force?: boolean;
    readonly onCleanupGroup?: (
      memberRefs: readonly string[],
      machineCtx: MachineLookupContext,
      persistedMembers: readonly WorkGroupMemberRecord[],
    ) => Promise<void>;
  },
): Promise<DisbandWorkGroupOutput> {
  const [rosterDoc, listed] = await Promise.all([
    readDocOrNull(ctx.herdrClient, workGroupRosterDocName(input.groupId), (raw) => WorkGroupRosterDocSchema.parse(raw)),
    ctx.herdrClient.listTerminals(true),
  ]);
  if (rosterDoc.value === null) {
    return { groupId: input.groupId, disbanded: false, stoppedMembers: [], releasedHolders: [], worktrees: [] };
  }
  const machineCtx = buildMachineLookupFromViews({ boardService: ctx.boardService, store: ctx.store, machines: listed.machines, nowIso: ctx.nowIso });
  const merged = mergeLiveGroupMembers(rosterDoc.value, listed.terminals, machineCtx);
  const stoppedMembers: string[] = [];
  for (const member of merged.members) {
    await stopMemberTerminal(ctx.herdrDispatch, member.address);
    stoppedMembers.push(member.terminalId);
  }
  const memberRefs = merged.members.flatMap((m) => [m.terminalId, m.address]);
  await input.onCleanupGroup?.(memberRefs, machineCtx, rosterDoc.value.members);
  const worktrees = await cleanupRegisteredWorktrees(ctx, input.groupId, rosterDoc.value.worktrees, machineCtx, input.force === true);
  const scratchDirs = await cleanupDisbandedRosterAssets(ctx, rosterDoc.value, machineCtx, { force: input.force === true });
  const releasedHolders = await releaseGroupHoldersInDoc({ herdrClient: ctx.herdrClient, herdrDispatch: ctx.herdrDispatch }, memberRefs, machineCtx);
  await casUpdateDoc({
    herdrClient: ctx.herdrClient, herdrDispatch: ctx.herdrDispatch,
    docName: workGroupRosterDocName(input.groupId), parseDoc: (raw) => WorkGroupRosterDocSchema.parse(raw),
    mutate: () => ({ nextDoc: null, shouldWrite: true, result: undefined }),
  });
  await casUpdateDoc({
    herdrClient: ctx.herdrClient, herdrDispatch: ctx.herdrDispatch,
    docName: workGroupInboxDocName(input.groupId), parseDoc: (raw) => WorkGroupInboxDocSchema.parse(raw),
    mutate: () => ({ nextDoc: null, shouldWrite: true, result: undefined }),
  });
  await updateIndexDoc(ctx, input.groupId, "remove");
  notifyInboxChanged(ctx.herdrClient, { projectId: rosterDoc.value.projectId, groupId: input.groupId });
  return { groupId: input.groupId, disbanded: true, stoppedMembers, releasedHolders: [...releasedHolders], worktrees, scratchDirs };
}
