import { z } from "zod";
import { IsoTimestampSchema } from "./identifiers.ts";

/**
 * Canonical English machine names aligned 1-to-1 with GLOSSARY.md.
 */
export const GLOSSARY_TERMS = {
  owner: "owner",
  project: "project",
  status: "status",
  conversation: "conversation",
  question: "question",
  alert: "alert",
  artifact: "artifact",
  charter: "charter",
  leakGuard: "leak_guard",
  orchestration: "orchestration",
  liaison: "liaison",
  workGroup: "work_group",
  dispatcher: "dispatcher",
  groupLead: "group_lead",
  reviewer: "reviewer",
  worker: "worker",
  verifier: "verifier",
  sameVendorReview: "same_vendor_review",
  fileClaim: "file_claim",
  handover: "handover",
  rejection: "rejection",
  workJournal: "work_journal",
  selfOpenedAi: "self_opened_ai",
  board: "board",
  terminal: "terminal",
  aiProgram: "ai_program",
  pin: "pin",
  practiceProject: "practice_project",
} as const;

export type GlossaryTermKey = keyof typeof GLOSSARY_TERMS;
export type GlossaryMachineName = (typeof GLOSSARY_TERMS)[GlossaryTermKey];

/**
 * Agent statuses in display priority order ("waiting" comes first).
 */
export const AGENT_STATUSES = [
  "waiting",
  "working",
  "new_reply",
  "error",
  "idle",
  "unreported",
] as const;

export const AgentStatusSchema = z.enum(AGENT_STATUSES);
export type AgentStatus = z.infer<typeof AgentStatusSchema>;

export const NON_WAITING_AGENT_STATUSES = [
  "working",
  "new_reply",
  "error",
  "idle",
  "unreported",
] as const;

export const NonWaitingAgentStatusSchema = z.enum(NON_WAITING_AGENT_STATUSES);
export type NonWaitingAgentStatus = z.infer<typeof NonWaitingAgentStatusSchema>;

/**
 * Agent statuses where owner messages/images may be accepted (ADR 0015 &
 * decisions #47/#51): working, new_reply, idle. Waiting, error, and unreported
 * are strictly non-sendable.
 */
export const SENDABLE_AGENT_STATUSES = [
  "working",
  "new_reply",
  "idle",
] as const satisfies readonly [AgentStatus, ...AgentStatus[]];
export const SendableAgentStatusSchema = z.enum(SENDABLE_AGENT_STATUSES);
export type SendableAgentStatus = z.infer<typeof SendableAgentStatusSchema>;

export const NON_SENDABLE_AGENT_STATUSES = [
  "waiting",
  "error",
  "unreported",
] as const satisfies readonly [AgentStatus, ...AgentStatus[]];
export const NonSendableAgentStatusSchema = z.enum(NON_SENDABLE_AGENT_STATUSES);
export type NonSendableAgentStatus = z.infer<
  typeof NonSendableAgentStatusSchema
>;

export const WAITING_KINDS = ["approval", "answer", "login"] as const;
export const WaitingKindSchema = z.enum(WAITING_KINDS);
export type WaitingKind = z.infer<typeof WaitingKindSchema>;

export const AGENT_PROVIDERS = [
  "claude_code",
  "agy",
  "codex",
  "other",
] as const;
export const AgentProviderSchema = z.enum(AGENT_PROVIDERS);
export type AgentProvider = z.infer<typeof AgentProviderSchema>;

export const IDENTITY_KINDS = [
  "owner",
  "role",
  "standalone_agent",
] as const;
export const IdentityKindSchema = z.enum(IDENTITY_KINDS);
export type IdentityKind = z.infer<typeof IdentityKindSchema>;

/**
 * Fixed role identifier recognized directly in code (decision #94②).
 * All other roles are defined dynamically in the orchestration role table.
 */
export const LIAISON_ROLE_ID = "liaison" as const;

const ROLE_ID_PATTERN = /^[a-z][a-z0-9_-]{0,31}$/u;

export const RoleIdSchema = z
  .string()
  .regex(ROLE_ID_PATTERN, "role id must match ^[a-z][a-z0-9_-]{0,31}$");
export type RoleId = z.infer<typeof RoleIdSchema>;

export const WorkGroupRoleIdSchema = RoleIdSchema.refine(
  (id) => id !== LIAISON_ROLE_ID,
  'work-group role id must not be "liaison"',
);
export type WorkGroupRoleId = z.infer<typeof WorkGroupRoleIdSchema>;

export const EVENT_KINDS = [
  "snapshot",
  "agent_upserted",
  "agent_removed",
  "agent_activity",
] as const;
export const EventKindSchema = z.enum(EVENT_KINDS);
export type EventKind = z.infer<typeof EventKindSchema>;

export const SNAPSHOT_REASONS = ["initial", "resync"] as const;
export const SnapshotReasonSchema = z.enum(SNAPSHOT_REASONS);
export type SnapshotReason = z.infer<typeof SnapshotReasonSchema>;

export const PROJECT_KINDS = ["remote_repo", "local", "other", "resolving"] as const;
export const ProjectKindSchema = z.enum(PROJECT_KINDS);
export type ProjectKind = z.infer<typeof ProjectKindSchema>;

