import type {
  AgentId,
  AgentSummary,
  PlainTerminalSummary,
  TerminalId,
} from "@orca-board/contract";
import { t, type Locale } from "@orca-board/i18n";
import { memo, type ReactElement } from "react";
import { AgentRow } from "../../agents/tree/AgentRow.tsx";
import { PlainTerminalRow } from "../../terminals/tree/PlainTerminalsSection.tsx";
import type { PinnedBoardItem } from "./pinned-items.ts";

interface PinnedSectionProps {
  readonly locale: Locale;
  readonly items: readonly PinnedBoardItem[];
  readonly isSidebar: boolean;
  readonly referenceNowMs: number;
  readonly selectedAgentId: AgentId | null;
  readonly selectedTerminalId: TerminalId | null;
  readonly onSelectAgent: (agent: AgentSummary) => void;
  readonly onMarkReadAgent: (agent: AgentSummary) => void;
  readonly onSelectTerminal: (terminal: PlainTerminalSummary) => void;
  readonly onTogglePin?: (terminalId: TerminalId, nextPinned: boolean) => void;
}

interface PinnedItemRowProps extends Omit<PinnedSectionProps, "items"> {
  readonly item: PinnedBoardItem;
}

function PinnedItemRow(props: PinnedItemRowProps): ReactElement {
  const { item } = props;
  if (item.kind === "agent") {
    return (
      <AgentRow
        locale={props.locale}
        agent={item.agent}
        isSidebar={props.isSidebar}
        pinnedSectionItem
        suppressGroupLabel={props.isSidebar}
        referenceNowMs={props.referenceNowMs}
        isSelected={props.selectedAgentId === item.agent.id}
        onSelectAgent={props.onSelectAgent}
        onMarkReadAgent={props.onMarkReadAgent}
        {...(props.onTogglePin !== undefined ? { onTogglePin: props.onTogglePin } : {})}
      />
    );
  }
  return (
    <PlainTerminalRow
      locale={props.locale}
      terminal={item.terminal}
      isSidebar={props.isSidebar}
      pinnedSectionItem
      suppressGroupLabel={props.isSidebar}
      selected={props.selectedTerminalId === item.terminal.id}
      onSelect={props.onSelectTerminal}
      {...(props.onTogglePin !== undefined ? { onTogglePin: props.onTogglePin } : {})}
    />
  );
}

function PinnedSectionView(props: PinnedSectionProps): ReactElement | null {
  if (props.items.length === 0) {
    return null;
  }
  const title = t(props.locale, "board.pinned_section_title");
  return (
    <section
      className="pinned-section"
      data-testid="pinned-section"
      aria-label={title}
    >
      <div className="pinned-section-header">
        <h2 className="pinned-section-title">{title}</h2>
      </div>
      <div className="project-table-scroll">
        <ul className="agent-list pinned-list">
          {props.items.map((item) => (
            <PinnedItemRow
              key={item.terminalId}
              locale={props.locale}
              item={item}
              isSidebar={props.isSidebar}
              referenceNowMs={props.referenceNowMs}
              selectedAgentId={props.selectedAgentId}
              selectedTerminalId={props.selectedTerminalId}
              onSelectAgent={props.onSelectAgent}
              onMarkReadAgent={props.onMarkReadAgent}
              onSelectTerminal={props.onSelectTerminal}
              {...(props.onTogglePin !== undefined ? { onTogglePin: props.onTogglePin } : {})}
            />
          ))}
        </ul>
      </div>
    </section>
  );
}

export const PinnedSection = memo(PinnedSectionView);
