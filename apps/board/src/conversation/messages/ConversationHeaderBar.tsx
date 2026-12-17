import type { AgentSummary } from "@orca-board/contract";
import { t, type Locale } from "@orca-board/i18n";
import type { ReactElement } from "react";
import { MobileDrawerTrigger } from "../../agents/shell/MobileDrawerTrigger.tsx";
import {
  formatAgentDisplayName,
  formatAgentStatusLabel,
  formatProviderLabel,
} from "../../agents/state/labels.ts";
import type { BoardApiClientBundle } from "../../shared/api/api-client.ts";
import { mergeClassNames } from "../../shared/shell/class-names.ts";
import { AgentStatusBadge, TerminalLabelTags } from "../../terminals/tree/TerminalTreeParts.tsx";
import { InterruptControl } from "../session/InterruptControl.tsx";

function ConversationTitleMeta(props: {
  readonly locale: Locale;
  readonly agent: AgentSummary | null;
}): ReactElement {
  const { locale, agent } = props;
  const displayName =
    agent !== null
      ? formatAgentDisplayName(locale, agent)
      : t(locale, "board.agent_exited_fallback_name");
  return (
    <div className="conversation-title-group">
      <h2 className="detail-title">{t(locale, "board.agent_name", { name: displayName })}</h2>
      {agent !== null ? (
        <>
          <TerminalLabelTags
            locale={locale}
            roleLabel={agent.roleLabel}
            groupLabel={agent.groupLabel}
            full
          />
          <span className="conversation-provider-meta">{formatProviderLabel(locale, agent.provider)}</span>
          <AgentStatusBadge
            status={agent.status}
            waitingKind={agent.waitingKind}
            label={formatAgentStatusLabel(locale, agent)}
          />
        </>
      ) : null}
    </div>
  );
}

export interface ConversationHeaderBarProps {
  readonly locale: Locale;
  readonly apiBundle: BoardApiClientBundle;
  readonly agent: AgentSummary | null;
  readonly sessionSwitchBus: EventTarget;
  readonly sessionsOpen: boolean;
  readonly manualTerminalMode: boolean;
  readonly onToggleSessions: () => void;
  readonly onToggleTerminalMode: () => void;
  readonly onUnauthorized: () => void;
  readonly onVersionMismatch: () => void;
}

export function ConversationHeaderBar(props: ConversationHeaderBarProps): ReactElement {
  const { locale, agent } = props;
  return (
    <header className={mergeClassNames("detail-header", "conversation-header")}>
      <div className="detail-header-left">
        <MobileDrawerTrigger locale={locale} />
        <ConversationTitleMeta locale={locale} agent={agent} />
      </div>
      <div className="detail-header-right">
        <button
          type="button"
          className={mergeClassNames("secondary-button", props.sessionsOpen && "secondary-button--active")}
          data-testid="sessions-toggle-button"
          aria-expanded={props.sessionsOpen}
          onClick={props.onToggleSessions}
        >
          {t(locale, "conversation.previous_sessions")}
        </button>
        {agent !== null ? (
          <button
            type="button"
            className="secondary-button"
            data-testid="toggle-terminal-screen-button"
            onClick={props.onToggleTerminalMode}
          >
            {props.manualTerminalMode ? t(locale, "conversation.back_to_chat") : t(locale, "conversation.view_terminal_screen")}
          </button>
        ) : null}
        <InterruptControl
          locale={locale}
          apiBundle={props.apiBundle}
          agent={agent}
          sessionSwitchBus={props.sessionSwitchBus}
          onUnauthorized={props.onUnauthorized}
          onVersionMismatch={props.onVersionMismatch}
        />
      </div>
    </header>
  );
}
