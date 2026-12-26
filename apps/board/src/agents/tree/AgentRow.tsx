import { LOCAL_MACHINE_CODE, isAgentMachineReachable, type AgentAnomaly, type AgentSummary } from "@orca-board/contract";
import { t, type Locale } from "@orca-board/i18n";
import { memo, useId, useRef, type KeyboardEvent, type ReactElement } from "react";
import { RenamableAgentRowBody, useAgentRowRename } from "../../conversation/rename/AgentRowRename.tsx";
import { mergeClassNames } from "../../shared/shell/class-names.ts";
import { formatRelativeActivity } from "../../shared/store/duration.ts";
import {
  resolveAgentDotKind,
  TerminalLabelTags,
  type TreeGuide,
} from "../../terminals/tree/TerminalTreeParts.tsx";
import { useIsPhoneViewport } from "../sidebar/board-viewport.ts";
import {
  resolveAnomalyTone,
  resolveRowWaitingText,
} from "../state/activity-waiting.ts";
import { resolveAgentRowText } from "../state/labels.ts";
import { AnomalyBadge } from "./AgentRowParts.tsx";
import {
  resolveRowActivity,
  usePendingApprovalForAgent,
  type ResolvedRowActivity,
} from "./approval-activity.ts";
import { PhoneAgentRow } from "./PhoneAgentRow.tsx";
import { isAgentWorkingRingSpinning } from "./terminal-tree.ts";

export interface AgentRowProps {
  readonly locale: Locale;
  readonly agent: AgentSummary;
  readonly isSidebar: boolean;
  readonly depth?: number;
  readonly guides?: readonly TreeGuide[];
  readonly suppressGroupLabel?: boolean;
  readonly referenceNowMs: number;
  readonly isSelected: boolean;
  readonly tabIndex?: number;
  readonly onFocusRow?: () => void;
  readonly onKeyDownRow?: (event: KeyboardEvent<HTMLLIElement>) => void;
  readonly onSelectAgent: (agent: AgentSummary) => void;
  readonly onMarkReadAgent: (agent: AgentSummary) => void;
  readonly onRenameAgent?: (agent: AgentSummary, name: string) => Promise<void>;
  readonly onTogglePin?: (terminalId: AgentSummary["terminalId"], nextPinned: boolean) => void;
}

function resolveAgentRowClassName(
  isSelected: boolean,
  isWaiting: boolean,
  anomaly: AgentAnomaly | null,
): string {
  const tone = anomaly !== null ? resolveAnomalyTone(anomaly) : null;
  const surfaceClass = isSelected
    ? "agent-row-item--selected bg-bg-selected"
    : tone === "danger"
      ? "agent-row-item--anomaly bg-danger-bg hover:bg-danger-bg"
      : isWaiting || tone === "waiting"
        ? "agent-row-item--waiting bg-status-waiting-bg hover:bg-bg-hover"
        : "bg-transparent hover:bg-bg-hover";
  return mergeClassNames(
    "agent-row-item group relative min-w-0 list-none rounded-lg transition-colors focus-visible:outline-2 focus-visible:-outline-offset-2 focus-visible:outline-accent",
    surfaceClass,
  );
}

function AgentRowPrimaryLine(props: {
  readonly locale: Locale;
  readonly agent: AgentSummary;
  readonly displayName: string;
  readonly roleLabel: string | null;
  readonly groupLabel: string | null;
  readonly hideRoleTag: boolean;
  readonly hideActivityTime: boolean;
  readonly referenceNowMs: number;
}): ReactElement {
  const { locale, agent, displayName, roleLabel, groupLabel, hideRoleTag, hideActivityTime, referenceNowMs } = props;
  const machineReachable = isAgentMachineReachable(agent);
  const lastActivityIso = agent.lastActivityAt ?? agent.statusSince;
  return (
    <span className="agent-primary-line flex w-full min-w-0 items-center gap-1.5">
      <span className="agent-name-content flex min-w-0 flex-1 items-center gap-1">
        <span className="agent-name-main min-w-0 shrink truncate text-agent leading-tight font-medium text-text-primary">
          {t(locale, "board.agent_name", { name: displayName })}
        </span>
        {agent.pinnedAt !== undefined ? (
          <span data-pin-icon="true" aria-hidden="true" className="terminal-pin-icon shrink-0 text-accent" />
        ) : null}
        <TerminalLabelTags
          locale={locale}
          roleLabel={roleLabel}
          groupLabel={groupLabel}
          sameVendorReview={agent.sameVendorReview === true}
          hideRoleTag={hideRoleTag}
        />
        {agent.machineCode !== LOCAL_MACHINE_CODE && agent.machineLabel !== null ? (
          <span
            className={mergeClassNames("machine-tag", !machineReachable && "machine-tag--offline")}
            title={!machineReachable ? t(locale, "board.machine_unreachable") : undefined}
          >
            {t(locale, "board.machine_label", { label: agent.machineLabel })}
          </span>
        ) : null}
        {!machineReachable ? (
          <span className="machine-unreachable-tag">{t(locale, "board.machine_unreachable")}</span>
        ) : null}
      </span>
      {!hideActivityTime ? (
        <span className="agent-activity-time shrink-0 font-mono text-caption leading-tight whitespace-nowrap text-text-muted tabular-nums">
          {formatRelativeActivity(locale, lastActivityIso, referenceNowMs)}
        </span>
      ) : null}
    </span>
  );
}

function waitingTextColorClass(status: AgentSummary["status"]): string {
  return status === "waiting" ? "text-status-waiting-fg" : "text-text-secondary";
}

