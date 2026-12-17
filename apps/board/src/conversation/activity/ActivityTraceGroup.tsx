import type { ToolCallBlock } from "@orca-board/contract";
import { t, type Locale, type LocalizedText } from "@orca-board/i18n";
import { memo, useMemo, useState, type ReactElement } from "react";
import { formatByteSizeText, formatToolStatusLabel } from "../../agents/state/labels.ts";
import { mergeClassNames } from "../../shared/shell/class-names.ts";
import {
  ShellCollapsiblePanel,
  ShellCollapsibleRoot,
  ShellCollapsibleTrigger,
} from "../../shared/shell/ShellCollapsible.tsx";
import {
  OptionalTruncatedLoader,
  type BlockLoaderContext,
} from "../messages/ConversationMessageBubbles.tsx";
import {
  classifyToolCategory,
  formatTraceGroupLabel,
  splitToolRowPreview,
} from "./activity-grouping.ts";

export interface ActivityTraceGroupProps extends BlockLoaderContext {
  readonly blocks: readonly ToolCallBlock[];
}

function TraceGroupIcon(props: { readonly isCommandOnly: boolean }): ReactElement {
  return (
    <svg
      className="size-3.5 shrink-0 text-text-muted"
      viewBox="0 0 24 24"
      fill="none"
      stroke="currentColor"
      strokeWidth="1.9"
      strokeLinecap="round"
      strokeLinejoin="round"
      aria-hidden="true"
    >
      {props.isCommandOnly ? (
        <>
          <polyline points="4 17 10 11 4 5" />
          <line x1="12" y1="19" x2="20" y2="19" />
        </>
      ) : (
        <>
          <path d="M14 2H6a2 2 0 0 0-2 2v16a2 2 0 0 0 2 2h12a2 2 0 0 0 2-2V8z" />
          <polyline points="14 2 14 8 20 8" />
        </>
      )}
    </svg>
  );
}

function TraceItemStatusMark(props: {
  readonly locale: Locale;
  readonly status: ToolCallBlock["status"];
}): ReactElement {
  const statusLabel = formatToolStatusLabel(props.locale, props.status);
  if (props.status === "failed") {
    return (
      <span
        title={statusLabel}
        aria-label={statusLabel}
        className="inline-flex size-3.5 shrink-0 items-center justify-center text-status-error-fg"
      >
        <svg className="size-3.5" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2.4" strokeLinecap="round" aria-hidden="true">
          <path d="M18 6L6 18M6 6l12 12" />
        </svg>
      </span>
    );
  }
  if (props.status === "running") {
    return (
      <span
        title={statusLabel}
        aria-label={statusLabel}
        className="inline-flex size-3.5 shrink-0 items-center justify-center text-status-working-fg"
      >
        <span className="size-2 rounded-full bg-status-working-fg animate-pulse" aria-hidden="true" />
      </span>
    );
  }
  return (
    <span
      title={statusLabel}
      aria-label={statusLabel}
      className="inline-flex size-3.5 shrink-0 items-center justify-center text-text-muted"
    >
      <svg className="size-3.5" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2.3" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
        <polyline points="20 6 9 17 4 12" />
      </svg>
    </span>
  );
}

function TraceOutputSection(props: {
  readonly ctx: BlockLoaderContext;
  readonly block: ToolCallBlock;
}): ReactElement {
  const { ctx, block } = props;
  return (
    <div className="flex min-w-0 flex-col gap-1">
      {block.outputTruncated ? (
        <div className="flex items-center gap-2 text-caption text-text-muted">
          <span>{t(ctx.locale, "conversation.tool_output_label")}</span>
          {block.outputTotalBytes !== null ? (
            <span>{formatByteSizeText(ctx.locale, block.outputTotalBytes)}</span>
          ) : null}
          <span
            data-testid="output-truncated-badge"
            className="shrink-0 rounded-full bg-status-waiting-bg px-1.5 py-px text-caption leading-tight font-semibold whitespace-nowrap text-status-waiting-fg"
          >
            {t(ctx.locale, "conversation.truncated_badge")}
          </span>
        </div>
      ) : null}
      {block.outputPreview !== null ? (
        <pre
          data-testid={`tool-output-${block.id}`}
          className="m-0 max-h-(--size-code-pre-max-height) overflow-auto rounded-md bg-terminal-bg px-3 py-2 font-mono text-caption leading-body whitespace-pre-wrap break-words text-terminal-fg"
        >
          {t(ctx.locale, "conversation.raw_text", { text: block.outputPreview })}
        </pre>
      ) : null}
      <OptionalTruncatedLoader
        ctx={ctx}
        sessionId={block.sessionId}
        truncated={block.outputTruncated}
        outputId={block.outputId}
        testId={`tool-output-loader-${block.id}`}
      />
    </div>
  );
}

