import type { FileEditDiff, ToolCallBlock } from "@orca-board/contract";
import { t, type Locale } from "@orca-board/i18n";
import { memo, useMemo, useState, type ReactElement } from "react";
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
  computeLineDiff,
  type DiffLine,
  type LineDiffResult,
} from "../messages/line-diff.ts";

export interface FileDiffGroupProps extends BlockLoaderContext {
  readonly blocks: readonly ToolCallBlock[];
}

interface ComputedDiffEntry {
  readonly block: ToolCallBlock;
  readonly diff: FileEditDiff;
  readonly computed: LineDiffResult;
}

const DIFF_ROW_COLOR_CLASSES: Readonly<Record<DiffLine["kind"], string>> = {
  added: "bg-diff-added-bg text-diff-added-fg",
  removed: "bg-diff-removed-bg text-diff-removed-fg",
  context: "text-text-muted",
};

function getDiffPrefix(kind: DiffLine["kind"]): string {
  if (kind === "added") return "+";
  if (kind === "removed") return "-";
  return " ";
}

function EditPencilIcon(): ReactElement {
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
      <path d="M12 20h9" />
      <path d="M16.5 3.5a2.12 2.12 0 0 1 3 3L7 19l-4 1 1-4Z" />
    </svg>
  );
}

function DiffCountStat(props: {
  readonly locale: Locale;
  readonly added: number;
  readonly removed: number;
}): ReactElement {
  return (
    <span className="inline-flex shrink-0 items-center gap-1 font-mono text-caption font-semibold tabular-nums">
      <span className="text-diff-added-fg">
        {t(props.locale, "conversation.diff_added_count", { count: props.added })}
      </span>
      <span className="text-diff-removed-fg">
        {t(props.locale, "conversation.diff_removed_count", { count: props.removed })}
      </span>
    </span>
  );
}

function DiffCodeLines(props: {
  readonly locale: Locale;
  readonly lines: readonly DiffLine[];
}): ReactElement {
  return (
    <div className="max-h-(--size-diff-max-height) overflow-auto rounded-lg bg-terminal-bg py-1.5 font-mono text-caption leading-body">
      {props.lines.map((line, idx) => (
        <div
          key={`${String(idx)}-${line.kind}`}
          className={mergeClassNames(
            "flex min-w-max items-baseline pr-3 font-mono",
            DIFF_ROW_COLOR_CLASSES[line.kind],
          )}
        >
          <span className="w-(--size-diff-gutter-width) shrink-0 pr-1.5 text-right tabular-nums opacity-70 select-none">
            {line.oldLine !== null
              ? t(props.locale, "conversation.diff_line_number", { line: line.oldLine })
              : null}
          </span>
          <span className="w-(--size-diff-gutter-width) shrink-0 pr-1.5 text-right tabular-nums opacity-70 select-none">
            {line.newLine !== null
              ? t(props.locale, "conversation.diff_line_number", { line: line.newLine })
              : null}
          </span>
          <span className="font-mono whitespace-pre">
            {t(props.locale, "conversation.raw_text", {
              text: `${getDiffPrefix(line.kind)}${line.text}`,
            })}
          </span>
        </div>
      ))}
    </div>
  );
}