function AgentRowSecondaryLine(props: {
  readonly locale: Locale;
  readonly agent: AgentSummary;
  readonly anomaly: AgentAnomaly | null;
  readonly activity: ResolvedRowActivity;
  readonly referenceNowMs: number;
}): ReactElement | null {
  const { locale, agent, anomaly, activity, referenceNowMs } = props;
  const waitingText = resolveRowWaitingText(locale, agent, anomaly, referenceNowMs);
  const isUnreported = agent.status === "unreported";
  if (anomaly === null && waitingText === null && activity.text === null && !isUnreported) return null;
  const badgeNode = anomaly !== null ? <AnomalyBadge locale={locale} agent={agent} anomaly={anomaly} referenceNowMs={referenceNowMs} /> : null;
  const activityNode = activity.text !== null ? (
    <span
      className={mergeClassNames("min-w-0 flex-1 truncate text-caption leading-tight", agent.status === "error" ? "text-status-error-fg" : "text-text-secondary")}
      title={activity.title ?? activity.text}
    >
      {activity.text}
    </span>
  ) : null;
  const inlineWithActivity = badgeNode !== null && waitingText === null && activityNode !== null;
  const showTopRow = !inlineWithActivity && (badgeNode !== null || waitingText !== null);
  return (
    <span className="flex w-full min-w-0 flex-col gap-0.5">
      {showTopRow ? (
        <span className="flex w-full min-w-0 flex-wrap items-center gap-1 leading-none">
          {badgeNode}
          {waitingText !== null ? (
            <span className={mergeClassNames("min-w-0 text-caption leading-tight break-words", waitingTextColorClass(agent.status))} title={waitingText}>
              {waitingText}
            </span>
          ) : null}
        </span>
      ) : null}
      {inlineWithActivity ? <span className="flex w-full min-w-0 items-center gap-1">{badgeNode}{activityNode}</span> : activityNode}
      {isUnreported ? (
        <span className="agent-unreported-hint w-full min-w-0 truncate text-caption leading-tight text-status-waiting-fg">
          {t(locale, "board.unreported_hint")}
        </span>
      ) : null}
    </span>
  );
}

function AgentRowView(props: AgentRowProps): ReactElement {
  const {
    locale, agent, isSidebar, depth = 0, guides = [], suppressGroupLabel = false,
    referenceNowMs, isSelected, tabIndex = -1, onFocusRow, onKeyDownRow,
    onSelectAgent, onMarkReadAgent, onRenameAgent, onTogglePin,
  } = props;
  const isPhone = useIsPhoneViewport();
  const detailId = useId();
  const pendingApproval = usePendingApprovalForAgent(agent.id);
  const text = resolveAgentRowText(locale, agent, isSidebar, suppressGroupLabel);
  const dotKind = resolveAgentDotKind(agent.status);
  const anomaly = agent.anomaly ?? null;
  const activity = resolveRowActivity(locale, agent, pendingApproval);
  const rowRef = useRef<HTMLLIElement | null>(null);
  const rename = useAgentRowRename({
    agent, isSidebar,
    restoreFocus: () => { if (rowRef.current?.contains(document.activeElement) === true) rowRef.current.focus(); },
    // The phone row has no inline name editor, so F2 on an external keyboard must not start one nobody can see.
    ...(onRenameAgent !== undefined && !isPhone ? { onRenameAgent } : {}),
  });
  return (
    <li
      ref={rowRef} className={resolveAgentRowClassName(isSelected, agent.status === "waiting", anomaly)}
      role="treeitem" aria-level={depth + 1} aria-selected={isSelected} aria-label={text.rowAriaLabel}
      aria-describedby={isPhone ? detailId : undefined}
      aria-keyshortcuts={isSidebar && dotKind === "unseen" ? "Space" : undefined}
      tabIndex={tabIndex} data-terminal-id={agent.terminalId}
      data-testid={`agent-row-${agent.id}`} data-agent-status={agent.status}
      data-agent-anomaly={anomaly?.kind}
      onFocus={onFocusRow} onKeyDown={(e) => { rename.handleRowKeyDown(e, onKeyDownRow); }}
    >
      {isPhone ? (
        <PhoneAgentRow
          locale={locale} agent={agent} text={text} guides={guides} anomaly={anomaly} activity={activity}
          referenceNowMs={referenceNowMs} isSelected={isSelected} detailId={detailId}
          onFocusRow={onFocusRow} onSelectAgent={onSelectAgent}
        />
      ) : (
        <RenamableAgentRowBody
          locale={locale} agent={agent} displayName={text.displayName} isSidebar={isSidebar}
          guides={guides} rowTitle={text.rowTitle} openAriaLabel={text.openAriaLabel}
          dotKind={dotKind} dotPaused={!isAgentWorkingRingSpinning(agent)} canRename={onRenameAgent !== undefined} rename={rename}
          onFocusRow={onFocusRow} onSelectAgent={onSelectAgent} onMarkReadAgent={onMarkReadAgent}
          {...(onTogglePin !== undefined ? { onTogglePin } : {})}
          cells={
            <>
              <AgentRowPrimaryLine
                locale={locale} agent={agent} displayName={text.displayName}
                roleLabel={text.rowLabels.roleLabel} groupLabel={text.rowLabels.groupLabel}
                hideRoleTag={text.rowLabels.hideRoleTag}
                hideActivityTime={anomaly?.kind === "stalled"}
                referenceNowMs={referenceNowMs}
              />
              <AgentRowSecondaryLine locale={locale} agent={agent} anomaly={anomaly} activity={activity} referenceNowMs={referenceNowMs} />
            </>
          }
        />
      )}
    </li>
  );
}

export const AgentRow = memo(AgentRowView);