export const GITHUB_UNAVAILABLE_REASONS = [
  "gh_not_found",
  "not_logged_in",
  "no_access",
  "not_on_github",
  "timeout",
  "failed",
] as const;
export const GithubUnavailableReasonSchema = z.enum(GITHUB_UNAVAILABLE_REASONS);
export type GithubUnavailableReason = z.infer<typeof GithubUnavailableReasonSchema>;

/**
 * Explicit mapping from GithubUnavailableReason to bilingual dictionary keys
 * (`errors.github.<reason>`), allowing `check:i18n` to verify usage statically.
 */
export const GITHUB_UNAVAILABLE_REASON_I18N_KEYS = {
  gh_not_found: "errors.github.gh_not_found",
  not_logged_in: "errors.github.not_logged_in",
  no_access: "errors.github.no_access",
  not_on_github: "errors.github.not_on_github",
  timeout: "errors.github.timeout",
  failed: "errors.github.failed",
} as const satisfies Readonly<Record<GithubUnavailableReason, `errors.github.${string}`>>;
export type GithubUnavailableReasonI18nKey =
  (typeof GITHUB_UNAVAILABLE_REASON_I18N_KEYS)[GithubUnavailableReason];

export const MAX_WAITING_CHILDREN_NAMES = 5;

export const WaitingOnMergeQueueSchema = z.strictObject({
  kind: z.literal("merge_queue"),
  prNumber: z.number().int().positive(),
  position: z.number().int().positive().nullable(),
  since: IsoTimestampSchema,
});
export type WaitingOnMergeQueue = z.infer<typeof WaitingOnMergeQueueSchema>;

export const WaitingOnChildrenSchema = z.strictObject({
  kind: z.literal("children"),
  count: z.number().int().positive(),
  names: z.array(z.string().min(1).max(120)).max(MAX_WAITING_CHILDREN_NAMES),
  since: IsoTimestampSchema,
});
export type WaitingOnChildren = z.infer<typeof WaitingOnChildrenSchema>;

export const WaitingOnOwnerSchema = z.strictObject({
  kind: z.literal("owner"),
  since: IsoTimestampSchema,
});
export type WaitingOnOwner = z.infer<typeof WaitingOnOwnerSchema>;

/** Silent because the AI's own background work is still running, within the time that may excuse it. */
export const WaitingOnOwnBackgroundSchema = z.strictObject({
  kind: z.literal("own_background"),
  since: IsoTimestampSchema,
  /** What is running; empty when only a number, or only CPU use, is known. */
  names: z.array(z.string().min(1)),
  count: z.number().int().positive().nullable(),
});

export const AgentWaitingOnSchema = z.discriminatedUnion("kind", [
  WaitingOnMergeQueueSchema,
  WaitingOnChildrenSchema,
  WaitingOnOwnerSchema,
  WaitingOnOwnBackgroundSchema,
]);
export type AgentWaitingOn = z.infer<typeof AgentWaitingOnSchema>;

export const AgentAnomalyKindSchema = z.enum([
  "stalled",
  "done_idle",
  "quota_exhausted",
  "approval_stuck",
]);
export type AgentAnomalyKind = z.infer<typeof AgentAnomalyKindSchema>;

export const AgentAnomalySchema = z.discriminatedUnion("kind", [
  z.strictObject({ kind: z.literal("stalled"), since: IsoTimestampSchema }),
  z.strictObject({ kind: z.literal("done_idle"), since: IsoTimestampSchema }),
  z.strictObject({
    kind: z.literal("quota_exhausted"),
    since: IsoTimestampSchema,
  }),
  z.strictObject({
    kind: z.literal("approval_stuck"),
    since: IsoTimestampSchema,
  }),
]);
export type AgentAnomaly = z.infer<typeof AgentAnomalySchema>;

export const ROLE_KINDS = ["work_group", "side"] as const;
type RoleKind = (typeof ROLE_KINDS)[number];

interface CheckedRole {
  readonly id: string;
  readonly layer: number;
  readonly canSpawnChildren: boolean;
  readonly rootRoleId?: string | undefined;
  readonly kind?: RoleKind | undefined;
  readonly commandSandbox?: boolean | undefined;
}

export function checkSideRole(role: CheckedRole, ctx: z.RefinementCtx): void {
  if (role.kind !== "side") return;
  const hint = 'Roles with kind = "side" need layer = 1 and can_spawn_children = false.';
  if (role.layer !== 1) {
    ctx.addIssue({ code: "custom", path: ["layer"], message: `side role "${role.id}" must be on layer 1`, params: { hint } });
  }
  if (role.canSpawnChildren) {
    ctx.addIssue({ code: "custom", path: ["canSpawnChildren"], message: `side role "${role.id}" cannot spawn children`, params: { hint } });
  }
}

/** The only role allowed to turn on `command_sandbox`, together with the roles derived from it. */
const COMMAND_SANDBOX_ROOT_ROLE_ID = "reviewer";

export function checkCommandSandboxRole(role: CheckedRole, ctx: z.RefinementCtx): void {
  if (role.commandSandbox !== true) return;
  if (role.kind !== "side" && (role.rootRoleId ?? role.id) === COMMAND_SANDBOX_ROOT_ROLE_ID) return;
  ctx.addIssue({
    code: "custom",
    path: ["commandSandbox"],
    message: `role "${role.id}" cannot set command_sandbox`,
    params: { hint: `Only the "${COMMAND_SANDBOX_ROOT_ROLE_ID}" role and roles that extend it can set command_sandbox.` },
  });
}
