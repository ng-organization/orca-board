import { MAX_AGENT_NAME_LENGTH, type AgentSummary } from "@orca-board/contract";
import { t, type Locale, type LocalizedText } from "@orca-board/i18n";
import { useEffect, useRef, useState, type KeyboardEvent, type ReactElement } from "react";
import { mergeClassNames } from "../../shared/shell/class-names.ts";
import {
  SidebarStatusDot, TerminalFamilyIcon, TreeGuides, focusEnclosingTreeItem,
  resolveAgentDotKind, type TreeGuide,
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
    submittingRef.current = false; setSaving(false); setEditing(false); restoreFocus();
  };
  const start = (): void => {
    if (!isSidebar || onRenameAgent === undefined) return;
    setDraft(agent.customName ?? ""); setEditing(true);
  };
  const cancel = (): void => {
    if (!submittingRef.current) { setEditing(false); restoreFocus(); }
  };
  const submit = (): void => {
    if (submittingRef.current || onRenameAgent === undefined) return;
    submittingRef.current = true; setSaving(true);
    onRenameAgent(agent, draft.trim().slice(0, MAX_AGENT_NAME_LENGTH)).then(finishEditing, finishEditing);
  };
  const blur = (): void => { if (!submittingRef.current) setEditing(false); };
  const handleRowKeyDown: AgentRowRenameState["handleRowKeyDown"] = (event, onKeyDownRow) => {
    const startsRename = isSidebar && !editing && onRenameAgent !== undefined;
    if (startsRename && event.key === "F2" && event.target === event.currentTarget) {
      event.preventDefault(); start(); return;
    }
    onKeyDownRow?.(event);
  };
  return { editing, draft, saving, start, changeDraft: setDraft, submit, cancel, blur, handleRowKeyDown };
}

function AgentRenameButton(props: {
  readonly locale: Locale;
  readonly agent: AgentSummary;
  readonly displayName: string;
  readonly onStartRename: () => void;
}): ReactElement {
  return (
    <button
      type="button" tabIndex={-1}
      className="relative inline-flex size-6 shrink-0 cursor-pointer appearance-none items-center justify-center rounded-sm border-0 bg-bg-raised p-0 text-text-secondary hover:bg-bg-raised-hover hover:text-text-primary focus-visible:outline-2 focus-visible:-outline-offset-1 focus-visible:outline-accent"
      data-testid={`agent-rename-${props.agent.id}`}
      aria-label={t(props.locale, "board.rename_agent_aria", { name: props.displayName })}
      title={t(props.locale, "board.rename_agent_title")}
      onClick={(e) => { e.stopPropagation(); props.onStartRename(); }}
    >
      <span className="agent-rename-icon" aria-hidden="true" />
    </button>
  );
}

function AgentRenameEditor(props: {
  readonly locale: Locale;
  readonly agent: AgentSummary;
  readonly displayName: string;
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
    if (el !== null) { el.focus(); el.select(); }
  }, []);
  return (
    <div className="flex min-w-0 flex-1 items-center py-1">
      <input
        ref={inputRef} type="text"
        className="agent-rename-input w-full min-w-0 flex-1 rounded-sm border border-accent-border bg-bg-page px-1.5 py-0.5 font-sans text-agent leading-tight text-text-primary focus:outline-2 focus:outline-offset-0 focus:outline-accent-ring"
        data-testid={`agent-rename-input-${agent.id}`} maxLength={MAX_AGENT_NAME_LENGTH}
        value={props.draft} readOnly={props.saving}
        placeholder={t(locale, "board.rename_input_placeholder")}
        aria-label={t(locale, "board.rename_input_aria", { name: displayName })}
        onClick={(e) => { e.stopPropagation(); }}
        onChange={(e) => { props.onChangeDraft(e.currentTarget.value); }}
        onKeyDown={(e) => {
          e.stopPropagation();
          if (e.nativeEvent.isComposing) return;
          if (e.key === "Enter") { e.preventDefault(); props.onSubmit(); }
          else if (e.key === "Escape") { e.preventDefault(); props.onCancel(); }
        }}
        onBlur={props.onBlur}
      />
    </div>
  );
}

function AgentRowInlineIcons(props: {
  readonly locale: Locale;
  readonly agent: AgentSummary;
  readonly displayName: string;
  readonly guides: readonly TreeGuide[];
  readonly dotKind: ReturnType<typeof resolveAgentDotKind>;
  readonly dotPaused: boolean;
  readonly useUnseenSpacer: boolean;
}): ReactElement {
  return (
    <>
      <TreeGuides guides={props.guides} />
      {props.useUnseenSpacer ? (
        <span className="agent-cell--status-spacer mt-2 mr-1 inline-block size-4 shrink-0 self-start" aria-hidden="true" />
      ) : (
        <span className="mr-1 flex shrink-0 items-start pt-2">
          <SidebarStatusDot locale={props.locale} kind={props.dotKind} name={props.displayName} paused={props.dotPaused} />
        </span>
      )}
      <span className="mr-1.5 flex shrink-0 items-start pt-2">
        <TerminalFamilyIcon family={props.agent.provider} />
      </span>
    </>
  );
}

