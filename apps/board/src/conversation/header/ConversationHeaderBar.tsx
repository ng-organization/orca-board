import {
  LOCAL_MACHINE_CODE,
  MAX_AGENT_NAME_LENGTH,
  type AgentSummary,
  type ConversationTelemetry,
  type GetAgentQuotaOutput,
  type TerminalId,
} from "@orca-board/contract";
import { t, type Locale, type LocalizedText } from "@orca-board/i18n";
import { useEffect, useRef, useState, type ReactElement } from "react";
import { questionFocus } from "../../alerts/question-focus.ts";
import { MobileDrawerTrigger } from "../../agents/shell/MobileDrawerTrigger.tsx";
import {
  formatAgentDisplayName,
  formatProviderLabel,
} from "../../agents/state/labels.ts";
import { mergeClassNames } from "../../shared/shell/class-names.ts";
import { resolveTreeRowLabels } from "../../terminals/tree/role-labels.ts";
import { formatSessionStartedAt } from "../session/SessionSelector.tsx";
import type { AgentQuotaFetchFailure } from "../session/use-agent-quota.ts";
import { ContextUsageControl } from "./ContextUsageControl.tsx";
import { formatReasoningEffortLabel, isLongRoleLabel } from "./context-usage-format.ts";
import { ConversationMenu } from "./ConversationMenu.tsx";
import { ConversationRenameDialog } from "./ConversationRenameDialog.tsx";
import {
  HeaderStatusGroup,
  HeaderWaitingOrAnomalyMeta,
  resolveHeaderWaitingOrAnomaly,
} from "./HeaderWaitingAnomalyMeta.tsx";

export interface ViewingPreviousSessionHeaderInfo {
  readonly order: number | null;
  readonly startedAt?: string | null;
}

export interface ConversationHeaderBarProps {
  readonly locale: Locale;
  readonly agent: AgentSummary | null;
  readonly telemetry?: ConversationTelemetry | null | undefined;
  readonly quota?: GetAgentQuotaOutput | null | undefined;
  readonly quotaFetchFailure?: AgentQuotaFetchFailure | null | undefined;
  readonly referenceNowMs?: number | undefined;
  readonly isDisconnected?: boolean;
  readonly manualTerminalMode: boolean;
  readonly sessionsOpen?: boolean;
  readonly viewingPreviousSession?: ViewingPreviousSessionHeaderInfo | null;
  readonly onToggleSessions: () => void;
  readonly onCloseSessions?: () => void;
  readonly onToggleTerminalMode: () => void;
  readonly onBackFromPreviousSession?: () => void;
  readonly onTogglePin?: (terminalId: TerminalId, nextPinned: boolean) => void;
  readonly onRenameAgent?: (agent: AgentSummary, name: string) => Promise<void>;
  readonly onQuotaDetailsOpen?: () => void;
}

const META_SEP_CLASS = "inline-flex shrink-0 items-center justify-center font-latin leading-none text-tree-guide select-none";
const SUBTITLE_SEP_CLASS = "inline-flex w-3 shrink-0 items-center justify-center font-latin leading-none text-tree-guide select-none lg:w-auto";
const DESKTOP_ONLY_SEP_CLASS = "hidden shrink-0 items-center justify-center font-latin leading-none text-tree-guide select-none lg:inline-flex lg:w-auto";
const SUBTITLE_ITEM_CLASS = "inline-flex max-w-full shrink-0 items-center lg:gap-1.5";
const SUBTITLE_SHRINK_ITEM_CLASS = "inline-flex min-w-0 max-w-full shrink items-center lg:gap-1.5";
const SUBTITLE_LONG_MACHINE_CLASS = "inline-flex min-w-0 max-w-max shrink-0 grow basis-18 items-center lg:gap-1.5";
const SUBTITLE_LONG_ROLE_DESKTOP_CLASS = "lg:max-w-max lg:shrink-0 lg:grow lg:basis-18";
const SUBTITLE_FIRST_CLASS = "pl-3 lg:pl-0";

