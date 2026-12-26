import { t, type Locale } from "@orca-board/i18n";
import { useRef, useState, type ReactElement } from "react";
import { toggleIdInSet } from "../agents/sidebar/use-sidebar-workspace.ts";
import { mergeClassNames } from "../shared/shell/class-names.ts";
import { formatBlockCount, formatBlockName, isPartial, issueKey, type BlockKey, type OverviewItem, type WorkOverview } from "./work-overview-text.ts";
import { OverviewBlock, OverviewNotice, isWaitingLit, type RetryControl } from "./WorkOverviewBlock.tsx";
import { BeforeUpdateSection, InProgressRow, JustMergedRow, QueuedRow, WaitingRow, type RowContext } from "./WorkOverviewRows.tsx";

type WorkOverviewState =
  | { readonly status: "loading" }
  | { readonly status: "ready"; readonly data: WorkOverview; readonly isRefreshing: boolean }
  | { readonly status: "error"; readonly isRefreshing: boolean };

export interface WorkOverviewPageProps extends RowContext {
  readonly state: WorkOverviewState;
  readonly onRetry: () => void;
  readonly onOpenAsks?: (() => void) | undefined;
}

const BLOCK_KEYS = ["waiting", "inProgress", "queued", "justMerged"] as const satisfies readonly BlockKey[];
/** Rows shown before the rest is folded away. */
const ROW_LIMITS: Readonly<Record<BlockKey, number>> = { waiting: Number.POSITIVE_INFINITY, inProgress: 8, queued: 4, justMerged: 6 };

function itemsOf<Key extends BlockKey>(data: WorkOverview, key: Key): readonly OverviewItem<Key>[] {
  const block: WorkOverview[Key] = data[key];
  return block.status === "ok" ? block.items : [];
}

function JumpBar(props: { readonly locale: Locale; readonly data: WorkOverview; readonly onJump: (key: BlockKey) => void }): ReactElement {
  const { locale, data, onJump } = props;
  return (
    // 48px plus the border: `scroll-mt` of the blocks matches it, so a heading never lands underneath.
    <nav
      aria-label={t(locale, "work_overview.jump_label")}
      className="sticky top-0 z-10 flex gap-0.5 border-b border-border-subtle bg-bg-page px-0 py-0.5 md:hidden"
    >
      {BLOCK_KEYS.map((key) => {
        const block = data[key];
        const isPlainNumber = block.status === "ok" && !isPartial(block);
        const litClass = isWaitingLit(key, block) ? "text-status-waiting-fg" : "";
        return (
          <button
            key={key} type="button" onClick={() => { onJump(key); }}
            className={mergeClassNames(
              "flex min-h-11 flex-auto cursor-pointer appearance-none flex-col items-center justify-center rounded-lg border-0 bg-transparent px-0 text-caption leading-tight text-text-secondary focus-visible:outline-2 focus-visible:-outline-offset-2 focus-visible:outline-accent",
              litClass,
            )}
          >
            {/* The cell never gets narrower than the number: only the name may break, so only it is cut. */}
            <span className={mergeClassNames("flex h-5 min-w-11 items-center justify-center font-semibold whitespace-nowrap text-text-primary tabular-nums", isPlainNumber ? "text-project" : "text-caption", litClass)}>
              {formatBlockCount(locale, block)}
            </span> <span className="line-clamp-1 max-w-full break-all">{formatBlockName(locale, key)}</span>
          </button>
        );
      })}
    </nav>
  );
}

