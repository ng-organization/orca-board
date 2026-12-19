import {
  eventIterator,
  type InferContractRouterInputs,
  type InferContractRouterOutputs,
} from "@orpc/contract";
import { z } from "zod";
import {
  AGENT_NOT_FOUND_ERROR,
  DEVICE_NOT_FOUND_ERROR,
  INVALID_ONE_TIME_CODE_ERROR,
  RATE_LIMITED_ERROR,
} from "../api-definition/errors.ts";
import { defineProcedure } from "../api-definition/procedure.ts";
import { computeContractVersion } from "../api-definition/version.ts";
import { IdentitySchema, OwnerIdentitySchema } from "../shared/identity.ts";
import { PlainTerminalSummarySchema } from "../terminals/terminals.ts";
import {
  CreatePairingInputSchema,
  CreatePairingOutputSchema,
  DeviceSummarySchema,
  ExchangePairingInputSchema,
  ExchangePairingOutputSchema,
  ListDevicesOutputSchema,
  PAIRING_EXCHANGE_RATE_LIMIT,
  RevokeDeviceInputSchema,
  RevokeDeviceOutputSchema,
} from "./devices.ts";
import {
  AgentActivityEventSchema,
  AgentRemovedEventSchema,
  AgentUpsertedEventSchema,
  BoardEventSchema,
  SnapshotEventSchema,
  SubscribeEventsInputSchema,
} from "./events.ts";
import {
  AgentSummarySchema,
  ListAgentsOutputSchema,
  MarkAgentReadInputSchema,
  MarkAgentReadOutputSchema,
  ProjectGroupSchema,
  ProjectSummarySchema,
} from "./schemas.ts";
import { BoardLocaleSchema } from "./shared-config-schema.ts";
import {
  WORK_GROUPS_COMMON_SCHEMAS,
  workGroupsContract,
} from "../work-groups/work-groups-contract.ts";

export const BoardSettingsOutputSchema = z.strictObject({
  defaultLocale: BoardLocaleSchema.nullable(),
});
export type BoardSettingsOutput = z.infer<typeof BoardSettingsOutputSchema>;

export const getBoardSettingsProcedure = defineProcedure({
  method: "GET",
  path: "/board/settings",
  summary: "Get installation-level board settings",
  description:
    "Owner-only endpoint returning installation-level board settings resolved from built-in defaults, user configuration ([board].default_locale), and ORCA_DEFAULT_LOCALE. Returns defaultLocale set to zh-CN or en when configured, or null when unset so clients fall back to browser language.",
  tags: ["board"],
  access: {
    auth: "bearer",
    allowedIdentities: ["owner"],
  },
  cli: { exposeToAiCli: false },
}).output(BoardSettingsOutputSchema);

export const boardSettingsContract = {
  board: {
    getSettings: getBoardSettingsProcedure,
  },
} as const;

export type BoardSettingsContract = typeof boardSettingsContract;

export const listAgentsProcedure = defineProcedure({
  method: "GET",
  path: "/agents",
  summary: "List all agents and plain terminals grouped by project",
  description:
    "Returns active or recently errored agents and live non-AI plain terminals managed by herdr-core grouped by non-empty projects (remote_repo projects merge same normalized origin across machines; local projects are separated by machine and hashed repo path; on each machine, terminals sharing a non-empty `group` label form a work group regardless of `role` and all resolve to the repository project with the most group members—breaking ties by ascending project id and keeping the group's last resolved project while members temporarily leave repositories until every member of that group disappears, or falling back to standard non-repo resolution if the group has never had a member in a repository; other merges terminals outside any repository across machines when neither the terminal nor an ancestor belongs to a repository or resolved work group, stopping parent traversal at the first group-member ancestor). Plain terminals (terminals) are owner-only (placed below agents, collapsed by default, read-only, with executable basename in command and home-scrubbed title); non-owner callers must never receive terminals (omitted or empty). Remote items on an unreachable machine keep their last known status with machineReachable=false (omitted or true means reachable; local host m1 cannot be unreachable). Results are scoped by caller identity: owner sees all projects, plain terminals, machineLabel, and activity; role sees only its bound projectId with machineLabel=null and no plain terminals; standalone_agent sees only its own agentId with machineLabel=null and no plain terminals.",
  tags: ["agents"],
  access: {
    auth: "bearer",
    allowedIdentities: ["owner", "role", "standalone_agent"],
  },
  cli: { exposeToAiCli: true },
}).output(ListAgentsOutputSchema);

