import { defineProcedure } from "../api-definition/procedure.ts";
import {
  AcquireSlotInputSchema,
  AcquireSlotOutputSchema,
  ListSlotsOutputSchema,
  ReleaseSlotInputSchema,
  ReleaseSlotOutputSchema,
  SlotHolderViewSchema,
  SlotQueueItemSchema,
  SlotScopeViewSchema,
} from "./slot-schemas.ts";
import {
  DisbandWorkGroupInputSchema,
  DisbandWorkGroupOutputSchema,
  GetWorkGroupInputSchema,
  GetWorkGroupOutputSchema,
  ListWorkGroupsOutputSchema,
  ReportWorkGroupInputSchema,
  ReportWorkGroupOutputSchema,
  SetWorkGroupQueueInputSchema,
  SetWorkGroupQueueOutputSchema,
  StartWorkGroupInputSchema,
  StartWorkGroupOutputSchema,
  WaitWorkGroupInputSchema,
  WaitWorkGroupOutputSchema,
  WorkGroupDisbandWorktreeItemSchema,
  WorkGroupInboxEntrySchema,
  WorkGroupMemberRecordSchema,
  WorkGroupPendingQueueAdvanceSchema,
  WorkGroupPinnedTablesSchema,
  WorkGroupQueueAdvancedSchema,
  WorkGroupRosterDocSchema,
  WorkGroupWorktreeRecordSchema,
  PinnedAiProgramEntrySchema,
} from "./work-group-schemas.ts";
import {
  MergeFailedCheckSchema,
  MergeWorkGroupInputSchema,
  MergeWorkGroupOutputSchema,
  WorkGroupMergeMethodSchema,
  WorkGroupMergeStatusSchema,
  WorkGroupMergeTaskRecordSchema,
  WorkGroupMergesDocSchema,
} from "./work-group-merge-schemas.ts";
import {
  DispatchWorkGroupsInputSchema,
  DispatchWorkGroupsOutputSchema,
  ReportDispatchInputSchema,
  ReportDispatchOutputSchema,
} from "./work-group-dispatch-schemas.ts";
import {
  CheckWorkGroupDeviceInputSchema,
  CheckWorkGroupDeviceOutputSchema,
  SpawnWorkGroupInputSchema,
  SpawnWorkGroupOutputSchema,
  SpawnWorkGroupPretestsInputSchema,
  SpawnWorkGroupWorktreeInputSchema,
  WorkGroupDeviceCheckItemSchema,
} from "./work-group-spawn-schemas.ts";
import {
  SupervisorNoticeSchema,
  WaitAllWorkGroupsInputSchema,
  WaitAllWorkGroupsOutputSchema,
} from "./work-group-supervisor-schemas.ts";

const WORK_GROUP_ACCESS = {
  auth: "bearer",
  allowedIdentities: ["owner", "role"],
} as const;

const WORK_GROUP_START_SCOPE = {
  owner: "all",
  role: "bound_project",
} as const;

const WORK_GROUP_BOUND_SCOPE = {
  owner: "all",
  role: "bound_work_group",
} as const;

export const startWorkGroupProcedure = defineProcedure({
  method: "POST",
  path: "/work-groups",
  summary: "Start a cross-machine work group backed by herdr-core shared documents",
  description:
    "Generates a globally unique wg-<issueNumber>-<6 lowercase alnum> work group id, locks the active orchestration config version hash, and initializes owg-<groupId> and oin-<groupId> on the master herdr-core (ADR 0026).",
  tags: ["work-groups"],
  access: WORK_GROUP_ACCESS,
  scope: WORK_GROUP_START_SCOPE,
  cli: { exposeToAiCli: true },
})
  .input(StartWorkGroupInputSchema)
  .output(StartWorkGroupOutputSchema);

export const listWorkGroupsProcedure = defineProcedure({
  method: "GET",
  path: "/work-groups",
  summary: "List active work groups reconstructed from master herdr-core documents",
  description:
    "Returns all active work group rosters stored in master herdr-core owg-<groupId> documents without requiring SQLite persistence.",
  tags: ["work-groups"],
  access: WORK_GROUP_ACCESS,
  scope: WORK_GROUP_BOUND_SCOPE,
  cli: { exposeToAiCli: true },
}).output(ListWorkGroupsOutputSchema);

export const getWorkGroupProcedure = defineProcedure({
  method: "GET",
  path: "/work-groups/{groupId}",
  summary: "Get a work group roster and compact report inbox",
  description:
    "Reads owg-<groupId> and oin-<groupId> from the master herdr-core together with live group member terminals.",
  tags: ["work-groups"],
  access: WORK_GROUP_ACCESS,
  scope: WORK_GROUP_BOUND_SCOPE,
  cli: { exposeToAiCli: true },
})
  .input(GetWorkGroupInputSchema)
  .output(GetWorkGroupOutputSchema);

