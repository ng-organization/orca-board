import type { PlainTerminalSummary } from "@orca-board/contract";
import { t, type Locale, type LocalizedText } from "@orca-board/i18n";
import { memo, type KeyboardEvent, type ReactElement } from "react";
import {
  focusEnclosingTreeItem,
  formatSidebarRowAriaLabel,
  formatSidebarRowTitle,
  formatTerminalFamilyLabel,
  formatTerminalLabelSummary,
  resolveTreeRowLabels,
  SidebarStatusDot,
  TerminalFamilyIcon,
  TerminalLabelTags,
  TreeGuides,
  type TreeGuide,
} from "./TerminalTreeParts.tsx";
import { PinToggleButton } from "../../conversation/pin/PinToggleButton.tsx";

export interface PlainTerminalRowProps {
  readonly locale: Locale;
  readonly terminal: PlainTerminalSummary;
  readonly isSidebar: boolean;
  readonly pinnedSectionItem?: boolean;
  readonly depth?: number;
  readonly guides?: readonly TreeGuide[];
  readonly inCollapsedRootGroup?: boolean;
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
): LocalizedText {
  const labels = formatTerminalLabelSummary(locale, roleLabel, groupLabel);
  if (labels !== null) {
    return t(locale, "board.open_terminal_with_labels_aria", { name, labels });
  }
  return t(locale, "board.open_terminal_aria", { name });
}

function PlainTerminalMain(props: {
  readonly locale: Locale;
  readonly terminal: PlainTerminalSummary;
  readonly isSidebar: boolean;
  readonly guides: readonly TreeGuide[];
  readonly roleLabel: string | null;
  readonly groupLabel: string | null;
}): ReactElement {
  const { locale, terminal, isSidebar, guides, roleLabel, groupLabel } = props;
  return (
    <span className="plain-terminal-main">
      <TreeGuides guides={guides} />
      {isSidebar ? <TerminalFamilyIcon family="plain" /> : null}
      <span className="plain-terminal-content">
        <span className="plain-terminal-name">
          {t(locale, "board.plain_terminal_name", { name: terminal.name })}
        </span>
        <TerminalLabelTags locale={locale} roleLabel={roleLabel} groupLabel={groupLabel} />
        {terminal.command !== null ? (
          <code className="plain-terminal-command">
            {t(locale, "board.plain_terminal_command", { command: terminal.command })}
          </code>
        ) : null}
        {terminal.machineLabel !== null ? (
          <span
            className={`machine-tag${terminal.machineReachable === false ? " machine-tag--offline" : ""}`}
            title={terminal.machineReachable === false ? t(locale, "board.machine_unreachable") : undefined}
          >
            {t(locale, "board.machine_label", { label: terminal.machineLabel })}
          </span>
        ) : null}
        {terminal.machineReachable === false ? (
          <span className="machine-unreachable-tag">{t(locale, "board.machine_unreachable")}</span>
        ) : null}
      </span>
    </span>
  );
}

function PlainTerminalOverviewMeta(props: {
  readonly titleText: LocalizedText | null;
  readonly readonlyText: LocalizedText;
}): ReactElement {
  return (
    <span className="plain-terminal-meta">
      {props.titleText !== null ? (
        <span className="plain-terminal-title" title={props.titleText}>{props.titleText}</span>
      ) : null}
      <span className="plain-terminal-readonly">{props.readonlyText}</span>
    </span>
  );
}

function PlainTerminalButton(props: {
  readonly locale: Locale;
  readonly terminal: PlainTerminalSummary;
  readonly isSidebar: boolean;
  readonly focusable: boolean;
  readonly selected: boolean;
  readonly guides: readonly TreeGuide[];
  readonly roleLabel: string | null;
  readonly groupLabel: string | null;
  readonly rowTitle: LocalizedText | undefined;
  readonly titleText: LocalizedText | null;
  readonly readonlyText: LocalizedText;
  readonly onClickRow: (element: HTMLElement) => void;
}): ReactElement {
  return (
    <button
      type="button"
      tabIndex={props.focusable ? 0 : -1}
      className={`plain-terminal-row${props.selected && !props.isSidebar ? " plain-terminal-row--selected" : ""}`}
      title={props.rowTitle}
      aria-label={formatOpenTerminalAriaLabel(props.locale, props.terminal.name, props.roleLabel, props.groupLabel)}
      onClick={(event) => { props.onClickRow(event.currentTarget); }}
    >
      <PlainTerminalMain
        locale={props.locale} terminal={props.terminal} isSidebar={props.isSidebar} guides={props.guides}
        roleLabel={props.roleLabel} groupLabel={props.groupLabel}
      />
      {props.isSidebar ? (
        <span className="agent-cell agent-cell--status">
          <SidebarStatusDot locale={props.locale} kind="seen" name={props.terminal.name} />
        </span>
      ) : (
        <PlainTerminalOverviewMeta titleText={props.titleText} readonlyText={props.readonlyText} />
      )}
    </button>
  );
}