function TraceItemDetails(props: {
  readonly ctx: BlockLoaderContext;
  readonly block: ToolCallBlock;
  readonly showInlineOutput: boolean;
}): ReactElement | null {
  const { ctx, block, showInlineOutput } = props;
  const hasInputLoader = block.inputTruncated && block.inputOutputId !== null;
  const hasFailedOutput = block.status === "failed" && block.outputPreview !== null;
  const hasSingleOutput = showInlineOutput && block.outputPreview !== null;
  const showOutput = block.outputTruncated || hasFailedOutput || hasSingleOutput;
  if (!hasInputLoader && !showOutput) return null;

  return (
    <div className="ml-6 flex min-w-0 flex-col gap-1.5 pb-1">
      <OptionalTruncatedLoader
        ctx={ctx}
        sessionId={block.sessionId}
        truncated={block.inputTruncated}
        outputId={block.inputOutputId}
      />
      {showOutput ? <TraceOutputSection ctx={ctx} block={block} /> : null}
    </div>
  );
}

function TraceItemRow(props: {
  readonly ctx: BlockLoaderContext;
  readonly block: ToolCallBlock;
  readonly showInlineOutput: boolean;
}): ReactElement {
  const { ctx, block, showInlineOutput } = props;
  const preview = splitToolRowPreview(block);
  const isFailed = block.status === "failed";

  return (
    <div
      data-testid={`trace-item-${block.id}`}
      className={mergeClassNames(
        "flex min-w-0 flex-col rounded-lg px-2 py-1 text-caption leading-tight",
        isFailed ? "bg-status-error-bg text-status-error-fg" : "bg-transparent text-text-secondary",
      )}
    >
      <div className="flex min-w-0 items-center gap-2">
        <TraceItemStatusMark locale={ctx.locale} status={block.status} />
        <code
          className={mergeClassNames(
            "shrink-0 font-mono text-caption font-semibold",
            isFailed ? "text-status-error-fg" : "text-text-primary",
          )}
        >
          {t(ctx.locale, "conversation.raw_text", { text: preview.primary })}
        </code>
        {preview.secondary !== null ? (
          <code
            className={mergeClassNames(
              "min-w-0 flex-1 truncate font-mono text-caption",
              isFailed ? "text-status-error-fg" : "text-text-muted",
            )}
          >
            {t(ctx.locale, "conversation.raw_text", { text: preview.secondary })}
          </code>
        ) : null}
        {isFailed ? (
          <span className="shrink-0 text-caption font-medium whitespace-nowrap text-status-error-fg">
            {formatToolStatusLabel(ctx.locale, "failed")}
          </span>
        ) : null}
      </div>
      <TraceItemDetails ctx={ctx} block={block} showInlineOutput={showInlineOutput} />
    </div>
  );
}

function TraceTriggerContent(props: {
  readonly locale: Locale;
  readonly label: LocalizedText;
  readonly isCommandOnly: boolean;
  readonly anyTruncated: boolean;
  readonly open: boolean;
}): ReactElement {
  return (
    <>
      <TraceGroupIcon isCommandOnly={props.isCommandOnly} />
      <span data-trace-label="true" className="min-w-0 truncate font-medium text-text-secondary">
        {props.label}
      </span>
      {props.anyTruncated ? (
        <span
          data-trace-badge="true"
          className="shrink-0 rounded-full bg-status-waiting-bg px-1.5 py-px text-caption leading-tight font-semibold whitespace-nowrap text-status-waiting-fg"
        >
          {t(props.locale, "conversation.truncated_badge")}
        </span>
      ) : null}
      <span
        className={mergeClassNames(
          "disclosure-chevron shrink-0",
          props.open && "disclosure-chevron--open",
        )}
        aria-hidden="true"
      />
    </>
  );
}

function ActivityTraceGroupView(props: ActivityTraceGroupProps): ReactElement | null {
  const [open, setOpen] = useState<boolean>(false);
  const first = props.blocks[0];
  const label = useMemo(
    () => formatTraceGroupLabel(props.locale, props.blocks),
    [props.blocks, props.locale],
  );
  if (first === undefined) return null;

  const isSingleBlock = props.blocks.length === 1;
  const isCommandOnly = props.blocks.every((b) => classifyToolCategory(b.toolName) === "command");
  const anyTruncated = props.blocks.some((b) => b.outputTruncated || b.inputTruncated);

  return (
    <div data-testid={`block-tool-${first.id}`} className="w-full min-w-0">
      <ShellCollapsibleRoot open={open} onOpenChange={setOpen} className="w-full min-w-0">
        <ShellCollapsibleTrigger
          testId={`tool-toggle-${first.id}`}
          className="inline-flex max-w-full min-w-0 cursor-pointer items-center gap-2 rounded-xl bg-bg-subtle px-3 py-1.5 text-left font-sans text-caption leading-tight whitespace-nowrap text-text-secondary hover:bg-bg-hover"
        >
          <TraceTriggerContent
            locale={props.locale}
            label={label}
            isCommandOnly={isCommandOnly}
            anyTruncated={anyTruncated}
            open={open}
          />
        </ShellCollapsibleTrigger>
        <ShellCollapsiblePanel>
          {open ? (
            <div
              data-testid={`tool-call-body-${first.id}`}
              className="mt-1.5 ml-2 flex min-w-0 flex-col gap-1 border-l border-solid border-border-strong pl-3"
            >
              {props.blocks.map((block) => (
                <TraceItemRow
                  key={block.id}
                  ctx={props}
                  block={block}
                  showInlineOutput={isSingleBlock}
                />
              ))}
            </div>
          ) : null}
        </ShellCollapsiblePanel>
      </ShellCollapsibleRoot>
    </div>
  );
}

export const ActivityTraceGroup = memo(ActivityTraceGroupView);