function HeaderBackButton(props: { readonly label: LocalizedText; readonly onClick: () => void }): ReactElement {
  return (
    <button
      type="button"
      data-testid="conversation-subpage-back"
      aria-label={props.label}
      title={props.label}
      onClick={props.onClick}
      className="inline-flex size-11 shrink-0 cursor-pointer items-center justify-center rounded-md border border-transparent bg-transparent text-text-secondary hover:border-border-strong hover:bg-bg-raised-hover hover:text-text-primary lg:size-(--size-icon-btn)"
    >
      <svg aria-hidden="true" viewBox="0 0 24 24" fill="none" className="size-5 shrink-0">
        <polyline points="15 18 9 12 15 6" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" />
      </svg>
    </button>
  );
}

function SubpageSubtitleRow(props: {
  readonly locale: Locale;
  readonly primary: LocalizedText;
  readonly startedAtText?: string | null;
  readonly readonlyBadge?: boolean;
}): ReactElement {
  const separator = t(props.locale, "conversation.header_meta_separator");
  const hasStartedAt = props.startedAtText !== undefined && props.startedAtText !== null && props.startedAtText.length > 0;
  const keepFull = hasStartedAt || props.readonlyBadge === true;
  return (
    <div
      data-testid="conversation-header-meta"
      className="flex min-w-0 flex-wrap items-center gap-x-1.5 gap-y-0.5 text-caption leading-tight text-text-muted"
    >
      <span className={keepFull ? "shrink-0 whitespace-nowrap" : "min-w-0 truncate"}>{props.primary}</span>
      {hasStartedAt ? (
        <>
          <span className={META_SEP_CLASS}>{separator}</span>
          <span className="shrink-0 whitespace-nowrap tabular-nums">
            {t(props.locale, "conversation.raw_text", { text: props.startedAtText })}
          </span>
        </>
      ) : null}
      {props.readonlyBadge === true ? (
        <>
          <span className={META_SEP_CLASS}>{separator}</span>
          <span className="shrink-0 whitespace-nowrap">{t(props.locale, "board.plain_terminal_readonly")}</span>
        </>
      ) : null}
    </div>
  );
}

function resolveSubtitleParts(
  locale: Locale,
  agent: AgentSummary,
  displayName: string,
  telemetry: ConversationTelemetry | null,
) {
  const { roleLabel, hideRoleTag } = resolveTreeRowLabels(locale, agent.roleLabel, null, true, displayName);
  const role = roleLabel !== null && roleLabel.length > 0 ? roleLabel : null;
  const roleText = role !== null ? t(locale, "board.terminal_role_tag", { value: role }) : null;
  const rawMachineLabel = agent.machineLabel?.trim() ?? "";
  const machineLabel = agent.machineCode !== LOCAL_MACHINE_CODE && rawMachineLabel.length > 0 ? rawMachineLabel : null;
  const rawShortModel = telemetry?.modelShortName?.trim() ?? "";
  const modelShortName = rawShortModel.length > 0 ? rawShortModel : null;
  return {
    role,
    hideRoleTag,
    visibleRoleText: !hideRoleTag ? roleText : null,
    machineLabel,
    modelShortName,
    effort: modelShortName !== null ? (telemetry?.effort ?? null) : null,
  };
}

function SubtitleSegment(props: {
  readonly isFirst: boolean;
  readonly separator: LocalizedText;
  readonly desktopOnlySep?: boolean;
  readonly shrink?: boolean;
  readonly className?: string | undefined;
  readonly children: ReactElement;
}): ReactElement {
  const showSep = !props.isFirst || props.desktopOnlySep === true;
  const sepClass = props.desktopOnlySep === true ? DESKTOP_ONLY_SEP_CLASS : SUBTITLE_SEP_CLASS;
  const baseClass = props.shrink === true ? SUBTITLE_SHRINK_ITEM_CLASS : SUBTITLE_ITEM_CLASS;
  return (
    <span className={mergeClassNames(baseClass, props.className, props.isFirst ? SUBTITLE_FIRST_CLASS : undefined)}>
      {showSep ? <span className={sepClass}>{props.separator}</span> : null}
      {props.children}
    </span>
  );
}