function ExpandedDiffEntry(props: {
  readonly ctx: BlockLoaderContext;
  readonly entry: ComputedDiffEntry;
}): ReactElement {
  const { ctx, entry } = props;
  const { block, diff, computed } = entry;
  return (
    <div data-testid="file-diff-view" className="flex min-w-0 flex-col gap-1.5">
      <div className="flex min-w-0 flex-wrap items-center gap-2 text-caption leading-tight">
        <code className="min-w-0 font-mono text-caption font-semibold break-all text-text-primary">
          {t(ctx.locale, "conversation.diff_path", { path: diff.path })}
        </code>
        <DiffCountStat
          locale={ctx.locale}
          added={computed.addedCount}
          removed={computed.removedCount}
        />
        {diff.truncated || block.outputTruncated ? (
          <span className="shrink-0 rounded-full bg-status-waiting-bg px-1.5 py-px text-caption leading-tight font-semibold whitespace-nowrap text-status-waiting-fg">
            {t(ctx.locale, "conversation.truncated_badge")}
          </span>
        ) : null}
      </div>
      {computed.lines.length > 0 ? (
        <DiffCodeLines locale={ctx.locale} lines={computed.lines} />
      ) : null}
      <OptionalTruncatedLoader
        ctx={ctx}
        sessionId={block.sessionId}
        truncated={diff.truncated}
        outputId={diff.outputId}
      />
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

function useComputedDiffSummary(blocks: readonly ToolCallBlock[]) {
  return useMemo(() => {
    const entries: ComputedDiffEntry[] = [];
    const uniquePaths = new Set<string>();
    let totalAdded = 0;
    let totalRemoved = 0;
    for (const block of blocks) {
      if (block.fileDiff !== null && block.status === "succeeded") {
        const computed = computeLineDiff(block.fileDiff.before, block.fileDiff.after);
        entries.push({ block, diff: block.fileDiff, computed });
        uniquePaths.add(block.fileDiff.path);
        totalAdded += computed.addedCount;
        totalRemoved += computed.removedCount;
      }
    }
    return { entries, uniqueFileCount: uniquePaths.size, totalAdded, totalRemoved };
  }, [blocks]);
}

function DiffTriggerContent(props: {
  readonly locale: Locale;
  readonly fileCount: number;
  readonly singlePath: string;
  readonly totalAdded: number;
  readonly totalRemoved: number;
  readonly open: boolean;
}): ReactElement {
  return (
    <>
      <EditPencilIcon />
      {props.fileCount === 1 ? (
        <>
          <span className="shrink-0 font-medium text-text-secondary">
            {t(props.locale, "conversation.diff_single_label")}
          </span>
          <code
            data-trace-label="true"
            className="min-w-0 truncate font-mono text-caption text-text-primary"
          >
            {t(props.locale, "conversation.diff_path", { path: props.singlePath })}
          </code>
        </>
      ) : (
        <span data-trace-label="true" className="min-w-0 truncate font-medium text-text-secondary">
          {t(props.locale, "conversation.diff_multi_files", { count: props.fileCount })}
        </span>
      )}
      <DiffCountStat
        locale={props.locale}
        added={props.totalAdded}
        removed={props.totalRemoved}
      />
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

function FileDiffGroupView(props: FileDiffGroupProps): ReactElement | null {
  const [open, setOpen] = useState<boolean>(false);
  const { entries, uniqueFileCount, totalAdded, totalRemoved } = useComputedDiffSummary(props.blocks);
  const first = entries[0];
  if (first === undefined) return null;

  return (
    <div data-testid={`block-tool-${first.block.id}`} className="w-full min-w-0">
      <ShellCollapsibleRoot open={open} onOpenChange={setOpen} className="w-full min-w-0">
        <ShellCollapsibleTrigger
          testId={`tool-toggle-${first.block.id}`}
          className="inline-flex max-w-full min-w-0 cursor-pointer items-center gap-2 rounded-xl bg-bg-subtle px-3 py-1.5 text-left font-sans text-caption leading-tight whitespace-nowrap text-text-secondary hover:bg-bg-hover"
        >
          <DiffTriggerContent
            locale={props.locale}
            fileCount={uniqueFileCount}
            singlePath={first.diff.path}
            totalAdded={totalAdded}
            totalRemoved={totalRemoved}
            open={open}
          />
        </ShellCollapsibleTrigger>
        <ShellCollapsiblePanel>
          {open ? (
            <div
              data-testid={`tool-call-body-${first.block.id}`}
              className="mt-1.5 ml-2 flex min-w-0 flex-col gap-3 border-l border-solid border-border-strong pl-3"
            >
              {entries.map((entry) => (
                <ExpandedDiffEntry key={entry.block.id} ctx={props} entry={entry} />
              ))}
            </div>
          ) : null}
        </ShellCollapsiblePanel>
      </ShellCollapsibleRoot>
    </div>
  );
}

export const FileDiffGroup = memo(FileDiffGroupView);