function OverviewContent(props: { readonly context: RowContext; readonly data: WorkOverview; readonly retry: RetryControl; readonly onOpenAsks?: (() => void) | undefined }): ReactElement {
  const { context, data, retry, onOpenAsks } = props;
  const { locale } = context;
  const [expandedIssues, setExpandedIssues] = useState<ReadonlySet<string>>(() => new Set());
  const [fullyShown, setFullyShown] = useState<ReadonlySet<string>>(() => new Set());
  const sectionsRef = useRef<Partial<Record<BlockKey, HTMLElement | null>>>({});

  const rows: Readonly<Record<BlockKey, readonly ReactElement[]>> = {
    waiting: itemsOf(data, "waiting").map((item) => <li key={item.id}><WaitingRow context={context} item={item} /></li>),
    inProgress: itemsOf(data, "inProgress").map((item) => {
      const key = issueKey(item.issue);
      return (
        <li key={key}>
          <InProgressRow
            context={context} item={item} isExpanded={expandedIssues.has(key)}
            onToggle={() => { setExpandedIssues((previous) => toggleIdInSet(previous, key)); }}
          />
        </li>
      );
    }),
    queued: itemsOf(data, "queued").map((item) => <li key={issueKey(item.issue)}><QueuedRow context={context} item={item} /></li>),
    justMerged: itemsOf(data, "justMerged").map((item) => <li key={issueKey(item.issue)}><JustMergedRow context={context} item={item} /></li>),
  };
  const jumpTo = (key: BlockKey): void => {
    const section = sectionsRef.current[key];
    section?.focus({ preventScroll: true });
    section?.scrollIntoView({ block: "start" });
  };
  const waitingAskCount = data.waiting.status === "ok"
    ? data.waiting.items.filter((item) => item.id.startsWith("report/") && !item.unrecorded).length
    : 0;
  const hasInboxGap = data.waiting.status === "ok" && data.waiting.gaps.some((gap) => gap.source === "inbox");
  const showAskCount = data.waiting.status === "ok" && (waitingAskCount > 0 || !hasInboxGap);
  const waitingViewAll = onOpenAsks !== undefined ? (
    <button
      type="button"
      onClick={onOpenAsks}
      className="min-h-11 shrink-0 cursor-pointer appearance-none rounded-lg border border-border-subtle bg-transparent px-3 text-caption font-medium whitespace-nowrap text-text-secondary transition-colors hover:bg-bg-hover hover:text-text-primary focus-visible:outline-2 focus-visible:-outline-offset-2 focus-visible:outline-accent"
    >
      {showAskCount
        ? t(locale, "ask_page.view_all", { n: waitingAskCount })
        : t(locale, "board.issues_group_waiting_on_owner")}
    </button>
  ) : null;
  const renderBlock = (key: BlockKey): ReactElement => (
    <OverviewBlock
      locale={locale} blockKey={key} block={data[key]} rows={rows[key]} limit={ROW_LIMITS[key]} retry={retry}
      sectionRef={(node) => { sectionsRef.current[key] = node; }}
      isShowingAll={fullyShown.has(key)} onShowAll={() => { setFullyShown((previous) => new Set(previous).add(key)); }}
      headerAction={key === "waiting" ? waitingViewAll : null}
      footer={key === "waiting" && data.waiting.status === "ok" ? <BeforeUpdateSection context={context} items={data.waiting.beforeUpdate} /> : null}
    />
  );
  return (
    <>
      <JumpBar locale={locale} data={data} onJump={jumpTo} />
      <div className="flex min-w-0 flex-col gap-2 md:gap-3 lg:flex-row lg:items-start">
        <div className="flex min-w-0 flex-col gap-2 md:gap-3 lg:flex-3">{renderBlock("waiting")}{renderBlock("inProgress")}</div>
        <div className="flex min-w-0 flex-col gap-2 md:gap-3 lg:flex-2">{renderBlock("queued")}{renderBlock("justMerged")}</div>
      </div>
    </>
  );
}

export function WorkOverviewPage(props: WorkOverviewPageProps): ReactElement {
  const { locale, state, nowMs, onOpenAgent, onOpenIssue, onRetry, onOpenAsks } = props;
  return (
    <section aria-label={t(locale, "work_overview.title")} className="box-border flex w-full max-w-full min-w-0 flex-col gap-2 pb-4 md:p-3">
      {state.status === "loading" ? (
        <p role="status" className="m-0 px-2 py-3 text-agent leading-compact text-text-muted">{t(locale, "work_overview.loading")}</p>
      ) : null}
      {state.status === "error" ? (
        <div className="pt-2 md:pt-0">
          <OverviewNotice locale={locale} tone="danger" lines={[t(locale, "work_overview.load_failed")]} retry={{ isRefreshing: state.isRefreshing, onRetry }} />
        </div>
      ) : null}
      {state.status === "ready" ? (
        <OverviewContent context={{ locale, nowMs, onOpenAgent, onOpenIssue }} data={state.data} retry={{ isRefreshing: state.isRefreshing, onRetry }} onOpenAsks={onOpenAsks} />
      ) : null}
    </section>
  );
}
