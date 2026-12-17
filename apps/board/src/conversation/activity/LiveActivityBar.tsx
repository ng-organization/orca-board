import type { AgentSummary, ToolCallBlock } from "@orca-board/contract";
import { t, type Locale } from "@orca-board/i18n";
import { useEffect, useState, type ReactElement } from "react";
import { resolveLiveActivity, type LiveActivityDescriptor } from "./activity-grouping.ts";

export interface LiveActivityBarProps {
  readonly locale: Locale;
  readonly agent: AgentSummary | null;
  readonly viewingPreviousSession: boolean;
  readonly trailingRunningTool: ToolCallBlock | null;
  readonly referenceNowMs: number;
}

const LIVE_TICK_INTERVAL_MS = 1_000;

function useLiveNowMs(isWorking: boolean, referenceNowMs: number): number {
  const [tickState, setTickState] = useState<{
    readonly baseNowMs: number;
    readonly offsetMs: number;
  }>(() => ({ baseNowMs: referenceNowMs, offsetMs: 0 }));

  useEffect(() => {
    if (!isWorking) return;
    const startedAt = Date.now();
    const timer = setInterval(() => {
      setTickState({
        baseNowMs: referenceNowMs,
        offsetMs: Math.max(0, Date.now() - startedAt),
      });
    }, LIVE_TICK_INTERVAL_MS);
    return () => {
      clearInterval(timer);
    };
  }, [isWorking, referenceNowMs]);

  return isWorking && tickState.baseNowMs === referenceNowMs
    ? referenceNowMs + tickState.offsetMs
    : referenceNowMs;
}

function LiveActivityRow(props: {
  readonly locale: Locale;
  readonly descriptor: LiveActivityDescriptor;
}): ReactElement {
  const { locale, descriptor } = props;
  const sep = t(locale, "conversation.header_meta_separator");
  return (
    <div
      role="status"
      data-testid="conversation-live-activity"
      className="flex max-w-full min-w-0 items-center gap-1.5 pt-0.5 text-caption leading-tight text-text-muted"
    >
      <span
        className="size-2 shrink-0 rounded-full bg-status-working-fg animate-pulse"
        aria-hidden="true"
      />
      <span className="shrink-0 font-medium text-text-secondary">
        {descriptor.verb}
      </span>
      {descriptor.detail !== null ? (
        <>
          <span className="shrink-0 text-text-muted" aria-hidden="true">
            {sep}
          </span>
          <code className="min-w-0 shrink truncate font-mono text-caption text-text-muted">
            {t(locale, "conversation.raw_text", { text: descriptor.detail })}
          </code>
        </>
      ) : null}
      <span className="shrink-0 text-text-muted" aria-hidden="true">
        {sep}
      </span>
      <span className="shrink-0 whitespace-nowrap tabular-nums text-text-muted">
        {descriptor.elapsed}
      </span>
    </div>
  );
}

export function LiveActivityBar(props: LiveActivityBarProps): ReactElement | null {
  const { locale, agent, viewingPreviousSession, trailingRunningTool, referenceNowMs } =
    props;
  const isWorking = !viewingPreviousSession && agent?.status === "working";
  const effectiveNowMs = useLiveNowMs(isWorking, referenceNowMs);
  const descriptor = resolveLiveActivity({
    locale,
    agent,
    viewingPreviousSession,
    trailingRunningTool,
    nowMs: effectiveNowMs,
  });
  return descriptor !== null ? (
    <LiveActivityRow locale={locale} descriptor={descriptor} />
  ) : null;
}
