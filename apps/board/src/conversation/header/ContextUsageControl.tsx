import { Dialog as DialogPrimitive } from "@base-ui/react/dialog";
import { Popover as PopoverPrimitive } from "@base-ui/react/popover";
import type {
  AgentProvider,
  ContextUsageLevel,
  ConversationTelemetry,
  GetAgentQuotaOutput,
} from "@orca-board/contract";
import { t, type Locale, type LocalizedText } from "@orca-board/i18n";
import { useEffect, useState, useSyncExternalStore, type ReactElement } from "react";
import { questionFocus } from "../../alerts/question-focus.ts";
import { mergeClassNames } from "../../shared/shell/class-names.ts";
import type { AgentQuotaFetchFailure } from "../session/use-agent-quota.ts";
import { ContextUsageDetails } from "./ContextUsageDetails.tsx";
import {
  computeEffectiveHasHighUsage,
  formatContextTriggerAriaLabel,
  resolveContextUsageDisplay,
  type ResolvedContextUsageDisplay,
} from "./context-usage-format.ts";

export interface ContextUsageControlProps {
  readonly agentKey: string;
  readonly locale: Locale;
  readonly provider: AgentProvider | null;
  readonly telemetry: ConversationTelemetry | null;
  readonly quota: GetAgentQuotaOutput | null;
  readonly quotaFetchFailure?: AgentQuotaFetchFailure | null | undefined;
  readonly referenceNowMs: number;
  readonly onDetailsOpen?: () => void;
}

const DESKTOP_MEDIA_QUERY = "(min-width: 1024px)";

const CLOSE_BTN_CLASS =
  "inline-flex size-11 shrink-0 cursor-pointer items-center justify-center rounded-md border border-transparent bg-transparent p-0 text-text-secondary hover:border-border-strong hover:bg-bg-raised-hover hover:text-text-primary lg:size-(--size-icon-btn)";

function readDesktopViewport(): boolean {
  if (typeof window === "undefined") return false;
  return typeof window.matchMedia === "function"
    ? window.matchMedia(DESKTOP_MEDIA_QUERY).matches
    : window.innerWidth >= 1024;
}

function subscribeDesktopViewport(onStoreChange: () => void): () => void {
  if (typeof window === "undefined") return () => undefined;
  window.addEventListener("resize", onStoreChange);
  if (typeof window.matchMedia !== "function") {
    return () => { window.removeEventListener("resize", onStoreChange); };
  }
  const mql = window.matchMedia(DESKTOP_MEDIA_QUERY);
  mql.addEventListener("change", onStoreChange);
  return () => {
    window.removeEventListener("resize", onStoreChange);
    mql.removeEventListener("change", onStoreChange);
  };
}

function resolveRingArcClass(level: ContextUsageLevel): string {
  switch (level) {
    case "critical": return "stroke-danger-solid";
    case "warning": return "stroke-status-waiting-fg";
    case "normal": return "stroke-accent";
  }
}

function resolveRingLabelClass(level: ContextUsageLevel): string {
  switch (level) {
    case "critical": return "text-danger-fg";
    case "warning": return "text-status-waiting-fg";
    case "normal": return "text-text-primary";
  }
}

function CloseSheetIcon(): ReactElement {
  return (
    <svg aria-hidden="true" viewBox="0 0 24 24" fill="none" className="size-4 shrink-0">
      <path d="M6 6l12 12M18 6L6 18" stroke="currentColor" strokeWidth="2" strokeLinecap="round" />
    </svg>
  );
}

function UnreportedRingGlyph(props: { readonly locale: Locale }): ReactElement {
  return (
    <>
      <svg aria-hidden="true" viewBox="0 0 34 34" className="block size-(--size-ctx-ring) overflow-visible">
        <circle
          cx="17" cy="17" r="14.6" strokeWidth="2.1" strokeDasharray="2.6 2.4"
          className="fill-none stroke-border-strong opacity-85"
        />
      </svg>
      <span className="pointer-events-none absolute top-1/2 left-1/2 -translate-x-1/2 -translate-y-1/2 text-compact leading-none font-semibold whitespace-nowrap text-text-muted">
        {t(props.locale, "quota.window_not_reported")}
      </span>
    </>
  );
}

