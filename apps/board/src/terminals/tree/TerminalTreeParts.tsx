import type { AgentProvider, AgentStatus, WaitingKind } from "@orca-board/contract";
import { t, type Locale, type LocalizedText } from "@orca-board/i18n";
import type { MouseEvent, ReactElement } from "react";
import { useIsPhoneViewport } from "../../agents/sidebar/board-viewport.ts";
import { mergeClassNames } from "../../shared/shell/class-names.ts";

export type TreeGuide = "pipe" | "tee" | "elbow" | "blank";
export type TerminalFamily = AgentProvider | "plain";
export type SidebarStatusDotKind = "waiting" | "error" | "working" | "unseen" | "seen" | "unreported";

const TREE_GUIDE_CLASS: Readonly<Record<TreeGuide, string>> = {
  pipe: "tree-guide tree-guide--pipe",
  tee: "tree-guide tree-guide--tee",
  elbow: "tree-guide tree-guide--elbow",
  blank: "tree-guide tree-guide--blank",
};

/** Phones indent by 8px a level and draw one plain line per level above the row. */
const PHONE_GUIDE_CLASS = "relative w-2 shrink-0 before:absolute before:inset-y-0 before:left-1/2 before:w-px before:bg-border-strong";

const FAMILY_ICON_CLASS: Readonly<Record<TerminalFamily, string>> = {
  claude_code: "block size-(--size-sidebar-family-icon) shrink-0 text-family-claude",
  agy: "block size-(--size-sidebar-family-icon) shrink-0 text-family-agy",
  codex: "block size-(--size-sidebar-family-icon) shrink-0 text-family-codex",
  other: "block size-(--size-sidebar-family-icon) shrink-0 text-family-other",
  plain: "block size-(--size-sidebar-family-icon) shrink-0 text-family-plain",
};

const STATUS_DOT_CLASS: Readonly<Record<SidebarStatusDotKind, string>> = {
  waiting: "status-dot status-dot--waiting",
  error: "status-dot status-dot--error",
  working: "status-dot status-dot--working",
  unseen: "status-dot status-dot--unseen",
  seen: "status-dot status-dot--seen",
  unreported: "status-dot status-dot--unreported",
};

const STATUS_BADGE_CLASS: Readonly<Record<AgentStatus, string>> = {
  waiting: "status-badge text-status-waiting-fg",
  working: "status-badge text-status-working-fg",
  new_reply: "status-badge text-status-reply-fg",
  error: "status-badge text-status-error-fg",
  idle: "status-badge text-status-idle-fg",
  unreported: "status-badge text-status-unreported-fg",
};

export interface TreeGuidesProps {
  readonly guides: readonly TreeGuide[];
}

export function TreeGuides(props: TreeGuidesProps): ReactElement | null {
  const isPhone = useIsPhoneViewport();
  if (props.guides.length === 0) return null;
  return (
    <span className="tree-guides" aria-hidden="true">
      {props.guides.map((guide, index) => (
        <span key={`slot-${String(index)}-${guide}`} className={isPhone ? PHONE_GUIDE_CLASS : TREE_GUIDE_CLASS[guide]} />
      ))}
    </span>
  );
}

export function focusEnclosingTreeItem(element: HTMLElement): void {
  const treeItem = element.closest('[role="treeitem"]');
  if (treeItem instanceof HTMLElement) treeItem.focus();
}

function formatRoleAndGroupLabelSummary(
  locale: Locale,
  roleLabel: string | null,
  groupLabel: string | null,
): LocalizedText | null {
  if (roleLabel !== null && groupLabel !== null) return t(locale, "board.terminal_role_group_aria", { role: roleLabel, group: groupLabel });
  if (roleLabel !== null) return t(locale, "board.terminal_role_aria", { value: roleLabel });
  return groupLabel !== null ? t(locale, "board.terminal_group_aria", { value: groupLabel }) : null;
}

export function formatTerminalLabelSummary(
  locale: Locale,
  roleLabel: string | null,
  groupLabel: string | null,
  sameVendorReview = false,
): LocalizedText | null {
  const base = formatRoleAndGroupLabelSummary(locale, roleLabel, groupLabel);
  if (!sameVendorReview) return base;
  return base !== null
    ? t(locale, "board.terminal_labels_with_same_vendor_aria", { labels: base })
    : t(locale, "board.terminal_same_vendor_review_tag");
}

export interface TerminalLabelTagsProps {
  readonly locale: Locale;
  readonly roleLabel: string | null;
  readonly groupLabel: string | null;
  readonly sameVendorReview?: boolean;
  readonly full?: boolean;
  readonly hideRoleTag?: boolean;
}

