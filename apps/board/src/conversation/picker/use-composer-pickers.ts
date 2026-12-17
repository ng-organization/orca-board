import type { AgentId, AgentSummary } from "@orca-board/contract";
import { useCallback, useState } from "react";
import type { BoardApiClientBundle } from "../../shared/api/api-client.ts";
import type { ComposerComboboxBinding } from "./composer-picker-shared.ts";
import {
  useFileMentionPicker,
  type FileMentionPickerState,
} from "./use-file-mention-picker.ts";
import {
  useSlashCommandPicker,
  type SlashCommandPickerState,
} from "./use-slash-command-picker.ts";

export interface UseComposerPickersParams {
  readonly apiBundle: BoardApiClientBundle;
  readonly agent: AgentSummary | null;
  readonly isLocked: boolean;
  readonly sending: boolean;
  readonly text: string;
  readonly setText: (nextText: string) => void;
  readonly isComposingRef: React.RefObject<boolean>;
  readonly pendingCursorRef: React.RefObject<number | null>;
  readonly onUnauthorized: () => void;
  readonly onVersionMismatch: () => void;
}

export interface ComposerPickersResult {
  readonly slashPicker: SlashCommandPickerState;
  readonly filePicker: FileMentionPickerState;
  readonly combobox: ComposerComboboxBinding;
  readonly handleTextChange: (nextText: string, selectionStart: number, selectionEnd: number) => void;
  readonly handleSelectionChange: (selectionStart: number, selectionEnd: number) => void;
}

interface TrackedSelection {
  readonly agentId: AgentId | null;
  readonly text: string;
  readonly start: number;
  readonly end: number;
}

const EMPTY_SELECTION: TrackedSelection = {
  agentId: null,
  text: "",
  start: 0,
  end: 0,
};

function resolveActiveCombobox(
  slashPicker: SlashCommandPickerState,
  filePicker: FileMentionPickerState,
): ComposerComboboxBinding {
  if (slashPicker.isOpen) return slashPicker;
  if (filePicker.isOpen) return filePicker;
  return {
    isSupported: slashPicker.isSupported || filePicker.isSupported,
    isOpen: false,
    listboxId: slashPicker.listboxId,
    activeOptionId: null,
    handleKeyDown: () => false,
  };
}

function useTrackedComposerSelection(
  agentId: AgentId | null,
  text: string,
  setText: (nextText: string) => void,
  pendingCursorRef: React.RefObject<number | null>,
) {
  const [tracked, setTracked] = useState<TrackedSelection>(EMPTY_SELECTION);
  const hasAt = text.includes("@");
  const isTrackedEmpty =
    tracked.agentId === null && tracked.text === "" && tracked.start === 0 && tracked.end === 0;

  if (!hasAt) {
    if (!isTrackedEmpty) setTracked(EMPTY_SELECTION);
  } else if (tracked.agentId !== agentId || tracked.text !== text) {
    setTracked({ agentId, text, start: 0, end: 0 });
  }

  const matches = hasAt && tracked.agentId === agentId && tracked.text === text;
  const activeStart = matches ? tracked.start : 0;
  const activeEnd = matches ? tracked.end : 0;

  const handleSelectionChange = useCallback(
    (start: number, end: number): void => {
      if (!hasAt) return;
      if (matches && activeStart === start && activeEnd === end) return;
      setTracked({ agentId, text, start, end });
    },
    [hasAt, matches, activeStart, activeEnd, agentId, text],
  );

  const handleTextChange = useCallback(
    (nextText: string, start: number, end: number): void => {
      if (nextText.includes("@")) setTracked({ agentId, text: nextText, start, end });
      else if (!isTrackedEmpty) setTracked(EMPTY_SELECTION);
      setText(nextText);
    },
    [agentId, isTrackedEmpty, setText],
  );

  const handleApplySelection = useCallback(
    (nextText: string, nextCursor: number): void => {
      pendingCursorRef.current = nextCursor;
      if (nextText.includes("@")) setTracked({ agentId, text: nextText, start: nextCursor, end: nextCursor });
      else if (!isTrackedEmpty) setTracked(EMPTY_SELECTION);
      setText(nextText);
    },
    [agentId, isTrackedEmpty, pendingCursorRef, setText],
  );

  return {
    selectionStart: activeStart,
    selectionEnd: activeEnd,
    handleSelectionChange,
    handleTextChange,
    handleApplySelection,
  };
}

/**
 * Coordinates the `/` slash command picker and `@` file mention picker for the composer.
 * Only tracks caret state while composer text contains `@`, skips no-op selection updates,
 * and resets tracked caret whenever the active agent changes or text is replaced programmatically.
 */
export function useComposerPickers(
  params: UseComposerPickersParams,
): ComposerPickersResult {
  const { apiBundle, agent, isLocked, sending, text, setText, isComposingRef, pendingCursorRef } = params;
  const agentId: AgentId | null = agent !== null ? agent.id : null;
  const {
    selectionStart,
    selectionEnd,
    handleSelectionChange,
    handleTextChange,
    handleApplySelection,
  } = useTrackedComposerSelection(agentId, text, setText, pendingCursorRef);

  const handleSelectSlashText = useCallback(
    (nextText: string): void => {
      handleApplySelection(nextText, nextText.length);
    },
    [handleApplySelection],
  );

  const slashPicker = useSlashCommandPicker({
    apiBundle,
    agent,
    isLocked,
    sending,
    text,
    isComposingRef,
    onSelectText: handleSelectSlashText,
    onUnauthorized: params.onUnauthorized,
    onVersionMismatch: params.onVersionMismatch,
  });

  const filePicker = useFileMentionPicker({
    apiBundle,
    agent,
    isLocked,
    sending,
    text,
    selectionStart,
    selectionEnd,
    isComposingRef,
    onApplySelection: handleApplySelection,
    onUnauthorized: params.onUnauthorized,
    onVersionMismatch: params.onVersionMismatch,
  });

  return {
    slashPicker,
    filePicker,
    combobox: resolveActiveCombobox(slashPicker, filePicker),
    handleTextChange,
    handleSelectionChange,
  };
}