function ReportedRingGlyph(props: {
  readonly locale: Locale;
  readonly displayPct: number;
  readonly level: ContextUsageLevel;
}): ReactElement {
  const { locale, displayPct, level } = props;
  const tight = displayPct >= 100;
  return (
    <>
      <svg aria-hidden="true" viewBox="0 0 34 34" className="block size-(--size-ctx-ring) overflow-visible">
        <circle cx="17" cy="17" r="14.6" strokeWidth="2.1" className="fill-none stroke-border-strong" />
        <circle
          cx="17" cy="17" r="14.6" pathLength={100} strokeWidth="2.2" strokeLinecap="round"
          strokeDasharray="100" strokeDashoffset={100 - displayPct} transform="rotate(-90 17 17)"
          className={mergeClassNames("fill-none", resolveRingArcClass(level))}
        />
      </svg>
      <span
        className={mergeClassNames(
          "pointer-events-none absolute top-1/2 left-1/2 -translate-x-1/2 -translate-y-1/2 leading-none font-semibold whitespace-nowrap tabular-nums",
          tight ? "text-ring-pct-tight tracking-tighter" : "text-ring-pct tracking-tight",
          resolveRingLabelClass(level),
        )}
      >
        {t(locale, "quota.window_pct", { pct: displayPct })}
      </span>
    </>
  );
}

function ContextRingGlyph(props: {
  readonly locale: Locale;
  readonly display: ResolvedContextUsageDisplay;
}): ReactElement {
  if (props.display.kind !== "reported") {
    return <UnreportedRingGlyph locale={props.locale} />;
  }
  return (
    <ReportedRingGlyph
      locale={props.locale}
      displayPct={props.display.displayPct}
      level={props.display.level}
    />
  );
}

function triggerClassName(open: boolean): string {
  return mergeClassNames(
    "relative inline-flex size-11 shrink-0 cursor-pointer items-center justify-center rounded-md border p-0 select-none hover:border-border-strong hover:bg-bg-raised-hover lg:size-(--size-icon-btn)",
    open ? "border-border-strong bg-bg-raised" : "border-transparent bg-transparent",
  );
}

function QuotaAlertDot(props: { readonly visible: boolean; readonly open: boolean }): ReactElement | null {
  if (!props.visible) return null;
  return (
    <span
      aria-hidden="true"
      className={mergeClassNames(
        "pointer-events-none absolute top-0 right-0 size-(--size-ctx-quota-dot) rounded-full border-2 bg-danger-fg",
        props.open ? "border-bg-raised" : "border-bg-page",
      )}
    />
  );
}

interface OverlayCommonProps {
  readonly open: boolean;
  readonly onOpenChange: (nextOpen: boolean) => void;
  readonly triggerAria: LocalizedText;
  readonly sheetTitle: LocalizedText;
  readonly closeLabel: LocalizedText;
  readonly hasHighQuota: boolean;
  readonly display: ResolvedContextUsageDisplay;
  readonly detailProps: Omit<ContextUsageControlProps, "agentKey">;
}

function DesktopContextPopover(props: OverlayCommonProps): ReactElement {
  const { open, onOpenChange, triggerAria, sheetTitle, closeLabel, hasHighQuota, display, detailProps } = props;
  return (
    <PopoverPrimitive.Root open={open} onOpenChange={onOpenChange}>
      <div className="relative inline-flex shrink-0">
        <PopoverPrimitive.Trigger aria-label={triggerAria} title={triggerAria} className={triggerClassName(open)}>
          <ContextRingGlyph locale={detailProps.locale} display={display} />
        </PopoverPrimitive.Trigger>
        <QuotaAlertDot visible={hasHighQuota} open={open} />
      </div>
      <PopoverPrimitive.Portal>
        <PopoverPrimitive.Positioner side="bottom" align="end" sideOffset={6} className="z-50 outline-none">
          <PopoverPrimitive.Popup className="flex w-(--size-ctx-popover-width) max-w-full flex-col gap-3 rounded-xl border border-border-strong bg-bg-raised p-3 text-text-primary shadow-card outline-none">
            <div className="flex items-center justify-between gap-2">
              <PopoverPrimitive.Title className="m-0 text-agent leading-tight font-semibold text-text-primary">
                {sheetTitle}
              </PopoverPrimitive.Title>
              <PopoverPrimitive.Close aria-label={closeLabel} title={closeLabel} className={CLOSE_BTN_CLASS}>
                <CloseSheetIcon />
              </PopoverPrimitive.Close>
            </div>
            <ContextUsageDetails {...detailProps} />
          </PopoverPrimitive.Popup>
        </PopoverPrimitive.Positioner>
      </PopoverPrimitive.Portal>
    </PopoverPrimitive.Root>
  );
}