export const checkWorkGroupDeviceProcedure = defineProcedure({
  method: "POST",
  path: "/work-groups/devices/{machine}/check",
  summary: "Run preflight readiness checks on a target work group device",
  description:
    "Verifies herdr-core connectivity and protocol compatibility, leak-guard shims, gitleaks version, private words sync, gh CLI authentication, runtime toolchain, and logout survival on the target machine before spawning work group roles.",
  tags: ["work-groups"],
  access: WORK_GROUP_ACCESS,
  scope: WORK_GROUP_START_SCOPE,
  cli: { exposeToAiCli: true },
})
  .input(CheckWorkGroupDeviceInputSchema)
  .output(CheckWorkGroupDeviceOutputSchema);

export const spawnWorkGroupProcedure = defineProcedure({
  method: "POST",
  path: "/work-groups/{groupId}/spawn",
  summary: "Spawn a role member terminal inside a work group after device, model, and vendor checks",
  description:
    "Enforces master-pinning on m1 for liaison and child-spawning roles, runs target device preflight, model availability, and vendor-difference verification, stages an isolated 0700 role directory with a 0600 scoped credential, thin single-file orca CLI, and rendered charter, reserves concurrency slots, and launches the role terminal via herdr-core terminal.run without parent cascade.",
  tags: ["work-groups"],
  access: WORK_GROUP_ACCESS,
  scope: WORK_GROUP_BOUND_SCOPE,
  cli: { exposeToAiCli: true },
})
  .input(SpawnWorkGroupInputSchema)
  .output(SpawnWorkGroupOutputSchema);

export const setWorkGroupQueueProcedure = defineProcedure({
  method: "POST",
  path: "/work-groups/{groupId}/queue",
  summary: "Replace the ordered issue queue of a work group and switch the lead issue",
  description:
    "Updates owg-<groupId> issueQueue and issueNumber to the head issue via CAS and updates the lead terminal orca.ticket and orca.name labels. Restricted to owner, liaison, or group roles with canSpawnChildren=true.",
  tags: ["work-groups"],
  access: WORK_GROUP_ACCESS,
  scope: WORK_GROUP_BOUND_SCOPE,
  cli: { exposeToAiCli: true },
})
  .input(SetWorkGroupQueueInputSchema)
  .output(SetWorkGroupQueueOutputSchema);

export const reportWorkGroupProcedure = defineProcedure({
  method: "POST",
  path: "/work-groups/{groupId}/report",
  summary: "Submit a structured done, decide, or stuck report to a work group inbox",
  description:
    "Validates report payload against DoneReportPayloadSchema, DecideReportPayloadSchema, or StuckReportPayloadSchema with a positive integer seq, idempotently writes a compact summary + external links entry into oin-<groupId> with window pruning (all unread + latest 50 read), advances deliveredReportSeq in owg-<groupId> via CAS, and wakes the lead terminal via terminal.send.",
  tags: ["work-groups"],
  access: WORK_GROUP_ACCESS,
  scope: WORK_GROUP_BOUND_SCOPE,
  cli: { exposeToAiCli: true },
})
  .input(ReportWorkGroupInputSchema)
  .output(ReportWorkGroupOutputSchema);

export const waitWorkGroupProcedure = defineProcedure({
  method: "POST",
  path: "/work-groups/{groupId}/wait",
  summary: "Wait for child member state transitions or new inbox reports in a work group",
  description:
    "Wraps herdr-core terminal.wait on the work group lead/children or returns early when a new report arrives.",
  tags: ["work-groups"],
  access: WORK_GROUP_ACCESS,
  scope: WORK_GROUP_BOUND_SCOPE,
  cli: { exposeToAiCli: true },
})
  .input(WaitWorkGroupInputSchema)
  .output(WaitWorkGroupOutputSchema);

export const waitAllWorkGroupsProcedure = defineProcedure({
  method: "POST",
  path: "/work-groups/wait-all",
  summary: "Wait across permitted work groups for reports, supervisor alerts, and main-ahead updates",
  description:
    "Runs an immediate supervisor patrol across permitted work groups and optional main-ahead watches, returning all pending deduplicated notices or waiting until new notices arrive, timeout elapses, or the request is aborted.",
  tags: ["work-groups"],
  access: WORK_GROUP_ACCESS,
  scope: WORK_GROUP_START_SCOPE,
  cli: { exposeToAiCli: true },
})
  .input(WaitAllWorkGroupsInputSchema)
  .output(WaitAllWorkGroupsOutputSchema);