export const markAgentReadProcedure = defineProcedure({
  method: "POST",
  path: "/agents/{agentId}/read",
  summary: "Mark an agent reply as read",
  description:
    "Records that the owner has seen the agent's latest reply (or up to a specific turnSeq), transitioning new_reply to idle when no newer reply exists.",
  tags: ["agents"],
  access: {
    auth: "bearer",
    allowedIdentities: ["owner"],
  },
  cli: { exposeToAiCli: false },
})
  .errors(AGENT_NOT_FOUND_ERROR)
  .input(MarkAgentReadInputSchema)
  .output(MarkAgentReadOutputSchema);

export const subscribeEventsProcedure = defineProcedure({
  method: "GET",
  path: "/events",
  summary: "Subscribe to board events over SSE",
  description:
    "Streams sequenced board events via Server-Sent Events. Without afterSeq, emits snapshot(reason=initial) first. When afterSeq is before the retention window, greater than server latestSeq, or sent while latestSeq=0, emits snapshot(reason=resync) first instead of failing. Otherwise replays durable events (seq > afterSeq) and emits current in-memory agent_activity frames so in-window reconnects sync live activity. agent_activity does not advance durable seq; clients must apply it when event.seq === lastAppliedDurableSeq and only drop it when event.seq < lastAppliedDurableSeq.",
  tags: ["events"],
  access: {
    auth: "bearer",
    allowedIdentities: ["owner"],
  },
  cli: { exposeToAiCli: false },
})
  .input(SubscribeEventsInputSchema)
  .output(eventIterator(BoardEventSchema));

export const createPairingProcedure = defineProcedure({
  method: "POST",
  path: "/pairing",
  summary: "Start a device pairing session",
  description:
    "Owner-only endpoint requiring a bearer credential (called from a paired board, host orca pair, or host orca open). Creates a single active pairing session (180s TTL, replacing any prior pending session) returning a URL-safe one-time code for #code= QR/browser links, an 8-character Crockford Base32 short code (~40 bits entropy) for iPhone/iPad Home Screen pairing, and boardUrl set to the verified Tailscale Serve HTTPS origin (omitting :443, preserving non-443 ports, and null when Tailscale, MagicDNS, HTTPS certificates, or tailscale serve forwarding to the backend port is not ready or Funnel is enabled). Returns 401 UNAUTHORIZED when the bearer credential is invalid or the calling device was revoked (board clients must clear local credentials and in-memory state and return to pairing).",
  tags: ["pairing"],
  access: {
    auth: "bearer",
    allowedIdentities: ["owner"],
  },
  cli: { exposeToAiCli: false },
})
  .input(CreatePairingInputSchema)
  .output(CreatePairingOutputSchema);

export const exchangePairingProcedure = defineProcedure({
  method: "POST",
  path: "/pairing/exchange",
  summary:
    "Exchange a pairing code or short code for a device bearer credential",
  description:
    "The sole unauthenticated API endpoint (shared by orca pair, orca open, and the board). Alongside static board shell assets (index_html/manifest/icons/service_worker/scripts/styles/fonts carrying no business data), no other route may bypass bearer auth; loopback source addresses and proxy identity headers are never trusted. Globally rate-limited to 1 request per second (429 RATE_LIMITED) without invalidating the active pairing session on wrong guesses. Consumes either one_time_code or 8-character Crockford Base32 short_code (case-insensitive, optional hyphens) and returns a non-expiring 256-bit owner device bearer token (expiresAt: null) and device summary.",
  tags: ["pairing"],
  access: {
    auth: "one_time_code",
  },
  cli: { exposeToAiCli: false },
  rateLimit: PAIRING_EXCHANGE_RATE_LIMIT,
})
  .errors({
    ...INVALID_ONE_TIME_CODE_ERROR,
    ...RATE_LIMITED_ERROR,
  })
  .input(ExchangePairingInputSchema)
  .output(ExchangePairingOutputSchema);