function RoleSubtitleSegment(props: { readonly roleText: LocalizedText; readonly separator: LocalizedText }): ReactElement {
  const isLong = isLongRoleLabel(props.roleText);
  return (
    <SubtitleSegment
      isFirst
      separator={props.separator}
      shrink={isLong}
      className={isLong ? SUBTITLE_LONG_ROLE_DESKTOP_CLASS : undefined}
    >
      <span title={props.roleText} className={isLong ? "meta-role-long truncate" : "shrink-0"}>
        {props.roleText}
      </span>
    </SubtitleSegment>
  );
}

function MachineSubtitleSegment(props: {
  readonly locale: Locale;
  readonly label: string;
  readonly isFirst: boolean;
  readonly separator: LocalizedText;
}): ReactElement {
  const isLong = isLongRoleLabel(props.label);
  const text = t(props.locale, "board.machine_label", { label: props.label });
  return (
    <SubtitleSegment
      isFirst={props.isFirst}
      separator={props.separator}
      className={isLong ? SUBTITLE_LONG_MACHINE_CLASS : undefined}
    >
      <span data-testid="conversation-header-machine" title={text} className={isLong ? "min-w-0 truncate" : "shrink-0"}>
        {text}
      </span>
    </SubtitleSegment>
  );
}

function ConversationHeaderSubtitle(props: {
  readonly locale: Locale; readonly agent: AgentSummary; readonly displayName: string;
  readonly telemetry: ConversationTelemetry | null; readonly isDisconnected: boolean;
  readonly dotPaused: boolean; readonly referenceNowMs: number | undefined;
}): ReactElement {
  const { locale, agent, displayName, telemetry, isDisconnected, dotPaused, referenceNowMs } = props;
  const parts = resolveSubtitleParts(locale, agent, displayName, telemetry);
  const separator = t(locale, "conversation.header_meta_separator");
  const replacementMeta = resolveHeaderWaitingOrAnomaly(locale, agent, agent.anomaly ?? null, isDisconnected, referenceNowMs);
  const hasMobileBeforeMachine = parts.visibleRoleText !== null;
  const hasMobileBeforeModel = hasMobileBeforeMachine || parts.machineLabel !== null;
  const hasMobileBeforeStatus = hasMobileBeforeModel || parts.modelShortName !== null;

  return (
    <div
      data-testid="conversation-header-meta"
      className="min-w-0 max-w-full overflow-x-clip text-compact leading-tight whitespace-nowrap text-text-muted lg:text-caption"
    >
      <div className="-ml-3 flex flex-wrap items-center gap-y-0.5 lg:ml-0 lg:flex-nowrap lg:gap-1.5">
        {parts.role !== null && parts.hideRoleTag ? <span className="sr-only">{t(locale, "board.terminal_role_aria", { value: parts.role })}</span> : null}
        {parts.visibleRoleText !== null ? <RoleSubtitleSegment roleText={parts.visibleRoleText} separator={separator} /> : null}
        {parts.machineLabel !== null ? (
          <MachineSubtitleSegment locale={locale} label={parts.machineLabel} isFirst={!hasMobileBeforeMachine} separator={separator} />
        ) : null}
        <span className="hidden shrink-0 items-center lg:inline-flex lg:gap-1.5">
          {hasMobileBeforeModel ? <span className={SUBTITLE_SEP_CLASS}>{separator}</span> : null}
          <span>{formatProviderLabel(locale, agent.provider)}</span>
        </span>
        {parts.modelShortName !== null ? (
          <SubtitleSegment isFirst={!hasMobileBeforeModel} separator={separator} desktopOnlySep={!hasMobileBeforeModel}>
            <span className="shrink-0 tracking-tight text-text-secondary">{t(locale, "conversation.raw_text", { text: parts.modelShortName })}</span>
          </SubtitleSegment>
        ) : null}
        {parts.effort !== null ? (
          <SubtitleSegment isFirst={false} separator={separator}>
            <span className="shrink-0 text-text-secondary">{formatReasoningEffortLabel(locale, parts.effort)}</span>
          </SubtitleSegment>
        ) : null}
        <SubtitleSegment
          isFirst={!hasMobileBeforeStatus}
          separator={separator}
          desktopOnlySep={!hasMobileBeforeStatus}
          shrink={replacementMeta !== null}
        >
          {replacementMeta !== null ? (
            <HeaderWaitingOrAnomalyMeta meta={replacementMeta} />
          ) : (
            <HeaderStatusGroup locale={locale} agent={agent} isDisconnected={isDisconnected} dotPaused={dotPaused} />
          )}
        </SubtitleSegment>
      </div>
    </div>
  );
}