export const disbandWorkGroupProcedure = defineProcedure({
  method: "POST",
  path: "/work-groups/{groupId}/disband",
  summary: "Disband a work group, stop member terminals, clean staged assets and worktrees, release group slots, and tombstone docs",
  description:
    "Kills and removes member terminals belonging to the work group, revokes bound role credentials and staged directories, cleans registered git worktrees (preserving dirty worktrees unless force=true), releases slots held by group members in orca-slots, and writes null tombstones to owg-<groupId> and oin-<groupId>.",
  tags: ["work-groups"],
  access: WORK_GROUP_ACCESS,
  scope: WORK_GROUP_BOUND_SCOPE,
  cli: { exposeToAiCli: true },
})
  .input(DisbandWorkGroupInputSchema)
  .output(DisbandWorkGroupOutputSchema);

export const mergeWorkGroupProcedure = defineProcedure({
  method: "POST",
  path: "/work-groups/{groupId}/merge",
  summary: "Merge a pull request for a work group with persistent background queue watching",
  description:
    "Validates repository allowed merge methods against local project overrides, executes gh pr merge with head commit guard, persists active merge watch tasks in orca-merges, and delivers terminal done or stuck reports to oin-<groupId> while waking the current lead terminal.",
  tags: ["work-groups"],
  access: WORK_GROUP_ACCESS,
  scope: WORK_GROUP_BOUND_SCOPE,
  cli: { exposeToAiCli: true },
})
  .input(MergeWorkGroupInputSchema)
  .output(MergeWorkGroupOutputSchema);

export const dispatchWorkGroupsProcedure = defineProcedure({
  method: "POST",
  path: "/work-groups/dispatch",
  summary: "Launch a controller-pinned dispatcher terminal outside any work group",
  description:
    "Validates that the caller is owner or liaison and that the target machine is master m1, stages an isolated 0700 role directory with a 0600 scoped credential and thin orca CLI, launches the dispatcher terminal with noParent=true and no work-group label, and sends the rendered charter with the event.",
  tags: ["work-groups"],
  access: WORK_GROUP_ACCESS,
  scope: WORK_GROUP_START_SCOPE,
  cli: { exposeToAiCli: true },
})
  .input(DispatchWorkGroupsInputSchema)
  .output(DispatchWorkGroupsOutputSchema);

export const reportDispatchProcedure = defineProcedure({
  method: "POST",
  path: "/work-groups/dispatch/report",
  summary: "Submit a structured done, decide, or stuck report to the dispatch inbox",
  description:
    "Validates report payload against DoneReportPayloadSchema, DecideReportPayloadSchema, or StuckReportPayloadSchema with a positive integer seq, idempotently writes a compact summary and external links entry into oin-dispatch deduplicated by from + seq, and retains all unread plus the latest 50 read entries.",
  tags: ["work-groups"],
  access: {
    auth: "bearer",
    allowedIdentities: ["owner", "role", "standalone_agent"],
  },
  scope: {
    owner: "all",
    role: "bound_work_group",
    standaloneAgent: "self_only",
  },
  cli: { exposeToAiCli: true },
})
  .input(ReportDispatchInputSchema)
  .output(ReportDispatchOutputSchema);

export const acquireSlotProcedure = defineProcedure({
  method: "POST",
  path: "/slots/acquire",
  summary: "Acquire or enqueue a concurrency slot in the master orca-slots document",
  description:
    "Acquires a project:<projectId> concurrency slot or resource:<machineTarget>:<app>[:<accountAlias>] exclusivity slot (default limit 1) via optimistic CAS on orca-slots, queueing FIFO when full.",
  tags: ["slots"],
  access: WORK_GROUP_ACCESS,
  scope: WORK_GROUP_BOUND_SCOPE,
  cli: { exposeToAiCli: true },
})
  .input(AcquireSlotInputSchema)
  .output(AcquireSlotOutputSchema);

export const releaseSlotProcedure = defineProcedure({
  method: "POST",
  path: "/slots/release",
  summary: "Release a held or queued concurrency slot and promote the next FIFO waiter",
  description:
    "Releases a slot in orca-slots via CAS and promotes the FIFO queue head. Holders on offline machines (unreachable, connecting, needs_login) require force=true to prevent accidental double-assignment.",
  tags: ["slots"],
  access: WORK_GROUP_ACCESS,
  scope: WORK_GROUP_BOUND_SCOPE,
  cli: { exposeToAiCli: true },
})
  .input(ReleaseSlotInputSchema)
  .output(ReleaseSlotOutputSchema);

export const listSlotsProcedure = defineProcedure({
  method: "GET",
  path: "/slots",
  summary: "List concurrency slot holders, FIFO queues, and offline occupation markers",
  description:
    "Returns all active scopes from orca-slots, annotating holders whose machine is unreachable, connecting, or needs_login with offlineOccupied=true.",
  tags: ["slots"],
  access: WORK_GROUP_ACCESS,
  scope: WORK_GROUP_BOUND_SCOPE,
  cli: { exposeToAiCli: true },
}).output(ListSlotsOutputSchema);