function resolvePlainTerminalRowDisplay(
  locale: Locale,
  terminal: PlainTerminalSummary,
  isSidebar: boolean,
  suppressGroupLabel: boolean,
) {
  const titleText =
    terminal.title !== null && terminal.title.length > 0
      ? t(locale, "board.plain_terminal_title", { title: terminal.title })
      : null;
  const readonlyText = t(locale, "board.plain_terminal_readonly");
  const familyText = formatTerminalFamilyLabel(locale, "plain");
  const rowLabels = resolveTreeRowLabels(locale, terminal.roleLabel, terminal.groupLabel, suppressGroupLabel || isSidebar);
  const labelSummary = formatTerminalLabelSummary(locale, rowLabels.roleLabel, rowLabels.groupLabel);
  const rowTitle = isSidebar
    ? formatSidebarRowTitle(locale, familyText, readonlyText, rowLabels.roleLabel, rowLabels.groupLabel)
    : (labelSummary ?? undefined);
  const ariaLabel = isSidebar
    ? formatSidebarRowAriaLabel(locale, terminal.name, familyText, readonlyText, rowLabels.roleLabel, rowLabels.groupLabel)
    : undefined;
  return { titleText, readonlyText, rowLabels, rowTitle, ariaLabel };
}

function PlainTerminalRowView(props: PlainTerminalRowProps): ReactElement {
  const {
    locale, terminal, isSidebar, pinnedSectionItem = false, depth = 0, guides = [],
    inCollapsedRootGroup = false, suppressGroupLabel = false, selected, tabIndex = -1,
    onFocusRow, onKeyDownRow, onSelect, onTogglePin,
  } = props;
  const display = resolvePlainTerminalRowDisplay(locale, terminal, isSidebar, suppressGroupLabel);
  const isPinned = terminal.pinnedAt !== undefined;
  const className = `plain-terminal-item${inCollapsedRootGroup ? " plain-terminal-item--root-collapsed" : ""}${selected ? " plain-terminal-item--selected" : ""}`;
  const container = (
    <div
      className={`agent-row-container${isPinned ? " agent-row-container--pinned" : ""}`}
      title={isSidebar ? display.rowTitle : undefined}
    >
      <PlainTerminalButton
        locale={locale} terminal={terminal} isSidebar={isSidebar} focusable={pinnedSectionItem} selected={selected}
        guides={guides} roleLabel={display.rowLabels.roleLabel} groupLabel={display.rowLabels.groupLabel}
        rowTitle={display.rowTitle} titleText={display.titleText} readonlyText={display.readonlyText}
        onClickRow={(el) => { onFocusRow?.(); if (!pinnedSectionItem) focusEnclosingTreeItem(el); onSelect(terminal); }}
      />
      {onTogglePin !== undefined ? (
        <PinToggleButton
          locale={locale} terminalId={terminal.id} displayName={terminal.name} isPinned={isPinned}
          focusable={pinnedSectionItem} testIdPrefix={pinnedSectionItem ? "pinned-terminal-pin" : "terminal-pin"}
          onTogglePin={onTogglePin}
        />
      ) : null}
    </div>
  );
  if (pinnedSectionItem) {
    return (
      <li className={className} aria-label={display.ariaLabel} data-terminal-id={terminal.id} data-testid={`pinned-terminal-row-${terminal.id}`}>
        {container}
      </li>
    );
  }
  return (
    <li
      className={className} role="treeitem" aria-level={depth + 1} aria-selected={selected}
      aria-label={display.ariaLabel} tabIndex={tabIndex} data-terminal-id={terminal.id}
      data-testid={`plain-terminal-row-${terminal.id}`} onFocus={onFocusRow} onKeyDown={onKeyDownRow}
    >
      {container}
    </li>
  );
}

export const PlainTerminalRow = memo(PlainTerminalRowView);
