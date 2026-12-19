import { z } from "zod";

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

export const WORK_GROUP_ROLE_KINDS = [
  "planner",
  "worker",
  "verifier",
  "auditor",
  "plan_reviewer",
  "diagnostician",
  "panel_reviewer",
  "panel_synthesizer",
] as const;
export const WorkGroupRoleKindSchema = z.enum(WORK_GROUP_ROLE_KINDS);
export type WorkGroupRoleKind = z.infer<typeof WorkGroupRoleKindSchema>;

export const ROLE_KINDS = ["liaison", ...WORK_GROUP_ROLE_KINDS] as const;
export const RoleKindSchema = z.enum(ROLE_KINDS);
export type RoleKind = z.infer<typeof RoleKindSchema>;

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

export const PROJECT_KINDS = ["remote_repo", "local", "other"] as const;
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