export function TerminalLabelTags(
  props: TerminalLabelTagsProps,
): ReactElement | null {
  const { locale, roleLabel, groupLabel, sameVendorReview = false, full = false, hideRoleTag = false } = props;
  const showRoleTag = roleLabel !== null && !hideRoleTag;
  if (!showRoleTag && groupLabel === null && !sameVendorReview) return null;

  return (
    <>
      {showRoleTag ? (
        <span
          className={mergeClassNames("terminal-label-tag terminal-label-tag--role", full && "terminal-label-tag--full")}
          data-label-key="role"
          title={t(locale, "board.terminal_role_aria", { value: roleLabel })}
          aria-label={t(locale, "board.terminal_role_aria", { value: roleLabel })}
        >
          {full
            ? t(locale, "board.terminal_role_aria", { value: roleLabel })
            : t(locale, "board.terminal_role_tag", { value: roleLabel })}
        </span>
      ) : null}
      {groupLabel !== null ? (
        <span
          className={mergeClassNames("terminal-label-tag terminal-label-tag--group", full && "terminal-label-tag--full")}
          data-label-key="group"
          title={t(locale, "board.terminal_group_aria", { value: groupLabel })}
          aria-label={t(locale, "board.terminal_group_aria", { value: groupLabel })}
        >
          {full
            ? t(locale, "board.terminal_group_aria", { value: groupLabel })
            : t(locale, "board.terminal_group_tag", { value: groupLabel })}
        </span>
      ) : null}
      {sameVendorReview ? (
        <span
          className={mergeClassNames("terminal-label-tag terminal-label-tag--group terminal-label-tag--same-vendor", full && "terminal-label-tag--full")}
          data-label-key="same-vendor-review"
          title={t(locale, "board.terminal_same_vendor_review_aria")}
          aria-label={t(locale, "board.terminal_same_vendor_review_aria")}
        >
          {t(locale, "board.terminal_same_vendor_review_tag")}
        </span>
      ) : null}
    </>
  );
}

export function resolveAgentDotKind(status: AgentStatus): SidebarStatusDotKind {
  switch (status) {
    case "waiting":
      return "waiting";
    case "error":
      return "error";
    case "working":
      return "working";
    case "new_reply":
      return "unseen";
    case "idle":
      return "seen";
    case "unreported":
      return "unreported";
  }
}

export function formatTerminalFamilyLabel(locale: Locale, family: TerminalFamily): LocalizedText {
  switch (family) {
    case "claude_code": return t(locale, "board.provider_claude_code");
    case "agy": return t(locale, "board.provider_agy");
    case "codex": return t(locale, "board.provider_codex");
    case "other": return t(locale, "board.provider_other");
    case "plain": return t(locale, "board.family_plain_terminal");
  }
}

function renderFamilyGlyph(family: TerminalFamily): ReactElement {
  switch (family) {
    case "claude_code":
      return <path d="M8 3.2V12.8M3.85 5.6L12.15 10.4M12.15 5.6L3.85 10.4" fill="none" stroke="currentColor" strokeWidth={1.5} strokeLinecap="round" />;
    case "agy":
      return <path d="M8 3L9.7 6.3L13 8L9.7 9.7L8 13L6.3 9.7L3 8L6.3 6.3Z" fill="none" stroke="currentColor" strokeWidth={1.4} strokeLinejoin="round" />;
    case "codex":
      return <><path d="M8 3.2L12.2 5.6V10.4L8 12.8L3.8 10.4V5.6Z" fill="none" stroke="currentColor" strokeWidth={1.4} strokeLinejoin="round" /><circle cx="8" cy="8" r="1.4" fill="currentColor" /></>;
    case "other":
      return <><rect x="3" y="3.8" width="10" height="8.4" rx="2.2" fill="none" stroke="currentColor" strokeWidth={1.4} /><circle cx="6.2" cy="8" r="1" fill="currentColor" /><circle cx="9.8" cy="8" r="1" fill="currentColor" /></>;
    case "plain":
      return <><rect x="2.5" y="3.5" width="11" height="9" rx="1.8" fill="none" stroke="currentColor" strokeWidth={1.4} /><path d="M5 6.4L7 8L5 9.6M8.2 9.6H10.8" fill="none" stroke="currentColor" strokeWidth={1.4} strokeLinecap="round" strokeLinejoin="round" /></>;
  }
}

export function TerminalFamilyIcon(props: { readonly family: TerminalFamily }): ReactElement {
  return (
    <svg className={FAMILY_ICON_CLASS[props.family]} viewBox="0 0 16 16" aria-hidden="true" focusable="false">
      {renderFamilyGlyph(props.family)}
    </svg>
  );
}

