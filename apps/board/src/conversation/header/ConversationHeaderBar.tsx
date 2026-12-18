import { MAX_AGENT_NAME_LENGTH, type AgentStatus, type AgentSummary, type TerminalId } from "@orca-board/contract";
import { t, type Locale, type LocalizedText } from "@orca-board/i18n";
import { useRef, useState, type ReactElement } from "react";
import { MobileDrawerTrigger } from "../../agents/shell/MobileDrawerTrigger.tsx";
import {
  formatAgentDisplayName,
  formatAgentStatusLabel,
  formatNonWaitingAgentStatusLabel,
  formatProviderLabel,
} from "../../agents/state/labels.ts";
import { mergeClassNames } from "../../shared/shell/class-names.ts";
import {
  StatusDotIcon,
  resolveAgentDotKind,
  resolveTreeRowLabels,
  type SidebarStatusDotKind,
} from "../../terminals/tree/TerminalTreeParts.tsx";
import { ConversationMenu } from "./ConversationMenu.tsx";
import { ConversationRenameDialog } from "./ConversationRenameDialog.tsx";

export interface ViewingPreviousSessionHeaderInfo {
  readonly order: number | null;
}

export interface ConversationHeaderBarProps {
  readonly locale: Locale;
  readonly agent: AgentSummary | null;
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
}

function resolveStatusTextColorClass(status: AgentStatus, isDisconnected: boolean): string {
  if (isDisconnected) return "text-text-muted";
  switch (status) {
    case "working":
      return "text-status-working-fg";
    case "waiting":
      return "text-status-waiting-fg";
    case "new_reply":
      return "text-status-reply-fg";
    case "error":
      return "text-status-error-fg";
    case "idle":
      return "text-status-done-fg";
    case "unreported":
      return "text-status-unreported-fg";
  }
}

function resolveStatusDotColorClass(kind: SidebarStatusDotKind, isDisconnected: boolean): string {
  if (isDisconnected) return "text-text-muted";
  switch (kind) {
    case "waiting":
      return "text-status-waiting-fg";
    case "error":
      return "text-status-error-fg";
    case "working":
      return "text-status-working-fg";
    case "unseen":
      return "text-status-reply-fg";
    case "seen":
      return "text-status-done-fg";
    case "unreported":
      return "text-status-unreported-fg";
  }
}

function resolveVisibleHeaderStatusLabel(locale: Locale, agent: AgentSummary): LocalizedText {
  if (agent.status === "waiting") return t(locale, "board.status_waiting");
  return formatNonWaitingAgentStatusLabel(locale, agent.status);
}

function HeaderBackButton(props: {
  readonly label: LocalizedText;
  readonly onClick: () => void;
}): ReactElement {
  return (
    <button
      type="button"
      data-testid="conversation-subpage-back"
      aria-label={props.label}
      title={props.label}
      onClick={props.onClick}
      className="inline-flex size-(--size-icon-btn) shrink-0 cursor-pointer items-center justify-center rounded-md border border-transparent bg-transparent text-text-secondary hover:border-border-strong hover:bg-bg-raised-hover hover:text-text-primary"
    >
      <svg aria-hidden="true" viewBox="0 0 24 24" fill="none" className="size-5 shrink-0">
        <polyline
          points="15 18 9 12 15 6"
          stroke="currentColor"
          strokeWidth="2"
          strokeLinecap="round"
          strokeLinejoin="round"
        />
      </svg>
    </button>
  );
}

function SubpageSubtitleRow(props: {
  readonly locale: Locale;
  readonly primary: LocalizedText;
  readonly readonlyBadge?: boolean;
}): ReactElement {
  const separator = t(props.locale, "conversation.header_meta_separator");
  return (
    <div
      data-testid="conversation-header-meta"
      className="flex min-w-0 items-center gap-1.5 text-caption leading-tight text-text-muted"
    >
      <span className="min-w-0 truncate">{props.primary}</span>
      {props.readonlyBadge === true ? (
        <>
          <span className="shrink-0">{separator}</span>
          <span className="shrink-0">{t(props.locale, "board.plain_terminal_readonly")}</span>
        </>
      ) : null}
    </div>
  );
}

