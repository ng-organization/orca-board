import { t, type Locale, type LocalizedText } from "@orca-board/i18n";
import { useEffect, useId, useRef, type ReactElement, type Ref } from "react";
import { mergeClassNames } from "../shared/shell/class-names.ts";
import {
  formatBlockCount, formatBlockName, formatEmptyBlock, formatGaps, formatUnavailable, isPartial, type BlockKey, type WorkOverview,
} from "./work-overview-text.ts";

const DOT_CLASSES: Readonly<Record<BlockKey, string>> = {
  waiting: "bg-status-waiting-fg",
  inProgress: "bg-status-working-fg",
  queued: "bg-border-strong",
  justMerged: "bg-status-done-fg",
};

/** Amber means something is there to decide: neither "none" nor "could not be read" lights it. */
export const isWaitingLit = (key: BlockKey, block: WorkOverview[BlockKey]): boolean =>
  key === "waiting" && block.status === "ok" && block.items.length > 0;

export interface RetryControl {
  readonly isRefreshing: boolean;
  readonly onRetry: () => void;
}

export function OverviewNotice(props: {
  readonly locale: Locale;
  readonly tone: "danger" | "warning";
  readonly lines: readonly LocalizedText[];
  readonly retry: RetryControl | null;
}): ReactElement {
  const { locale, tone, lines, retry } = props;
  return (
    <div
      role={tone === "danger" ? "alert" : "status"}
      className={mergeClassNames(
        "mx-1 mb-1 flex min-w-0 items-center gap-3 rounded-lg border py-2 pr-2 pl-3 text-subhead leading-compact",
        tone === "danger" ? "border-danger-border bg-danger-bg text-danger-fg" : "border-warning-border bg-status-waiting-bg text-status-waiting-fg",
      )}
    >
      <div className="flex min-w-0 flex-1 flex-col gap-1">
        {lines.map((line) => <p key={line} className="m-0 wrap-anywhere">{line}</p>)}
      </div>
      {retry === null ? null : (
        <button
          type="button" disabled={retry.isRefreshing} onClick={retry.onRetry}
          className="min-h-11 shrink-0 cursor-pointer appearance-none rounded-lg border border-current bg-transparent px-3 whitespace-nowrap focus-visible:outline-2 focus-visible:-outline-offset-2 focus-visible:outline-accent disabled:cursor-not-allowed disabled:opacity-50"
        >
          {t(locale, "work_overview.retry")}
        </button>
      )}
    </div>
  );
}

function BlockNotice(props: {
  readonly locale: Locale;
  readonly blockKey: BlockKey;
  readonly block: WorkOverview[BlockKey];
  readonly retry: RetryControl;
}): ReactElement | null {
  const { locale, blockKey, block, retry } = props;
  if (block.status === "unavailable") {
    return <OverviewNotice locale={locale} tone="danger" lines={[formatUnavailable(locale, block.gaps)]} retry={retry} />;
  }
  if (!isPartial(block)) return null;
  const { unrecordedCount } = block;
  const gapLines = formatGaps(locale, blockKey, block.gaps);
  const unrecordedLines = unrecordedCount > 0 ? [t(locale, "work_overview.unrecorded", { count: unrecordedCount })] : [];
  // Reading again does not record what is missing from the journal: retrying only helps with gaps.
  return <OverviewNotice locale={locale} tone="warning" lines={[...unrecordedLines, ...gapLines]} retry={gapLines.length > 0 ? retry : null} />;
}

function OverviewList(props: {
  readonly locale: Locale;
  readonly rows: readonly ReactElement[];
  readonly limit: number;
  readonly isShowingAll: boolean;
  readonly onShowAll: () => void;
}): ReactElement {
  const { locale, rows, limit, isShowingAll, onShowAll } = props;
  const listRef = useRef<HTMLUListElement>(null);
  const focusRowIndexRef = useRef<number | null>(null);
  // The pressed button is gone once all rows show; hand its focus to the first new row.
  useEffect(() => {
    if (!isShowingAll || focusRowIndexRef.current === null) return;
    listRef.current?.children[focusRowIndexRef.current]?.querySelector("button")?.focus({ preventScroll: true });
    focusRowIndexRef.current = null;
  }, [isShowingAll]);
  // Hiding a single row would take as much room as showing it.
  const shown = isShowingAll || rows.length <= limit + 1 ? rows : rows.slice(0, limit);
  const hiddenCount = rows.length - shown.length;
  return (
    <>
      <ul ref={listRef} className="m-0 list-none divide-y divide-border-subtle p-0">{shown}</ul>
      {hiddenCount > 0 ? (
        <button
          type="button"
          onClick={() => { focusRowIndexRef.current = shown.length; onShowAll(); }}
          className="min-h-11 w-full cursor-pointer appearance-none rounded-b-lg border-0 border-t border-border-subtle bg-transparent text-caption text-text-secondary transition-colors hover:bg-bg-hover focus-visible:outline-2 focus-visible:-outline-offset-2 focus-visible:outline-accent"
        >
          {t(locale, "work_overview.show_more", { count: hiddenCount })}
        </button>
      ) : null}
    </>
  );
}

export function OverviewBlock(props: {
  readonly locale: Locale;
  readonly blockKey: BlockKey;
  readonly block: WorkOverview[BlockKey];
  readonly sectionRef: Ref<HTMLElement>;
  readonly rows: readonly ReactElement[];
  readonly limit: number;
  readonly isShowingAll: boolean;
  readonly onShowAll: () => void;
  readonly retry: RetryControl;
  readonly headerAction?: ReactElement | null;
  readonly footer?: ReactElement | null;
}): ReactElement {
  const { locale, blockKey, block, sectionRef, rows, limit, isShowingAll, onShowAll, retry, headerAction = null, footer = null } = props;
  const headingId = useId();
  const isDimmed = blockKey === "waiting" && !isWaitingLit(blockKey, block);
  const litClass = isWaitingLit(blockKey, block) ? "text-status-waiting-fg" : "";
  const isKnownEmpty = block.status === "ok" && rows.length === 0 && !isPartial(block);
  return (
    <section
      ref={sectionRef} aria-labelledby={headingId} tabIndex={-1}
      className="min-w-0 scroll-mt-(--size-sidebar-sticky-top) rounded-xl bg-bg-surface px-1.5 py-2 focus-visible:outline-2 focus-visible:-outline-offset-2 focus-visible:outline-accent"
    >
      <div className="flex items-center gap-2 px-2 pt-1 pb-2">
        <span aria-hidden="true" className={mergeClassNames("size-2 shrink-0 rounded-full", isDimmed ? "bg-border-strong" : DOT_CLASSES[blockKey])} />
        <h3 id={headingId} className={mergeClassNames("m-0 text-agent leading-compact font-semibold", litClass)}>{formatBlockName(locale, blockKey)}</h3>
        <span className={mergeClassNames("text-caption text-text-muted tabular-nums", litClass)}>{formatBlockCount(locale, block)}</span>
        {headerAction === null ? null : <div className="ml-auto shrink-0">{headerAction}</div>}
      </div>
      <BlockNotice locale={locale} blockKey={blockKey} block={block} retry={retry} />
      {isKnownEmpty ? <p className="m-0 px-2 pt-1.5 pb-2 text-agent leading-compact text-text-muted">{formatEmptyBlock(locale, blockKey)}</p> : null}
      {rows.length > 0 ? (
        <OverviewList locale={locale} rows={rows} limit={limit} isShowingAll={isShowingAll} onShowAll={onShowAll} />
      ) : null}
      {footer}
    </section>
  );
}
