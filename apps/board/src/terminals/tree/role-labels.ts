import { t, type Locale, type MessageKey } from "@orca-board/i18n";

export type KnownTeamRoleKey = "liaison" | "dispatcher" | "lead" | "worker" | "reviewer" | "verifier";

const DISPLAY_ROLE_MESSAGE_KEYS = {
  liaison: "board.team_role_liaison",
  dispatcher: "board.team_role_dispatcher",
  lead: "board.team_role_lead",
  worker: "board.team_role_worker",
  reviewer: "board.team_role_reviewer",
  verifier: "board.team_role_verifier",
  researcher: "board.team_role_researcher",
  side_reviewer: "board.team_role_side_reviewer",
  prototyper: "board.team_role_prototyper",
} as const satisfies Record<KnownTeamRoleKey, MessageKey> & Partial<Record<string, MessageKey>>;

const DIRECT_TEAM_ROLES = new Set<KnownTeamRoleKey>(["liaison", "dispatcher", "lead", "reviewer", "verifier"]);
const SIDE_ROLES = new Set<string>(["researcher", "side_reviewer", "prototyper"]);
const SIDE_GROUP_LABEL = "side";

export function parseKnownTeamRole(roleLabel: string | null): KnownTeamRoleKey | null {
  if (roleLabel === null) return null;
  if (roleLabel === "liaison" || roleLabel === "dispatcher" || roleLabel === "lead" || roleLabel === "reviewer" || roleLabel === "verifier") {
    return DIRECT_TEAM_ROLES.has(roleLabel) ? roleLabel : null;
  }
  return roleLabel === "worker" || roleLabel === "worker_complex" || roleLabel.startsWith("worker.") ? "worker" : null;
}

export function isSideRole(roleLabel: string | null, groupLabel: string | null): boolean {
  if (roleLabel === "base" || parseKnownTeamRole(roleLabel) !== null) return false;
  if (roleLabel !== null && SIDE_ROLES.has(roleLabel)) return true;
  return groupLabel !== null && groupLabel.trim() === SIDE_GROUP_LABEL;
}

function lookupDisplayRoleMessageKey(roleLabel: string | null) {
  if (roleLabel === null) return null;
  const target = parseKnownTeamRole(roleLabel) ?? roleLabel;
  return Object.entries(DISPLAY_ROLE_MESSAGE_KEYS).find(([key]) => key === target)?.[1] ?? null;
}

/** True when the visible display name already equals or begins with (`<role>：`) the localized or zh-CN role name. */
function hasRoleInName(displayName: string, localizedRole: string | null, zhRole: string | null): boolean {
  const trimmed = displayName.trim();
  const matches = (label: string | null): boolean =>
    label !== null && label.length > 0 && (trimmed === label || trimmed.startsWith(`${label}\uFF1A`));
  return matches(localizedRole) || (zhRole !== localizedRole && matches(zhRole));
}

export interface ResolvedTreeRowLabels {
  readonly roleLabel: string | null;
  readonly groupLabel: string | null;
  readonly hideRoleTag: boolean;
}

export function resolveTreeRowLabels(
  locale: Locale,
  roleLabel: string | null,
  groupLabel: string | null,
  suppressGroupLabel: boolean,
  displayName?: string,
): ResolvedTreeRowLabels {
  const messageKey = lookupDisplayRoleMessageKey(roleLabel);
  const localizedRoleLabel = messageKey !== null ? t(locale, messageKey) : roleLabel;
  const zhRoleLabel = messageKey !== null ? t("zh-CN", messageKey) : roleLabel;
  const hideSideGroup =
    isSideRole(roleLabel, groupLabel) && groupLabel !== null && groupLabel.trim() === SIDE_GROUP_LABEL;
  return {
    roleLabel: localizedRoleLabel,
    groupLabel: suppressGroupLabel || hideSideGroup ? null : groupLabel,
    hideRoleTag: displayName !== undefined && hasRoleInName(displayName, localizedRoleLabel, zhRoleLabel),
  };
}