function ConversationHeaderSubtitle(props: {
  readonly locale: Locale;
  readonly agent: AgentSummary;
  readonly isDisconnected: boolean;
}): ReactElement {
  const { locale, agent, isDisconnected } = props;
  const { roleLabel } = resolveTreeRowLabels(locale, agent.roleLabel, null, true);
  const separator = t(locale, "conversation.header_meta_separator");
  const fullStatusLabel = formatAgentStatusLabel(locale, agent);
  const visibleStatusLabel = resolveVisibleHeaderStatusLabel(locale, agent);
  const dotKind = resolveAgentDotKind(agent.status);
  const dotColorClass = resolveStatusDotColorClass(dotKind, isDisconnected);
  const statusTextColorClass = resolveStatusTextColorClass(agent.status, isDisconnected);

  return (
    <div
      data-testid="conversation-header-meta"
      className="flex min-w-0 items-center gap-1.5 text-caption leading-tight text-text-muted"
    >
      {roleLabel !== null && roleLabel.length > 0 ? (
        <>
          <span className="min-w-0 truncate">{t(locale, "board.terminal_role_tag", { value: roleLabel })}</span>
          <span className="shrink-0">{separator}</span>
        </>
      ) : null}
      <span className="shrink-0">{formatProviderLabel(locale, agent.provider)}</span>
      <span className="shrink-0">{separator}</span>
      <span
        role="group"
        aria-label={fullStatusLabel}
        title={fullStatusLabel}
        className={mergeClassNames("inline-flex shrink-0 items-center gap-1", statusTextColorClass)}
      >
        <span
          aria-hidden="true"
          className={mergeClassNames("inline-flex size-3 shrink-0 items-center justify-center", dotColorClass)}
        >
          <StatusDotIcon kind={dotKind} className="size-3 shrink-0" />
        </span>
        <span>{visibleStatusLabel}</span>
      </span>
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
  const canRename = agent !== null && onRenameAgent !== undefined;
  if (!canRename && open && !saving) setOpen(false);

  const finishSubmit = (): void => {
    submittingRef.current = false;
    setSaving(false);
  };

  const openForAgent = (): void => {
    if (agent === null || onRenameAgent === undefined) return;
    finishSubmit();
    setDraft(agent.customName ?? "");
    setOpen(true);
  };

  const submit = (): void => {
    if (submittingRef.current || agent === null || onRenameAgent === undefined) return;
    submittingRef.current = true;
    setSaving(true);
    const trimmed = draft.trim().slice(0, MAX_AGENT_NAME_LENGTH);
    onRenameAgent(agent, trimmed).then(
      () => {
        finishSubmit();
        setOpen(false);
      },
      finishSubmit,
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

function resolveHeaderChrome(
  props: ConversationHeaderBarProps,
  isDisconnected: boolean,
): ResolvedHeaderChrome {
  const { locale, agent } = props;
  if (props.manualTerminalMode) {
    return {
      surfaceClass: "bg-terminal-bg",
      leftControl: <HeaderBackButton label={t(locale, "conversation.back_to_chat")} onClick={props.onToggleTerminalMode} />,
      subtitle: <SubpageSubtitleRow locale={locale} primary={t(locale, "conversation.menu_terminal_screen")} readonlyBadge />,
      showMenu: false,
    };
  }
  if (props.sessionsOpen === true) {
    return {
      surfaceClass: "bg-bg-page",
      leftControl: (
        <HeaderBackButton
          label={t(locale, "conversation.back_to_chat")}
          onClick={props.onCloseSessions ?? props.onToggleSessions}
        />
      ),
      subtitle: <SubpageSubtitleRow locale={locale} primary={t(locale, "conversation.previous_sessions")} />,
      showMenu: false,
    };
  }
  const viewingPrev = props.viewingPreviousSession ?? null;
  if (viewingPrev !== null) {
    const primary = viewingPrev.order !== null
      ? t(locale, "conversation.session_item_label", { order: viewingPrev.order })
      : t(locale, "conversation.previous_sessions");
    return {
      surfaceClass: "bg-bg-page",
      leftControl: (
        <HeaderBackButton
          label={t(locale, "conversation.back_to_previous_sessions")}
          onClick={props.onBackFromPreviousSession ?? props.onToggleSessions}
        />
      ),
      subtitle: <SubpageSubtitleRow locale={locale} primary={primary} readonlyBadge />,
      showMenu: false,
    };
  }
  return {
    surfaceClass: "bg-bg-page",
    leftControl: <MobileDrawerTrigger locale={locale} />,
    subtitle: agent !== null ? <ConversationHeaderSubtitle locale={locale} agent={agent} isDisconnected={isDisconnected} /> : null,
    showMenu: true,
  };
}

export function ConversationHeaderBar(props: ConversationHeaderBarProps): ReactElement {
  const { locale, agent } = props;
  const menuTriggerRef = useRef<HTMLButtonElement | null>(null);
  const rename = useRenameDialogController(agent, props.onRenameAgent);
  const isDisconnected = props.isDisconnected === true;
  const displayName =
    agent !== null ? formatAgentDisplayName(locale, agent) : t(locale, "board.agent_exited_fallback_name");
  const chrome = resolveHeaderChrome(props, isDisconnected);

  return (
    <header
      className={mergeClassNames(
        "relative z-10 flex w-full max-w-full min-w-0 shrink-0 items-center justify-between gap-2 border-b border-border-subtle px-3 py-1.5",
        chrome.surfaceClass,
      )}
    >
      <div className="flex min-w-0 flex-1 items-center gap-2">
        {chrome.leftControl}
        <div className="flex min-w-0 flex-1 flex-col gap-0.5">
          <h2 className="m-0 min-w-0 truncate text-project leading-tight font-semibold text-text-primary">
            {t(locale, "board.agent_name", { name: displayName })}
          </h2>
          {chrome.subtitle}
        </div>
      </div>
      {chrome.showMenu ? (
        <div className="flex shrink-0 items-center gap-1.5">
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