export function formatSidebarRowAriaLabel(
  locale: Locale,
  name: string,
  familyText: LocalizedText,
  statusText: LocalizedText | null,
  roleLabel: string | null,
  groupLabel: string | null,
  sameVendorReview = false,
): LocalizedText {
  const labels = formatTerminalLabelSummary(locale, roleLabel, groupLabel, sameVendorReview);
  if (statusText === null) {
    return labels === null
      ? t(locale, "board.sidebar_plain_row_aria", { name, family: familyText })
      : t(locale, "board.sidebar_plain_row_with_labels_aria", { name, family: familyText, labels });
  }
  return labels === null
    ? t(locale, "board.sidebar_row_aria", { name, family: familyText, status: statusText })
    : t(locale, "board.sidebar_row_with_labels_aria", { name, family: familyText, status: statusText, labels });
}

export function formatSidebarRowTitle(
  locale: Locale,
  family: LocalizedText,
  status: LocalizedText | null,
  role: string | null,
  group: string | null,
  sameVendor = false,
): LocalizedText {
  const summary = formatTerminalLabelSummary(locale, role, group, sameVendor);
  if (status === null) {
    return summary === null ? family : t(locale, "board.sidebar_plain_title_with_labels", { family, labels: summary });
  }
  return summary === null
    ? t(locale, "board.sidebar_title", { family, status })
    : t(locale, "board.sidebar_title_with_labels", { family, status, labels: summary });
}

function renderStatusDotGlyph(kind: SidebarStatusDotKind): ReactElement {
  switch (kind) {
    case "waiting":
      return <path d="M6 1.2L11.2 10.4H0.8L6 1.2ZM5.25 4.2V7.3H6.75V4.2H5.25ZM5.25 8.1V9.5H6.75V8.1H5.25Z" fill="currentColor" fillRule="evenodd" />;
    case "error":
      return <><circle cx="6" cy="6" r="4.4" fill="none" stroke="currentColor" strokeWidth={1.35} /><path d="M4.2 4.2L7.8 7.8M7.8 4.2L4.2 7.8" fill="none" stroke="currentColor" strokeWidth={1.4} strokeLinecap="round" /></>;
    case "working":
      return <path d="M6 1.75A4.25 4.25 0 1 1 1.75 6" fill="none" stroke="currentColor" strokeWidth={1.75} strokeLinecap="round" />;
    case "unseen":
      return <circle cx="6" cy="6" r="4.25" fill="currentColor" />;
    case "seen":
      return <circle cx="6" cy="6" r="4" fill="none" stroke="currentColor" strokeWidth={1.5} />;
    case "unreported":
      return <><path d="M4.15 4.15A1.85 1.85 0 1 1 6.925 5.75Q6 6.25 6 7.25" fill="none" stroke="currentColor" strokeWidth={1.6} strokeLinecap="round" /><circle cx="6" cy="9.8" r="0.9" fill="currentColor" /></>;
  }
}

export interface StatusDotIconProps {
  readonly kind: SidebarStatusDotKind;
  readonly className?: string;
  readonly paused?: boolean;
}

export function StatusDotIcon(props: StatusDotIconProps): ReactElement {
  return (
    <svg
      className={mergeClassNames(
        props.className ?? "block size-(--size-status-dot) shrink-0",
        props.kind === "working" && props.paused !== true && "animate-spin motion-reduce:animate-none",
      )}
      viewBox="0 0 12 12"
      aria-hidden="true"
    >
      {renderStatusDotGlyph(props.kind)}
    </svg>
  );
}

export interface SidebarStatusDotProps {
  readonly locale: Locale;
  readonly kind: SidebarStatusDotKind;
  readonly name: string;
  readonly paused?: boolean;
  readonly onMarkRead?: ((event: MouseEvent<HTMLButtonElement>) => void) | undefined;
}

export function SidebarStatusDot(props: SidebarStatusDotProps): ReactElement {
  if (props.kind === "unseen" && props.onMarkRead !== undefined) {
    return (
      <button
        type="button"
        tabIndex={-1}
        className="status-dot status-dot--unseen status-dot--button pointer-events-auto relative z-10"
        data-status-dot="unseen"
        aria-label={t(props.locale, "board.mark_read_dot_aria", { name: props.name })}
        title={t(props.locale, "board.mark_read_dot_title")}
        onClick={props.onMarkRead}
      >
        <StatusDotIcon kind="unseen" />
      </button>
    );
  }
  return (
    <span className={STATUS_DOT_CLASS[props.kind]} data-status-dot={props.kind} aria-hidden="true">
      <StatusDotIcon kind={props.kind} {...(props.paused === true ? { paused: true } : {})} />
    </span>
  );
}

export interface AgentStatusBadgeProps {
  readonly status: AgentStatus;
  readonly waitingKind: WaitingKind | null;
  readonly label: LocalizedText;
}

/** Status text paired with the same 12px geometric icon used in the sidebar. */
export function AgentStatusBadge(props: AgentStatusBadgeProps): ReactElement {
  const { status, label } = props;
  const dotKind = resolveAgentDotKind(status);
  return (
    <span className={STATUS_BADGE_CLASS[status]}>
      <StatusDotIcon kind={dotKind} />
      <span>{label}</span>
    </span>
  );
}
