import { t, type Locale } from "@orca-board/i18n";
import { DEFAULT_GITLEAKS_TIMEOUT_MS } from "@orca-board/leak-scan";
import type { ServerLogger } from "../adapters/logger.ts";
import type { PushUrgency } from "../adapters/web-push-sender.ts";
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