export const listDevicesProcedure = defineProcedure({
  method: "GET",
  path: "/devices",
  summary: "List all active paired devices",
  description:
    "Owner-only endpoint returning all active paired devices with id, name, pairedAt, and lastUsedAt, plus serverTime and currentDeviceId (null for host CLI calls). Returns 401 UNAUTHORIZED when the bearer credential is invalid or the calling device was revoked (board clients must clear local credentials and in-memory state and return to pairing).",
  tags: ["devices"],
  access: {
    auth: "bearer",
    allowedIdentities: ["owner"],
  },
  cli: { exposeToAiCli: false },
}).output(ListDevicesOutputSchema);

export const revokeDeviceProcedure = defineProcedure({
  method: "DELETE",
  path: "/devices/{deviceId}",
  summary: "Revoke a paired device and terminate its active streams",
  description:
    "Owner-only endpoint that permanently revokes a paired device by deviceId. The server immediately closes all active SSE event streams registered to that device, and every subsequent call presenting its credential returns 401 UNAUTHORIZED (causing the board client to wipe stored credentials and in-memory state and return to pairing). Returns 404 DEVICE_NOT_FOUND if the device does not exist or was already revoked.",
  tags: ["devices"],
  access: {
    auth: "bearer",
    allowedIdentities: ["owner"],
  },
  cli: { exposeToAiCli: false },
})
  .errors(DEVICE_NOT_FOUND_ERROR)
  .input(RevokeDeviceInputSchema)
  .output(RevokeDeviceOutputSchema);

/**
 * Primary contract router shared by the backend, CLI, board, and OpenAPI spec.
 * `pairing.exchange` is the sole unauthenticated API procedure (ADR 0014).
 */
export const contract = {
  agents: {
    list: listAgentsProcedure,
    markRead: markAgentReadProcedure,
  },
  events: {
    subscribe: subscribeEventsProcedure,
  },
  pairing: {
    create: createPairingProcedure,
    exchange: exchangePairingProcedure,
  },
  devices: {
    list: listDevicesProcedure,
    revoke: revokeDeviceProcedure,
  },
  workGroups: workGroupsContract.workGroups,
  slots: workGroupsContract.slots,
} as const;

export type Contract = typeof contract;
export type ContractInputs = InferContractRouterInputs<Contract>;
export type ContractOutputs = InferContractRouterOutputs<Contract>;

export const CONTRACT_VERSION = computeContractVersion(contract);

export const CONTRACT_COMMON_SCHEMAS = {
  OwnerIdentity: { schema: OwnerIdentitySchema },
  Identity: { schema: IdentitySchema },
  AgentSummary: { schema: AgentSummarySchema },
  PlainTerminalSummary: { schema: PlainTerminalSummarySchema },
  ProjectSummary: { schema: ProjectSummarySchema },
  ProjectGroup: { schema: ProjectGroupSchema },
  ListAgentsOutput: { schema: ListAgentsOutputSchema },
  SubscribeEventsInput: { schema: SubscribeEventsInputSchema },
  SnapshotEvent: { schema: SnapshotEventSchema },
  AgentUpsertedEvent: { schema: AgentUpsertedEventSchema },
  AgentRemovedEvent: { schema: AgentRemovedEventSchema },
  AgentActivityEvent: { schema: AgentActivityEventSchema },
  BoardEvent: { schema: BoardEventSchema },
  MarkAgentReadInput: { schema: MarkAgentReadInputSchema },
  MarkAgentReadOutput: { schema: MarkAgentReadOutputSchema },
  DeviceSummary: { schema: DeviceSummarySchema },
  CreatePairingInput: { schema: CreatePairingInputSchema },
  CreatePairingOutput: { schema: CreatePairingOutputSchema },
  ExchangePairingInput: { schema: ExchangePairingInputSchema },
  ExchangePairingOutput: { schema: ExchangePairingOutputSchema },
  ListDevicesOutput: { schema: ListDevicesOutputSchema },
  RevokeDeviceInput: { schema: RevokeDeviceInputSchema },
  RevokeDeviceOutput: { schema: RevokeDeviceOutputSchema },
  ...WORK_GROUPS_COMMON_SCHEMAS,
} as const;
