import { LOCAL_MACHINE_CODE, type PlainTerminalSummary } from "@orca-board/contract";
import { t, type Locale, type LocalizedText } from "@orca-board/i18n";
import { memo, type KeyboardEvent, type ReactElement } from "react";
import { useIsPhoneViewport } from "../../agents/sidebar/board-viewport.ts";
import { PinToggleButton } from "../../conversation/pin/PinToggleButton.tsx";
import { mergeClassNames } from "../../shared/shell/class-names.ts";
import { resolveTreeRowLabels } from "./role-labels.ts";
import {
  focusEnclosingTreeItem,
  formatSidebarRowAriaLabel,
  formatSidebarRowTitle,
  formatTerminalFamilyLabel,
  formatTerminalLabelSummary,
  SidebarStatusDot,
  TerminalFamilyIcon,
  TerminalLabelTags,
  TreeGuides,
  type TreeGuide,
} from "./TerminalTreeParts.tsx";

export interface PlainTerminalRowProps {
  readonly locale: Locale;
  readonly terminal: PlainTerminalSummary;
  readonly isSidebar: boolean;
  readonly depth?: number;
  readonly guides?: readonly TreeGuide[];
  readonly suppressGroupLabel?: boolean;
  readonly selected: boolean;
  readonly tabIndex?: number;
  readonly onFocusRow?: () => void;
  readonly onKeyDownRow?: (event: KeyboardEvent<HTMLLIElement>) => void;
  readonly onSelect: (terminal: PlainTerminalSummary) => void;
  readonly onTogglePin?: (terminalId: PlainTerminalSummary["id"], nextPinned: boolean) => void;
}

function formatOpenTerminalAriaLabel(
  locale: Locale,
  name: string,
  roleLabel: string | null,
  groupLabel: string | null,
  sameVendorReview: boolean,
): LocalizedText {
  const labels = formatTerminalLabelSummary(locale, roleLabel, groupLabel, sameVendorReview);
  return labels !== null
    ? t(locale, "board.open_terminal_with_labels_aria", { name, labels })
    : t(locale, "board.open_terminal_aria", { name });
}

function PlainTerminalContent(props: {
  readonly locale: Locale;
  readonly terminal: PlainTerminalSummary;
  readonly isPinned: boolean;
  readonly roleLabel: string | null;
  readonly groupLabel: string | null;
  readonly hideRoleTag: boolean;
}): ReactElement {
  const { locale, terminal, isPinned, roleLabel, groupLabel, hideRoleTag } = props;
  return (
    <span className="plain-terminal-content flex w-full min-w-0 items-center gap-1.5">
      <span className="min-w-0 shrink truncate text-agent leading-tight font-medium text-text-primary">
        {t(locale, "board.plain_terminal_name", { name: terminal.name })}
      </span>
      {isPinned ? (
        <span data-pin-icon="true" aria-hidden="true" className="terminal-pin-icon shrink-0 text-accent" />
      ) : null}
      <TerminalLabelTags
        locale={locale}
        roleLabel={roleLabel}
        groupLabel={groupLabel}
        sameVendorReview={terminal.sameVendorReview === true}
        hideRoleTag={hideRoleTag}
      />
      {terminal.command !== null ? (
        <code className="plain-terminal-command min-w-0 shrink truncate rounded-sm bg-bg-raised px-1 font-mono text-caption leading-tight text-text-secondary">
          {t(locale, "board.plain_terminal_command", { command: terminal.command })}
        </code>
      ) : null}
      {terminal.machineCode !== LOCAL_MACHINE_CODE && terminal.machineLabel !== null ? (
        <span
          className={mergeClassNames("machine-tag", terminal.machineReachable === false && "machine-tag--offline")}
          title={terminal.machineReachable === false ? t(locale, "board.machine_unreachable") : undefined}
        >
          {t(locale, "board.machine_label", { label: terminal.machineLabel })}
        </span>
      ) : null}
      {terminal.machineReachable === false ? (
        <span className="machine-unreachable-tag">{t(locale, "board.machine_unreachable")}</span>
      ) : null}
    </span>
  );
}

