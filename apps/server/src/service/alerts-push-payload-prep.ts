import type { AlertTriggeredItem } from "@orca-board/contract";
import { t, type Locale } from "@orca-board/i18n";
import { DEFAULT_GITLEAKS_TIMEOUT_MS } from "@orca-board/leak-scan";
import type { ServerLogger } from "../adapters/logger.ts";
import type { PushUrgency, WebPushSendResult } from "../adapters/web-push-sender.ts";
import {
  buildAlertPushPayload,
  type AlertTriggeredDraft,
  type PrivateTextField,
  type PrivateTextFilter,
} from "./alert-payload-builder.ts";

/**
 * PushPrivacyFilter runs at most 2 sequential gitleaks scans per check:
 * round 1 scans input lines; round 2 scans the extracted AI program candidate when AI name hits.
 */
const PRIVACY_SCAN_MAX_ROUNDS = 2;
const PRIVACY_SCAN_TIMEOUT_MS = DEFAULT_GITLEAKS_TIMEOUT_MS * PRIVACY_SCAN_MAX_ROUNDS;

interface PreparedPushPayload {
  readonly serialized: string;
  readonly urgency: Extract<PushUrgency, "normal" | "high">;
}

export type PreparedOutcome =
  | { readonly ok: true; readonly value: PreparedPushPayload }
  | { readonly ok: false; readonly reason: string };

export type DeviceDeliveryOutcome =
  | { readonly kind: "sent"; readonly result: WebPushSendResult }
  | { readonly kind: "skipped" }
  | { readonly kind: "error"; readonly reason: string };

function neutralTextForField(locale: Locale, field: PrivateTextField): string {
  return t(locale, field === "projectName" ? "common.neutral_project_name" : "common.neutral_ai_name");
}

function invokeFilterAsPromise(
  baseFilter: PrivateTextFilter,
  text: string,
  field: PrivateTextField,
): Promise<string> {
  try {
    return Promise.resolve(baseFilter(text, field));
  } catch (err: unknown) {
    return Promise.reject(err instanceof Error ? err : new Error(String(err)));
  }
}

export function createTimedPrivateTextFilter(params: {
  readonly baseFilter: PrivateTextFilter;
  readonly locale: Locale;
  readonly logger: ServerLogger;
  readonly getCancelSignal: () => AbortSignal;
}): (text: string, field: PrivateTextField) => Promise<string> {
  return (text: string, field: PrivateTextField): Promise<string> => {
    const cancelSignal = params.getCancelSignal();
    const fallback = neutralTextForField(params.locale, field);
    if (cancelSignal.aborted) return Promise.resolve(fallback);

    return new Promise<string>((resolve) => {
      let settled = false;
      const finish = (value: string): void => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        cancelSignal.removeEventListener("abort", onAbort);
        resolve(value);
      };
      const onAbort = (): void => {
        finish(fallback);
      };
      const timer = setTimeout(() => {
        if (settled) return;
        params.logger.warn("push_privacy_filter_degraded", { reason: "scanner_timeout" });
        finish(fallback);
      }, PRIVACY_SCAN_TIMEOUT_MS);
      cancelSignal.addEventListener("abort", onAbort, { once: true });

      invokeFilterAsPromise(params.baseFilter, text, field).then(
        (filtered) => {
          finish(filtered);
        },
        (err: unknown) => {
          const errorKind = err instanceof Error ? err.name : "non_error";
          if (!settled && !cancelSignal.aborted) {
            params.logger.warn("push_privacy_filter_degraded", { reason: "scanner_exception", errorKind });
          } else if (!cancelSignal.aborted) {
            params.logger.debug("push_privacy_filter_late_error", { errorKind });
          }
          finish(fallback);
        },
      );
    });
  };
}

export async function preparePushPayloadSafe(
  enriched: AlertTriggeredDraft,
  locale: Locale,
  filterPrivateText: PrivateTextFilter,
): Promise<PreparedOutcome> {
  try {
    const payload = await buildAlertPushPayload(enriched, { locale, filterPrivateText });
    return {
      ok: true,
      value: {
        serialized: JSON.stringify(payload),
        urgency: enriched.severity === "new_reply" ? "normal" : "high",
      },
    };
  } catch (err: unknown) {
    return { ok: false, reason: err instanceof Error ? err.message : String(err) };
  }
}

function recordDeliveredWebPush(
  outcomes: readonly DeviceDeliveryOutcome[],
  draft: AlertTriggeredDraft,
  logger: ServerLogger,
  onDelivered?: (items: readonly AlertTriggeredItem[]) => void,
): void {
  let deliveredCount = 0;
  for (const outcome of outcomes) {
    if (outcome.kind === "error") {
      logger.warn("alerts_web_push_delivery_error", { reason: outcome.reason });
    } else if (outcome.kind === "sent" && outcome.result.status === "ok") {
      deliveredCount += 1;
    }
  }
  if (deliveredCount === 0) return;
  onDelivered?.(draft.items);
  logger.operation("alerts_web_push_sent", {
    severity: draft.severity,
    merged: draft.merged,
    agentId: draft.merged ? null : (draft.items[0]?.agentId ?? null),
    deviceCount: deliveredCount,
  });
}

export function logPushDispatchFailure(
  logger: ServerLogger,
  isClosed: boolean,
  err: unknown,
): void {
  const reason = err instanceof Error ? err.message : String(err);
  if (isClosed) {
    logger.debug("alerts_web_push_dispatch_aborted", { reason });
  } else {
    logger.warn("alerts_web_push_dispatch_failed", { reason });
  }
}

export async function finalizePreparedAlertDelivery(params: {
  readonly isClosed: () => boolean;
  readonly logger: ServerLogger;
  readonly enriched: AlertTriggeredDraft;
  readonly preparedPromise: Promise<PreparedOutcome>;
  readonly outcomePromises: readonly Promise<DeviceDeliveryOutcome>[];
  readonly onDelivered?: (items: readonly AlertTriggeredItem[]) => void;
}): Promise<void> {
  const [prepared, outcomes] = await Promise.all([
    params.preparedPromise,
    Promise.all(params.outcomePromises),
  ]);
  if (params.isClosed()) return;
  if (!prepared.ok) {
    params.logger.warn("alerts_web_push_dispatch_failed", { reason: prepared.reason });
    return;
  }
  recordDeliveredWebPush(outcomes, params.enriched, params.logger, params.onDelivered);
}
