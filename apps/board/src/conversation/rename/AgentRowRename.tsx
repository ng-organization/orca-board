import { MAX_AGENT_NAME_LENGTH, type AgentSummary } from "@orca-board/contract";
import { t, type Locale, type LocalizedText } from "@orca-board/i18n";
import {
  useEffect,
  useRef,
  useState,
  type KeyboardEvent,
  type ReactElement,
} from "react";
import {
  SidebarStatusDot,
  TerminalFamilyIcon,
  TreeGuides,
  focusEnclosingTreeItem,
  resolveAgentDotKind,
  type TreeGuide,
} from "../../terminals/tree/TerminalTreeParts.tsx";
import { PinToggleButton } from "../pin/PinToggleButton.tsx";

export interface AgentRowRenameState {
  readonly editing: boolean;
  readonly draft: string;
  readonly saving: boolean;
  readonly start: () => void;
  readonly changeDraft: (value: string) => void;
  readonly submit: () => void;
  readonly cancel: () => void;
  readonly blur: () => void;
  /** F2 on the row itself starts renaming; every other key goes on to the tree. */
  readonly handleRowKeyDown: (
    event: KeyboardEvent<HTMLLIElement>,
    onKeyDownRow: ((event: KeyboardEvent<HTMLLIElement>) => void) | undefined,
  ) => void;
}

export function useAgentRowRename(params: {
  readonly agent: AgentSummary;
  readonly isSidebar: boolean;
  readonly restoreFocus: () => void;
  readonly onRenameAgent?: (agent: AgentSummary, name: string) => Promise<void>;
}): AgentRowRenameState {
  const { agent, isSidebar, restoreFocus, onRenameAgent } = params;
  const [editing, setEditing] = useState(false);
  const [draft, setDraft] = useState("");
  const [saving, setSaving] = useState(false);
  const submittingRef = useRef(false);

  const finishEditing = (): void => {
    submittingRef.current = false;
    setSaving(false);
    setEditing(false);
    restoreFocus();
  };

  const start = (): void => {
    if (!isSidebar || onRenameAgent === undefined) return;
    setDraft(agent.customName ?? "");
    setEditing(true);
  };

  const cancel = (): void => {
    if (submittingRef.current) return;
    setEditing(false);
    restoreFocus();
  };

  const submit = (): void => {
    if (submittingRef.current || onRenameAgent === undefined) return;
    submittingRef.current = true;
    setSaving(true);
    onRenameAgent(agent, draft.trim().slice(0, MAX_AGENT_NAME_LENGTH)).then(
      finishEditing,
      finishEditing,
    );
  };

  const blur = (): void => {
    if (!submittingRef.current) setEditing(false);
  };

  const handleRowKeyDown: AgentRowRenameState["handleRowKeyDown"] = (event, onKeyDownRow) => {
    const startsRename = isSidebar && !editing && onRenameAgent !== undefined;
    if (startsRename && event.key === "F2" && event.target === event.currentTarget) {
      event.preventDefault();
      start();
      return;
    }
    onKeyDownRow?.(event);
  };

  return {
    editing, draft, saving, start, changeDraft: setDraft, submit, cancel, blur, handleRowKeyDown,
  };
}

function AgentRenameButton(props: {
  readonly locale: Locale;
  readonly agent: AgentSummary;
  readonly displayName: string;
  readonly onStartRename: () => void;
}): ReactElement {
  return (
    <button
      type="button"
      tabIndex={-1}
      className="agent-rename-button"
      data-testid={`agent-rename-${props.agent.id}`}
      aria-label={t(props.locale, "board.rename_agent_aria", { name: props.displayName })}
      title={t(props.locale, "board.rename_agent_title")}
      onClick={(e) => {
        e.stopPropagation();
        props.onStartRename();
      }}
    >
      {/* Drawn in CSS: the only picture ahead of a row's name is its family icon. */}
      <span className="agent-rename-icon" aria-hidden="true" />
    </button>
  );
}

function AgentRenameEditor(props: {
  readonly locale: Locale;
  readonly agent: AgentSummary;
  readonly displayName: string;
  readonly guides: readonly TreeGuide[];
  readonly dotKind: ReturnType<typeof resolveAgentDotKind>;
  readonly draft: string;
  readonly saving: boolean;
  readonly onChangeDraft: (value: string) => void;
  readonly onSubmit: () => void;
  readonly onCancel: () => void;
  readonly onBlur: () => void;
}): ReactElement {
  const { locale, agent, displayName } = props;
  const inputRef = useRef<HTMLInputElement | null>(null);

  useEffect(() => {
    const el = inputRef.current;
    if (el === null) return;
    el.focus();
    el.select();
  }, []);

  return (
    <div className="agent-row agent-row--editing">
      <span className="agent-cell agent-cell--name">
        <TreeGuides guides={props.guides} />
        <TerminalFamilyIcon family={agent.provider} />
        <input
          ref={inputRef} type="text" className="agent-rename-input"
          data-testid={`agent-rename-input-${agent.id}`} maxLength={MAX_AGENT_NAME_LENGTH}
          value={props.draft} readOnly={props.saving}
          placeholder={t(locale, "board.rename_input_placeholder")}
          aria-label={t(locale, "board.rename_input_aria", { name: displayName })}
          onClick={(e) => { e.stopPropagation(); }}
          onChange={(e) => { props.onChangeDraft(e.currentTarget.value); }}
          onKeyDown={(e) => {
            e.stopPropagation();
            // Enter and Escape during composition accept or drop the candidate, not the name.
            if (e.nativeEvent.isComposing) return;
            if (e.key === "Enter") { e.preventDefault(); props.onSubmit(); }
            else if (e.key === "Escape") { e.preventDefault(); props.onCancel(); }
          }}
          onBlur={props.onBlur}
        />
      </span>
      <span className="agent-cell agent-cell--status">
        {props.dotKind === "unseen" ? (
          <span className="agent-cell--status-spacer" aria-hidden="true" />
        ) : (
          <SidebarStatusDot locale={locale} kind={props.dotKind} name={displayName} />
        )}
      </span>
    </div>
  );
}