function MobileContextBottomSheet(props: OverlayCommonProps): ReactElement {
  const { open, onOpenChange, triggerAria, sheetTitle, closeLabel, hasHighQuota, display, detailProps } = props;
  return (
    <DialogPrimitive.Root open={open} onOpenChange={onOpenChange} modal>
      <div className="relative inline-flex shrink-0">
        <DialogPrimitive.Trigger aria-label={triggerAria} title={triggerAria} className={triggerClassName(open)}>
          <ContextRingGlyph locale={detailProps.locale} display={display} />
        </DialogPrimitive.Trigger>
        <QuotaAlertDot visible={hasHighQuota} open={open} />
      </div>
      <DialogPrimitive.Portal>
        <DialogPrimitive.Backdrop className="fixed inset-0 z-40 bg-shadow" />
        <DialogPrimitive.Popup className="fixed inset-x-0 bottom-0 z-50 flex max-h-(--size-ctx-sheet-max-height) w-full max-w-full flex-col overflow-x-hidden overflow-y-auto overscroll-contain rounded-t-xl border-t border-border-strong bg-bg-surface px-4 pt-3 pb-0 text-text-primary shadow-card outline-none">
          <div className="flex flex-col gap-3">
            <div className="flex items-center justify-between gap-2">
              <DialogPrimitive.Title className="m-0 text-agent leading-tight font-semibold text-text-primary">
                {sheetTitle}
              </DialogPrimitive.Title>
              <DialogPrimitive.Close aria-label={closeLabel} title={closeLabel} className={CLOSE_BTN_CLASS}>
                <CloseSheetIcon />
              </DialogPrimitive.Close>
            </div>
            <ContextUsageDetails {...detailProps} />
          </div>
          <div aria-hidden="true" className="h-(--size-ctx-sheet-safe-bottom) w-full shrink-0" />
        </DialogPrimitive.Popup>
      </DialogPrimitive.Portal>
    </DialogPrimitive.Root>
  );
}

const MAX_BOUNDARY_TIMER_MS = 86_400_000;

function useQuotaBoundaryNowMs(
  referenceNowMs: number,
  quota: GetAgentQuotaOutput | null,
): number {
  const [reached, setReached] = useState<{ readonly base: number; readonly now: number } | null>(null);
  useEffect(() => {
    if (quota?.source !== "session_self_reported" || !Number.isFinite(referenceNowMs) || referenceNowMs <= 0) {
      return;
    }
    const candidates: number[] = [];
    for (const iso of [
      quota.staleAt ?? null,
      quota.fiveHour?.status === "measured" ? quota.fiveHour.resetsAt : null,
      quota.sevenDay?.status === "measured" ? quota.sevenDay.resetsAt : null,
    ]) {
      if (typeof iso !== "string") continue;
      const ms = Date.parse(iso);
      if (Number.isFinite(ms) && ms > referenceNowMs) candidates.push(ms);
    }
    if (candidates.length === 0) return;
    const nextMs = Math.min(...candidates);
    const delayMs = nextMs - referenceNowMs + 1;
    if (delayMs > MAX_BOUNDARY_TIMER_MS) return;
    const timer = globalThis.setTimeout(() => {
      setReached({ base: referenceNowMs, now: nextMs + 1 });
    }, delayMs);
    return () => {
      globalThis.clearTimeout(timer);
    };
  }, [referenceNowMs, quota]);

  if (reached !== null && reached.base === referenceNowMs) {
    return Math.max(referenceNowMs, reached.now);
  }
  return referenceNowMs;
}

export function ContextUsageControl(props: ContextUsageControlProps): ReactElement {
  const { agentKey, locale, provider, telemetry, quota, referenceNowMs, onDetailsOpen } = props;
  const [openAgentKey, setOpenAgentKey] = useState<string | null>(null);
  const open = openAgentKey === agentKey;
  useEffect(() => questionFocus.subscribeCloseOverlays(() => { setOpenAgentKey(null); }), []);
  const isDesktop = useSyncExternalStore(subscribeDesktopViewport, readDesktopViewport, () => false);
  const effectiveNowMs = useQuotaBoundaryNowMs(referenceNowMs, quota);
  const display = resolveContextUsageDisplay(telemetry?.contextUsage, telemetry?.contextUsageMissing);
  const hasHighQuota = computeEffectiveHasHighUsage(quota, effectiveNowMs);
  const overlayProps: OverlayCommonProps = {
    open,
    onOpenChange: (nextOpen) => {
      setOpenAgentKey(nextOpen ? agentKey : null);
      if (nextOpen) onDetailsOpen?.();
    },
    triggerAria: formatContextTriggerAriaLabel(locale, display, quota, effectiveNowMs),
    sheetTitle: t(locale, "conversation.context_sheet_title"),
    closeLabel: t(locale, "conversation.context_sheet_close"),
    hasHighQuota,
    display,
    detailProps: { locale, provider, telemetry, quota, quotaFetchFailure: props.quotaFetchFailure, referenceNowMs: effectiveNowMs },
  };
  return isDesktop ? <DesktopContextPopover {...overlayProps} /> : <MobileContextBottomSheet {...overlayProps} />;
}
