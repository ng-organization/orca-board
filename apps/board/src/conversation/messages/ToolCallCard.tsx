import type { AgentId, ToolCallBlock } from "@orca-board/contract";
import { t, type Locale } from "@orca-board/i18n";
import { memo, useMemo, useState, type ReactElement } from "react";
import type { BoardApiClientBundle } from "../../shared/api/api-client.ts";
import { formatByteSizeText, formatToolStatusLabel } from "../../agents/state/labels.ts";
import { computeLineDiff } from "./line-diff.ts";
import { FileDiffView } from "./FileDiffView.tsx";
import { TruncatedOutputLoader } from "./ConversationMessageBubbles.tsx";

export interface ToolCallCardProps {
  readonly locale: Locale;
  readonly apiBundle: BoardApiClientBundle;
  readonly agentId: AgentId;
  readonly block: ToolCallBlock;
  readonly onUnauthorized: () => void;
  readonly onVersionMismatch: () => void;
}

function ToolInputSection(props: ToolCallCardProps): ReactElement | null {
  const { locale, block } = props;
  if (block.inputPreview === null || block.inputPreview.length === 0) return null;
  return (
    <div className="tool-section">
      <div className="tool-section-header">
        <span className="tool-section-label">
          {t(locale, "conversation.tool_input_label")}
        </span>
        {block.inputTruncated ? (
          <span className="truncated-pill">
            {t(locale, "conversation.truncated_badge")}
          </span>
        ) : null}
      </div>
      <pre className="tool-code-pre tool-code-pre--input">
        {t(locale, "conversation.raw_text", { text: block.inputPreview })}
      </pre>
      {block.inputTruncated && block.inputOutputId !== null ? (
        <TruncatedOutputLoader
          locale={locale}
          apiBundle={props.apiBundle}
          agentId={props.agentId}
          sessionId={block.sessionId}
          outputId={block.inputOutputId}
          onUnauthorized={props.onUnauthorized}
          onVersionMismatch={props.onVersionMismatch}
        />
      ) : null}
    </div>
  );
}

function ToolOutputSection(props: ToolCallCardProps): ReactElement | null {
  const { locale, block } = props;
  if (block.outputPreview === null && !block.outputTruncated) return null;
  return (
    <div className="tool-section">
      <div className="tool-section-header">
        <span className="tool-section-label">
          {t(locale, "conversation.tool_output_label")}
        </span>
        {block.outputTotalBytes !== null ? (
          <span className="tool-bytes-tag">
            {formatByteSizeText(locale, block.outputTotalBytes)}
          </span>
        ) : null}
        {block.outputTruncated ? (
          <span className="truncated-pill" data-testid="output-truncated-badge">
            {t(locale, "conversation.truncated_badge")}
          </span>
        ) : null}
      </div>
      {block.outputPreview !== null ? (
        <pre
          className="tool-code-pre tool-code-pre--output"
          data-testid={`tool-output-${block.id}`}
        >
          {t(locale, "conversation.raw_text", { text: block.outputPreview })}
        </pre>
      ) : null}
      {block.outputTruncated && block.outputId !== null ? (
        <TruncatedOutputLoader
          locale={locale}
          apiBundle={props.apiBundle}
          agentId={props.agentId}
          sessionId={block.sessionId}
          outputId={block.outputId}
          testId={`tool-output-loader-${block.id}`}
          onUnauthorized={props.onUnauthorized}
          onVersionMismatch={props.onVersionMismatch}
        />
      ) : null}
    </div>
  );
}

function ToolCallBody(props: ToolCallCardProps): ReactElement {
  return (
    <div className="tool-call-body" data-testid={`tool-call-body-${props.block.id}`}>
      {props.block.fileDiff !== null ? (
        <FileDiffView
          locale={props.locale}
          apiBundle={props.apiBundle}
          agentId={props.agentId}
          sessionId={props.block.sessionId}
          diff={props.block.fileDiff}
          onUnauthorized={props.onUnauthorized}
          onVersionMismatch={props.onVersionMismatch}
        />
      ) : null}
      <ToolInputSection {...props} />
      <ToolOutputSection {...props} />
    </div>
  );
}

function ToolCallCardView(props: ToolCallCardProps): ReactElement {
  const [expanded, setExpanded] = useState<boolean>(false);
  const { locale, block } = props;
  const diffStats = useMemo(
    () =>
      block.fileDiff !== null
        ? computeLineDiff(block.fileDiff.before, block.fileDiff.after)
        : null,
    [block.fileDiff],
  );

  return (
    <div
      className={`tool-call-card tool-call-card--${block.status}`}
      data-testid={`block-tool-${block.id}`}
    >
      <button
        type="button"
        className="tool-call-toggle"
        aria-expanded={expanded}
        data-testid={`tool-toggle-${block.id}`}
        onClick={() => {
          setExpanded((prev) => !prev);
        }}
      >
        <span
          className={`disclosure-chevron${expanded ? " disclosure-chevron--open" : ""}`}
          aria-hidden="true"
        />
        <code className="tool-name">
          {t(locale, "conversation.raw_text", { text: block.toolName })}
        </code>
        <span className={`tool-status-badge tool-status-badge--${block.status}`}>
          {formatToolStatusLabel(locale, block.status)}
        </span>
        {diffStats !== null ? (
          <span className="tool-diff-badge">
            {t(locale, "conversation.diff_summary", {
              added: diffStats.addedCount,
              removed: diffStats.removedCount,
            })}
          </span>
        ) : null}
        {block.summary !== null ? (
          <span className="tool-summary-text">
            {t(locale, "conversation.raw_text", { text: block.summary })}
          </span>
        ) : null}
        {block.outputTruncated ? (
          <span className="truncated-pill">
            {t(locale, "conversation.truncated_badge")}
          </span>
        ) : null}
      </button>

      {expanded ? <ToolCallBody {...props} /> : null}
    </div>
  );
}

export const ToolCallCard = memo(ToolCallCardView);