export const WORK_GROUPS_COMMON_SCHEMAS = {
  SlotQueueItem: { schema: SlotQueueItemSchema },
  SlotHolderView: { schema: SlotHolderViewSchema },
  SlotScopeView: { schema: SlotScopeViewSchema },
  AcquireSlotInput: { schema: AcquireSlotInputSchema },
  AcquireSlotOutput: { schema: AcquireSlotOutputSchema },
  ReleaseSlotInput: { schema: ReleaseSlotInputSchema },
  ReleaseSlotOutput: { schema: ReleaseSlotOutputSchema },
  ListSlotsOutput: { schema: ListSlotsOutputSchema },
  WorkGroupMemberRecord: { schema: WorkGroupMemberRecordSchema },
  WorkGroupPendingQueueAdvance: { schema: WorkGroupPendingQueueAdvanceSchema },
  WorkGroupWorktreeRecord: { schema: WorkGroupWorktreeRecordSchema },
  PinnedAiProgramEntry: { schema: PinnedAiProgramEntrySchema },
  WorkGroupPinnedTables: { schema: WorkGroupPinnedTablesSchema },
  WorkGroupRosterDoc: { schema: WorkGroupRosterDocSchema },
  WorkGroupInboxEntry: { schema: WorkGroupInboxEntrySchema },
  StartWorkGroupInput: { schema: StartWorkGroupInputSchema },
  StartWorkGroupOutput: { schema: StartWorkGroupOutputSchema },
  ListWorkGroupsOutput: { schema: ListWorkGroupsOutputSchema },
  GetWorkGroupInput: { schema: GetWorkGroupInputSchema },
  GetWorkGroupOutput: { schema: GetWorkGroupOutputSchema },
  CheckWorkGroupDeviceInput: { schema: CheckWorkGroupDeviceInputSchema },
  CheckWorkGroupDeviceOutput: { schema: CheckWorkGroupDeviceOutputSchema },
  WorkGroupDeviceCheckItem: { schema: WorkGroupDeviceCheckItemSchema },
  SpawnWorkGroupWorktreeInput: { schema: SpawnWorkGroupWorktreeInputSchema },
  SpawnWorkGroupPretestsInput: { schema: SpawnWorkGroupPretestsInputSchema },
  SpawnWorkGroupInput: { schema: SpawnWorkGroupInputSchema },
  SpawnWorkGroupOutput: { schema: SpawnWorkGroupOutputSchema },
  SetWorkGroupQueueInput: { schema: SetWorkGroupQueueInputSchema },
  SetWorkGroupQueueOutput: { schema: SetWorkGroupQueueOutputSchema },
  WorkGroupQueueAdvanced: { schema: WorkGroupQueueAdvancedSchema },
  ReportWorkGroupInput: { schema: ReportWorkGroupInputSchema },
  ReportWorkGroupOutput: { schema: ReportWorkGroupOutputSchema },
  WaitWorkGroupInput: { schema: WaitWorkGroupInputSchema },
  WaitWorkGroupOutput: { schema: WaitWorkGroupOutputSchema },
  SupervisorNotice: { schema: SupervisorNoticeSchema },
  WaitAllWorkGroupsInput: { schema: WaitAllWorkGroupsInputSchema },
  WaitAllWorkGroupsOutput: { schema: WaitAllWorkGroupsOutputSchema },
  WorkGroupDisbandWorktreeItem: { schema: WorkGroupDisbandWorktreeItemSchema },
  DisbandWorkGroupInput: { schema: DisbandWorkGroupInputSchema },
  DisbandWorkGroupOutput: { schema: DisbandWorkGroupOutputSchema },
  MergeFailedCheck: { schema: MergeFailedCheckSchema },
  WorkGroupMergeStatus: { schema: WorkGroupMergeStatusSchema },
  WorkGroupMergeMethod: { schema: WorkGroupMergeMethodSchema },
  WorkGroupMergeTaskRecord: { schema: WorkGroupMergeTaskRecordSchema },
  WorkGroupMergesDoc: { schema: WorkGroupMergesDocSchema },
  MergeWorkGroupInput: { schema: MergeWorkGroupInputSchema },
  MergeWorkGroupOutput: { schema: MergeWorkGroupOutputSchema },
  DispatchWorkGroupsInput: { schema: DispatchWorkGroupsInputSchema },
  DispatchWorkGroupsOutput: { schema: DispatchWorkGroupsOutputSchema },
  ReportDispatchInput: { schema: ReportDispatchInputSchema },
  ReportDispatchOutput: { schema: ReportDispatchOutputSchema },
} as const;