function UnseenMarkReadOverlay(props: {
  readonly locale: Locale;
  readonly displayName: string;
  readonly guides: readonly TreeGuide[];
  readonly onMarkRead: (element: HTMLElement) => void;
}): ReactElement {
  return (
    <span className="pointer-events-none absolute inset-y-0 left-2 z-10 flex items-start pt-2">
      {props.guides.map((guide, index) => (
        <span key={`dot-offset-${String(index)}-${guide}`} className="tree-guide tree-guide--blank" aria-hidden="true" />
      ))}
      <SidebarStatusDot
        locale={props.locale} kind="unseen" name={props.displayName}
        onMarkRead={(e) => { e.stopPropagation(); props.onMarkRead(e.currentTarget); }}
      />
    </span>
  );
}

function AgentRowTrailingActions(props: {
  readonly locale: Locale;
  readonly agent: AgentSummary;
  readonly displayName: string;
  readonly isSidebar: boolean;
  readonly isEditing: boolean;
  readonly isPinned: boolean;
  readonly canRename: boolean;
  readonly onStartRename: () => void;
  readonly onTogglePin: ((terminalId: AgentSummary["terminalId"], nextPinned: boolean) => void) | undefined;
}): ReactElement | null {
  if (props.isEditing) return null;
  const showRename = props.isSidebar && props.canRename;
  if (!showRename && props.onTogglePin === undefined) return null;
  return (
    <span className="row-hover-actions order-last z-10 flex shrink-0 items-center gap-1">
      {showRename ? (
        <AgentRenameButton locale={props.locale} agent={props.agent} displayName={props.displayName} onStartRename={props.onStartRename} />
      ) : null}
      {props.onTogglePin !== undefined ? (
        <PinToggleButton locale={props.locale} terminalId={props.agent.terminalId} displayName={props.displayName} isPinned={props.isPinned} onTogglePin={props.onTogglePin} />
      ) : null}
    </span>
  );
}

export interface RenamableAgentRowBodyProps {
  readonly locale: Locale;
  readonly agent: AgentSummary;
  readonly displayName: string;
  readonly isSidebar: boolean;
  readonly guides: readonly TreeGuide[];
  readonly rowTitle: LocalizedText | undefined;
  readonly openAriaLabel: LocalizedText;
  readonly dotKind: ReturnType<typeof resolveAgentDotKind>;
  readonly dotPaused?: boolean;
  readonly canRename: boolean;
  readonly rename: AgentRowRenameState;
  readonly onFocusRow: (() => void) | undefined;
  readonly onSelectAgent: (agent: AgentSummary) => void;
  readonly onMarkReadAgent: (agent: AgentSummary) => void;
  readonly onTogglePin?: (terminalId: AgentSummary["terminalId"], nextPinned: boolean) => void;
  readonly cells: ReactElement;
}

export function RenamableAgentRowBody(props: RenamableAgentRowBodyProps): ReactElement {
  const { locale, agent, displayName, isSidebar, dotKind, rename } = props;
  const dotPaused = props.dotPaused === true;
  const isPinned = agent.pinnedAt !== undefined;
  const isEditing = isSidebar && rename.editing;
  const interactiveUnseen = isSidebar && dotKind === "unseen" && !isEditing;
  const focusAndRun = (element: HTMLElement, action: () => void): void => {
    props.onFocusRow?.(); focusEnclosingTreeItem(element); action();
  };
  return (
    <div
      className={mergeClassNames("agent-row-container relative flex min-h-(--size-sidebar-row-height) min-w-0 items-stretch", isPinned && "agent-row-container--pinned")}
      title={props.rowTitle}
    >
      {agent.status === "waiting" ? (
        <span className="pointer-events-none absolute inset-0 rounded-lg" data-testid={`agent-waiting-mark-${agent.id}`} aria-hidden="true" />
      ) : null}
      <AgentRowTrailingActions
        locale={locale} agent={agent} displayName={displayName} isSidebar={isSidebar}
        isEditing={isEditing} isPinned={isPinned} canRename={props.canRename}
        onStartRename={rename.start} onTogglePin={props.onTogglePin}
      />
      {interactiveUnseen ? (
        <UnseenMarkReadOverlay
          locale={locale} displayName={displayName} guides={props.guides}
          onMarkRead={(el) => { focusAndRun(el, () => { props.onMarkReadAgent(agent); }); }}
        />
      ) : null}
      {isEditing ? (
        <div className="flex min-w-0 flex-1 items-stretch px-2">
          <AgentRowInlineIcons locale={locale} agent={agent} displayName={displayName} guides={props.guides} dotKind={dotKind} dotPaused={dotPaused} useUnseenSpacer={false} />
          <AgentRenameEditor
            locale={locale} agent={agent} displayName={displayName} draft={rename.draft} saving={rename.saving}
            onChangeDraft={rename.changeDraft} onSubmit={rename.submit} onCancel={rename.cancel} onBlur={rename.blur}
          />
        </div>
      ) : (
        <button
          type="button" tabIndex={-1}
          className="agent-row agent-row--actionable flex min-w-0 flex-1 cursor-pointer appearance-none items-stretch border-0 bg-transparent px-2 py-0 text-left font-sans text-text-primary focus-visible:outline-none"
          data-testid={`agent-open-${agent.id}`} title={props.rowTitle} aria-label={props.openAriaLabel}
          onClick={(e) => { focusAndRun(e.currentTarget, () => { props.onSelectAgent(agent); }); }}
        >
          <AgentRowInlineIcons locale={locale} agent={agent} displayName={displayName} guides={props.guides} dotKind={dotKind} dotPaused={dotPaused} useUnseenSpacer={interactiveUnseen} />
          <span className="flex min-w-0 flex-1 flex-col justify-center gap-0.5 py-1">
            {props.cells}
          </span>
        </button>
      )}
    </div>
  );
}