function useRenameDialogController(
  agent: AgentSummary | null,
  onRenameAgent: ((agent: AgentSummary, name: string) => Promise<void>) | undefined,
) {
  const [open, setOpen] = useState<boolean>(false);
  const [draft, setDraft] = useState<string>("");
  const [saving, setSaving] = useState<boolean>(false);
  const submittingRef = useRef<boolean>(false);
  const submitSeqRef = useRef<number>(0);
  useEffect(() => questionFocus.subscribeCloseOverlays(() => {
    submitSeqRef.current += 1;
    submittingRef.current = false;
    setSaving(false);
    setOpen(false);
    setDraft("");
  }), []);
  const canRename = agent !== null && onRenameAgent !== undefined;
  if (!canRename && open && !saving) setOpen(false);

  const finishSubmit = (): void => { submittingRef.current = false; setSaving(false); };
  const openForAgent = (): void => {
    if (agent === null || onRenameAgent === undefined) return;
    finishSubmit(); setDraft(agent.customName ?? ""); setOpen(true);
  };
  const submit = (): void => {
    if (submittingRef.current || agent === null || onRenameAgent === undefined) return;
    submitSeqRef.current += 1;
    const seq = submitSeqRef.current;
    submittingRef.current = true; setSaving(true);
    const trimmed = draft.trim().slice(0, MAX_AGENT_NAME_LENGTH);
    const onRejected = (): void => { if (submitSeqRef.current === seq) finishSubmit(); };
    onRenameAgent(agent, trimmed).then(
      () => { if (submitSeqRef.current === seq) { finishSubmit(); setOpen(false); } },
      onRejected,
    );
  };
  return { open, draft, saving, canRename, openForAgent, setOpen, setDraft, submit };
}

interface ResolvedHeaderChrome {
  readonly surfaceClass: string;
  readonly leftControl: ReactElement;
  readonly subtitle: ReactElement | null;
  readonly showMenu: boolean;
}