function resolvePlainTerminalRowDisplay(
  locale: Locale,
  terminal: PlainTerminalSummary,
  isSidebar: boolean,
  suppressGroupLabel: boolean,
) {
  const familyText = formatTerminalFamilyLabel(locale, "plain");
  const rowLabels = resolveTreeRowLabels(
    locale,
    terminal.roleLabel,
    terminal.groupLabel,
    suppressGroupLabel || isSidebar,
    terminal.name,
  );
  const sameVendor = terminal.sameVendorReview === true;
  const rowTitle = formatSidebarRowTitle(locale, familyText, null, rowLabels.roleLabel, rowLabels.groupLabel, sameVendor);
  const ariaLabel = formatSidebarRowAriaLabel(locale, terminal.name, familyText, null, rowLabels.roleLabel, rowLabels.groupLabel, sameVendor);
  return { rowLabels, rowTitle, ariaLabel };
}

function PlainTerminalRowView(props: PlainTerminalRowProps): ReactElement {
  const {
    locale, terminal, isSidebar, depth = 0, guides = [], suppressGroupLabel = false,
    selected, tabIndex = -1, onFocusRow, onKeyDownRow, onSelect, onTogglePin,
  } = props;
  const display = resolvePlainTerminalRowDisplay(locale, terminal, isSidebar, suppressGroupLabel);
  const isPinned = terminal.pinnedAt !== undefined;
  const isPhone = useIsPhoneViewport();
  const rowClassName = mergeClassNames(
    "group relative min-w-0 list-none rounded-lg transition-colors focus-visible:outline-2 focus-visible:-outline-offset-2 focus-visible:outline-accent",
    selected ? "bg-bg-selected" : "bg-transparent hover:bg-bg-hover",
  );
  return (
    <li
      className={rowClassName} role="treeitem" aria-level={depth + 1} aria-selected={selected}
      aria-label={display.ariaLabel} tabIndex={tabIndex} data-terminal-id={terminal.id}
      data-testid={`plain-terminal-row-${terminal.id}`} onFocus={onFocusRow} onKeyDown={onKeyDownRow}
    >
      <div
        className={mergeClassNames("agent-row-container relative flex min-h-(--size-sidebar-row-height) min-w-0 items-stretch", isPinned && "agent-row-container--pinned")}
        title={display.rowTitle}
      >
        {onTogglePin !== undefined && !isPhone ? (
          <span className="row-hover-actions order-last z-10 flex shrink-0 items-center gap-1">
            <PinToggleButton locale={locale} terminalId={terminal.id} displayName={terminal.name} isPinned={isPinned} onTogglePin={onTogglePin} />
          </span>
        ) : null}
        <button
          type="button" tabIndex={-1}
          className="plain-terminal-row flex min-w-0 flex-1 cursor-pointer appearance-none items-stretch border-0 bg-transparent px-2 py-0 text-left font-sans text-text-primary focus-visible:outline-none"
          title={display.rowTitle}
          aria-label={formatOpenTerminalAriaLabel(locale, terminal.name, display.rowLabels.roleLabel, display.rowLabels.groupLabel, terminal.sameVendorReview === true)}
          onClick={(e) => { onFocusRow?.(); focusEnclosingTreeItem(e.currentTarget); onSelect(terminal); }}
        >
          <TreeGuides guides={guides} />
          <span className="mr-1 flex shrink-0 items-start pt-2">
            <SidebarStatusDot locale={locale} kind="seen" name={terminal.name} />
          </span>
          <span className="mr-1.5 flex shrink-0 items-start pt-2">
            <TerminalFamilyIcon family="plain" />
          </span>
          <span className="flex min-w-0 flex-1 items-center py-1">
            <PlainTerminalContent
              locale={locale}
              terminal={terminal}
              isPinned={isPinned}
              roleLabel={display.rowLabels.roleLabel}
              groupLabel={display.rowLabels.groupLabel}
              hideRoleTag={display.rowLabels.hideRoleTag}
            />
          </span>
        </button>
      </div>
    </li>
  );
}

export const PlainTerminalRow = memo(PlainTerminalRowView);
