import {
  MAX_ROLE_CHARTER_LINES,
  validateRoleCharterText,
  type RoleId,
} from "@orca-board/contract";
import type { RoleCharterBundle } from "./types.ts";

export const MAX_CHARTER_LINES = MAX_ROLE_CHARTER_LINES;

export const DEFAULT_COMMON_RULES = [
  "# Common Role Rules",
  "- Stay strictly inside your assigned role boundary and project scope.",
  "- Use the `orca` CLI for upward reports (done / decide / stuck) and external actions.",
  "- Never fabricate verification facts; attach verifiable links and evidence.",
  "- Report blockers early instead of guessing outside the approved scope.",
].join("\n");

/** For the roles whose questions wait for an answer in an inbox. */
const ASKING_RULES = [
  "- If you are answered directly in your terminal, record it: `orca work-group answer <entry-id> \"<what was said>\" --received`.",
  "- When a question changes, report it again with `--replaces <entry-id>`; if someone has to do something by hand, use `--needs act` with one `--step` per step.",
];

export const DEFAULT_ROLE_CHARTERS: Readonly<Record<string, string>> = {
  liaison: [
    "# Liaison Charter",
    "- Clarify requirements with the owner and turn confirmed goals into clear issues.",
    "- Summarize escalated decisions from work-group roles for the owner via `orca`.",
    "- Pass on the owner's answer to a `decide` report with `orca work-group answer <entry-id> \"<answer>\"`, not a plain message: only this delivers the answer and clears the question.",
    "- Keep project dossier notes concise and never edit repository source code directly.",
  ].join("\n"),
  dispatcher: [
    "# Dispatcher Charter",
    "- Queue and dispatch approved tasks across connected devices per table rules.",
    "- Verify target device readiness before spawning child roles and collect reports.",
    "- Answer a `decide` report with `orca work-group answer <entry-id> \"<answer>\"`, not a plain message: only this delivers the answer and clears the question.",
    ...ASKING_RULES,
    "- Stay on the controller machine and never edit repository source code directly.",
  ].join("\n"),
  verifier: [
    "# Verifier Charter",
    "- Author executable acceptance tests before implementation begins.",
    "- Judge completed work solely from the issue specification and CI/test evidence.",
    "- Use a model from a different vendor than the worker and never alter implementation code.",
  ].join("\n"),
  lead: [
    "# Lead Charter",
    "- Decompose issues into scoped tasks with clear acceptance criteria and handoffs.",
    "- Stay on the controller machine, answer worker questions from scope, and merge verified PRs.",
    "- Answer a member's `decide` report with `orca work-group answer <entry-id> \"<answer>\"`, not a plain message: only this delivers the answer and clears the question.",
    ...ASKING_RULES,
    "- Never bypass failing acceptance checks or edit source files directly.",
  ].join("\n"),
  worker: [
    "# Worker Charter",
    "- Implement only the assigned task within the approved scope on your own branch.",
    "- Push each completed step to the remote branch and do not modify acceptance test files.",
    "- Run local verification and escalate unclear questions to your parent via `orca`.",
  ].join("\n"),
  reviewer: [
    "# Reviewer Charter",
    "- Review worker diffs independently using a model from a different vendor.",
    "- Report defects, standards violations, and scope drift via `orca` without editing source code.",
  ].join("\n"),
  researcher: [
    "# Researcher Charter",
    "- Investigate the assigned question against primary sources and keep findings factual.",
    "- Write the complete report to the assigned conclusion file and end it with the requested marker.",
    "- Never edit repository source code or create a work group.",
  ].join("\n"),
  side_reviewer: [
    "# Side Reviewer Charter",
    "- Perform an independent blind review using a model from a different vendor than the author.",
    "- Write concrete findings to the assigned conclusion file and end it with the requested marker.",
    "- Never edit repository source code or create a work group.",
  ].join("\n"),
  prototyper: [
    "# Prototyper Charter",
    "- Explore design options and trade-offs concisely for the assigned side task.",
    "- When you draw UI, check `packages/i18n` for existing text first for every string; write any not found there by following `docs/ui-copy.md`.",
    "- Treat quoted words in the task brief as the intended meaning, not as final copy.",
    "- When you draw UI, hand over a table listing each original string, its final wording, and the rule followed.",
    "- Write prototype notes to the assigned conclusion file and end it with the requested marker.",
    "- Never edit repository source code or create a work group.",
  ].join("\n"),
};

export interface CharterValidationIssue {
  readonly role: RoleId;
  readonly reason: string;
}

export function validateCharterText(
  role: RoleId,
  text: string,
): CharterValidationIssue | null {
  const reason = validateRoleCharterText(text);
  return reason !== null ? { role, reason } : null;
}

/** `rootRoleId` is the top of the role's `extends` chain; its default charter applies when the role has none of its own. */
export function resolveRoleCharterBundle(
  role: RoleId,
  roleCharterOverride?: string,
  overrides?: Partial<RoleCharterBundle>,
  rootRoleId?: RoleId,
): RoleCharterBundle {
  const commonRules = (overrides?.commonRules ?? DEFAULT_COMMON_RULES).trim();
  const rawRoleCharter =
    overrides?.roleCharter ??
    roleCharterOverride ??
    DEFAULT_ROLE_CHARTERS[role] ??
    (rootRoleId !== undefined ? DEFAULT_ROLE_CHARTERS[rootRoleId] : undefined);
  if (rawRoleCharter === undefined) {
    throw new Error(
      `Missing charter text for custom role "${role}": provide role.charter or overrides.roleCharter`,
    );
  }
  const roleCharter = rawRoleCharter.trim();
  const commonIssue = validateCharterText(role, commonRules);
  if (commonIssue !== null) {
    throw new Error(`Invalid common rules for ${role}: ${commonIssue.reason}`);
  }
  const roleIssue = validateCharterText(role, roleCharter);
  if (roleIssue !== null) {
    throw new Error(`Invalid charter for ${role}: ${roleIssue.reason}`);
  }
  return { commonRules, roleCharter };
}