function resolveHeaderChrome(props: ConversationHeaderBarProps, displayName: string, isDisconnected: boolean): ResolvedHeaderChrome {
  const { locale, agent } = props;
  if (props.manualTerminalMode) {
    return {
      surfaceClass: "bg-terminal-bg",
      leftControl: <HeaderBackButton label={t(locale, "conversation.back_to_chat")} onClick={props.onToggleTerminalMode} />,
      subtitle: <SubpageSubtitleRow locale={locale} primary={t(locale, "conversation.menu_terminal_screen")} />,
      showMenu: false,
    };
  }
  if (props.sessionsOpen === true) {
    return {
      surfaceClass: "bg-bg-page",
      leftControl: <HeaderBackButton label={t(locale, "conversation.back_to_chat")} onClick={props.onCloseSessions ?? props.onToggleSessions} />,
      subtitle: <SubpageSubtitleRow locale={locale} primary={t(locale, "conversation.previous_sessions")} />,
      showMenu: false,
    };
  }
  const viewingPrev = props.viewingPreviousSession ?? null;
  if (viewingPrev !== null) {
    const primary = viewingPrev.order !== null
      ? t(locale, "conversation.session_item_label", { order: viewingPrev.order })
      : t(locale, "conversation.previous_sessions");
    const startedAtText = viewingPrev.startedAt !== null && viewingPrev.startedAt !== undefined
      ? formatSessionStartedAt(locale, viewingPrev.startedAt)
      : null;
    return {
      surfaceClass: "bg-bg-page",
      leftControl: <HeaderBackButton label={t(locale, "conversation.back_to_previous_sessions")} onClick={props.onBackFromPreviousSession ?? props.onToggleSessions} />,
      subtitle: <SubpageSubtitleRow locale={locale} primary={primary} startedAtText={startedAtText} readonlyBadge />,
      showMenu: false,
    };
  }
  const anomaly = agent?.anomaly ?? null;
  return {
    surfaceClass: "bg-bg-page",
    leftControl: <MobileDrawerTrigger locale={locale} />,
    subtitle: agent !== null
      ? (
        <ConversationHeaderSubtitle
          locale={locale} agent={agent} displayName={displayName}
          telemetry={props.telemetry ?? null} isDisconnected={isDisconnected}
          dotPaused={anomaly !== null} referenceNowMs={props.referenceNowMs}
        />
      )
      : null,
    showMenu: true,
  };
}

export function ConversationHeaderBar(props: ConversationHeaderBarProps): ReactElement {
  const { locale, agent } = props;
  const menuTriggerRef = useRef<HTMLButtonElement | null>(null);
  const rename = useRenameDialogController(agent, props.onRenameAgent);
  const isDisconnected = props.isDisconnected === true;
  const displayName = agent !== null ? formatAgentDisplayName(locale, agent) : t(locale, "board.agent_exited_fallback_name");
  const chrome = resolveHeaderChrome(props, displayName, isDisconnected);

  return (
    <header
      className={mergeClassNames(
        "relative z-10 flex w-full max-w-full min-w-0 shrink-0 items-center justify-between gap-1 border-b border-border-subtle px-1.5 py-1.5 lg:gap-2 lg:px-4",
        chrome.surfaceClass,
      )}
    >
      <div className="flex min-w-0 flex-1 items-center gap-1 lg:gap-2">
        {chrome.leftControl}
        <div className="flex min-w-0 flex-1 flex-col gap-0.5">
          <h2
            title={t(locale, "board.agent_name", { name: displayName })}
            className="m-0 min-w-0 truncate text-project leading-tight font-semibold text-text-primary"
          >
            {t(locale, "board.agent_name", { name: displayName })}
          </h2>
          {chrome.subtitle}
        </div>
      </div>
      {chrome.showMenu ? (
        <div className="flex shrink-0 items-center gap-0.5 lg:gap-1.5">
          {agent !== null ? (
            <ContextUsageControl
              agentKey={agent.id} locale={locale} provider={agent.provider}
              telemetry={props.telemetry ?? null} quota={props.quota ?? null} quotaFetchFailure={props.quotaFetchFailure}
              referenceNowMs={props.referenceNowMs ?? 0}
              {...(props.onQuotaDetailsOpen !== undefined ? { onDetailsOpen: props.onQuotaDetailsOpen } : {})}
            />
          ) : null}
          <ConversationMenu
            ref={menuTriggerRef} locale={locale} agent={agent}
            onToggleTerminalMode={props.onToggleTerminalMode} onToggleSessions={props.onToggleSessions}
            {...(props.onTogglePin !== undefined ? { onTogglePin: props.onTogglePin } : {})}
            canRename={rename.canRename} onOpenRename={rename.openForAgent}
          />
        </div>
      ) : null}
      <ConversationRenameDialog
        open={rename.open} onOpenChange={rename.setOpen} locale={locale} displayName={displayName}
        draft={rename.draft} saving={rename.saving} finalFocus={() => menuTriggerRef.current}
        onChangeDraft={rename.setDraft} onSubmit={rename.submit}
      />
    </header>
  );
}