function AgentRowTrailingActions(props: {
  readonly locale: Locale;
  readonly agent: AgentSummary;
  readonly displayName: string;
  readonly isSidebar: boolean;
  readonly isEditing: boolean;
  readonly isPinned: boolean;
  readonly pinnedSectionItem: boolean;
  readonly dotKind: ReturnType<typeof resolveAgentDotKind>;
  readonly onMarkRead: (element: HTMLElement) => void;
  readonly onTogglePin: ((terminalId: AgentSummary["terminalId"], nextPinned: boolean) => void) | undefined;
}): ReactElement {
  return (
    <>
      {!props.isEditing && props.onTogglePin !== undefined ? (
        <PinToggleButton
          locale={props.locale} terminalId={props.agent.terminalId} displayName={props.displayName}
          isPinned={props.isPinned} focusable={props.pinnedSectionItem}
          testIdPrefix={props.pinnedSectionItem ? "pinned-terminal-pin" : "terminal-pin"}
          onTogglePin={props.onTogglePin}
        />
      ) : null}
      {props.isSidebar && props.dotKind === "unseen" ? (
        <SidebarStatusDot
          locale={props.locale} kind="unseen" name={props.displayName}
          onMarkRead={(e) => { e.stopPropagation(); props.onMarkRead(e.currentTarget); }}
        />
      ) : null}
    </>
  );
}

interface RenamableAgentRowBodyProps {
  readonly locale: Locale; readonly agent: AgentSummary; readonly displayName: string;
  readonly isSidebar: boolean; readonly pinnedSectionItem?: boolean; readonly guides: readonly TreeGuide[];
  readonly rowTitle: LocalizedText | undefined; readonly openAriaLabel: LocalizedText;
  readonly dotKind: ReturnType<typeof resolveAgentDotKind>; readonly canRename: boolean;
  readonly rename: AgentRowRenameState; readonly onFocusRow: (() => void) | undefined;
  readonly onSelectAgent: (agent: AgentSummary) => void; readonly onMarkReadAgent: (agent: AgentSummary) => void;
  readonly onTogglePin?: (terminalId: AgentSummary["terminalId"], nextPinned: boolean) => void;
  readonly cells: ReactElement;
}

/** The inside of a conversation row: its cells as a button, or the name editor in their place. */
export function RenamableAgentRowBody(props: RenamableAgentRowBodyProps): ReactElement {
  const { locale, agent, displayName, isSidebar, pinnedSectionItem = false, dotKind, rename } = props;
  const isPinned = agent.pinnedAt !== undefined;
  const isEditing = isSidebar && rename.editing;
  const openTestId = pinnedSectionItem ? `pinned-agent-open-${agent.id}` : `agent-open-${agent.id}`;
  const stripeTestId = pinnedSectionItem ? `pinned-agent-waiting-mark-${agent.id}` : `agent-waiting-mark-${agent.id}`;
  const focusAndRun = (element: HTMLElement, action: () => void): void => {
    props.onFocusRow?.(); if (!pinnedSectionItem) focusEnclosingTreeItem(element); action();
  };
  return (
    <div className={`agent-row-container${isPinned ? " agent-row-container--pinned" : ""}`} title={isSidebar ? props.rowTitle : undefined}>
      {!isSidebar && agent.status === "waiting" ? (
        <span className="agent-waiting-mark agent-waiting-mark--stripe" data-testid={stripeTestId} aria-hidden="true" />
      ) : null}
      {isSidebar && !isEditing && props.canRename ? (
        <AgentRenameButton locale={locale} agent={agent} displayName={displayName} onStartRename={rename.start} />
      ) : null}
      {isEditing ? (
        <AgentRenameEditor
          locale={locale} agent={agent} displayName={displayName} guides={props.guides} dotKind={dotKind}
          draft={rename.draft} saving={rename.saving}
          onChangeDraft={rename.changeDraft} onSubmit={rename.submit} onCancel={rename.cancel} onBlur={rename.blur}
        />
      ) : (
        <button
          type="button" tabIndex={pinnedSectionItem ? 0 : -1} className="agent-row agent-row--actionable"
          data-testid={openTestId} title={props.rowTitle} aria-label={props.openAriaLabel}
          onClick={(e) => { focusAndRun(e.currentTarget, () => { props.onSelectAgent(agent); }); }}
        >
          {props.cells}
        </button>
      )}
      <AgentRowTrailingActions
        locale={locale} agent={agent} displayName={displayName} isSidebar={isSidebar}
        isEditing={isEditing} isPinned={isPinned} pinnedSectionItem={pinnedSectionItem}
        dotKind={dotKind} onTogglePin={props.onTogglePin}
        onMarkRead={(el) => { focusAndRun(el, () => { props.onMarkReadAgent(agent); }); }}
      />
    </div>
  );
}
