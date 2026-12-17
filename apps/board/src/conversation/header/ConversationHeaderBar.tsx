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
import type { BoardApiClientBundle } from "../../shared/api/api-client.ts";
import { mergeClassNames } from "../../shared/shell/class-names.ts";
import {
  StatusDotIcon,
  resolveAgentDotKind,
  resolveTreeRowLabels,
  type SidebarStatusDotKind,
} from "../../terminals/tree/TerminalTreeParts.tsx";
import { InterruptControl } from "../session/InterruptControl.tsx";
import { ConversationMenu } from "./ConversationMenu.tsx";
import { ConversationRenameDialog } from "./ConversationRenameDialog.tsx";

export interface ConversationHeaderBarProps {
  readonly locale: Locale;
  readonly apiBundle: BoardApiClientBundle;
  readonly agent: AgentSummary | null;
  readonly isDisconnected?: boolean;
  readonly sessionSwitchBus: EventTarget;
  readonly manualTerminalMode: boolean;
  readonly onToggleSessions: () => void;
  readonly onToggleTerminalMode: () => void;
  readonly onTogglePin?: (terminalId: TerminalId, nextPinned: boolean) => void;
  readonly onRenameAgent?: (agent: AgentSummary, name: string) => Promise<void>;
  readonly onUnauthorized: () => void;
  readonly onVersionMismatch: () => void;
}

function resolveStatusTextColorClass(status: AgentStatus, isDisconnected: boolean): string {
  if (isDisconnected) return "text-text-muted";
  if (status === "waiting") return "text-status-waiting-fg";
  if (status === "error") return "text-status-error-fg";
  return "text-text-muted";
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
      return "text-status-idle-fg";
    case "unreported":
      return "text-status-unreported-fg";
  }
}

function resolveVisibleHeaderStatusLabel(locale: Locale, agent: AgentSummary): LocalizedText {
  if (agent.status === "waiting") return t(locale, "board.status_waiting");
  return formatNonWaitingAgentStatusLabel(locale, agent.status);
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
        <StatusDotIcon kind={dotKind} className={mergeClassNames("size-3 shrink-0", dotColorClass)} />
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

export function ConversationHeaderBar(props: ConversationHeaderBarProps): ReactElement {
  const { locale, agent } = props;
  const menuTriggerRef = useRef<HTMLButtonElement | null>(null);
  const rename = useRenameDialogController(agent, props.onRenameAgent);
  const isDisconnected = props.isDisconnected === true;
  const displayName =
    agent !== null ? formatAgentDisplayName(locale, agent) : t(locale, "board.agent_exited_fallback_name");

  return (
    <header className="relative z-10 flex w-full max-w-full min-w-0 shrink-0 items-center justify-between gap-2 border-b border-border-subtle bg-bg-page px-3 py-1.5">
      <div className="flex min-w-0 flex-1 items-center gap-2">
        <MobileDrawerTrigger locale={locale} />
        <div className="flex min-w-0 flex-1 flex-col gap-0.5">
          <h2 className="m-0 min-w-0 truncate text-project leading-tight font-semibold text-text-primary">
            {t(locale, "board.agent_name", { name: displayName })}
          </h2>
          {agent !== null ? (
            <ConversationHeaderSubtitle locale={locale} agent={agent} isDisconnected={isDisconnected} />
          ) : null}
        </div>
      </div>
      <div className="flex shrink-0 items-center gap-1.5">
        <InterruptControl
          locale={locale} apiBundle={props.apiBundle} agent={agent} sessionSwitchBus={props.sessionSwitchBus}
          onUnauthorized={props.onUnauthorized} onVersionMismatch={props.onVersionMismatch}
        />
        <ConversationMenu
          ref={menuTriggerRef} locale={locale} agent={agent} manualTerminalMode={props.manualTerminalMode}
          onToggleTerminalMode={props.onToggleTerminalMode} onToggleSessions={props.onToggleSessions}
          {...(props.onTogglePin !== undefined ? { onTogglePin: props.onTogglePin } : {})}
          canRename={rename.canRename} onOpenRename={rename.openForAgent}
        />
      </div>
      <ConversationRenameDialog
        open={rename.open} onOpenChange={rename.setOpen} locale={locale} displayName={displayName}
        draft={rename.draft} saving={rename.saving} finalFocus={() => menuTriggerRef.current}
        onChangeDraft={rename.setDraft} onSubmit={rename.submit}
      />
    </header>
  );
}
