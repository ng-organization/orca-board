import type {
  MessageDeliveryState,
  MessageDeliveryTracking,
  OutboundMessageId,
} from "@orca-board/contract";
import { t, type Locale, type LocalizedText } from "@orca-board/i18n";
import type { ReactElement } from "react";
import { formatBoardApiError, formatDeliveryStateLabel } from "../../agents/state/labels.ts";
import { mergeClassNames } from "../../shared/shell/class-names.ts";
import { useOfflineNoticeShowsTailscaleHint } from "../../shared/shell/tailscale-hint-context.ts";
import type { RetryingFailureCode } from "../session/conversation-store-state.ts";

export interface OwnerDeliveryStatusProps {
  readonly locale: Locale;
  readonly delivery: MessageDeliveryState | undefined;
  readonly deliveryTracking?: MessageDeliveryTracking | undefined;
  readonly retrying?: boolean | undefined;
  readonly retryMessageId?: OutboundMessageId | undefined;
  readonly failed?: boolean | undefined;
  readonly failureCode?: RetryingFailureCode | undefined;
  readonly onCancelRetry?: ((messageId: OutboundMessageId) => void) | undefined;
  readonly deliveryTestId: string;
  readonly isLastOwnerMessage: boolean;
}

function formatFailedStatusLabel(
  locale: Locale,
  failureCode: RetryingFailureCode | undefined,
  suppressTailscaleHint: boolean,
): LocalizedText {
  if (failureCode === undefined) return t(locale, "conversation.delivery_failed");
  const reason =
    failureCode === "RETRY_EXPIRED"
      ? t(locale, "conversation.delivery_retry_timed_out")
      : formatBoardApiError(locale, failureCode, { suppressTailscaleHint });
  return t(locale, "conversation.delivery_failed_with_reason", { reason });
}

export function OwnerDeliveryStatus(props: OwnerDeliveryStatusProps): ReactElement | null {
  const {
    locale, delivery, deliveryTracking, retrying,
    retryMessageId, failed, failureCode, onCancelRetry, deliveryTestId, isLastOwnerMessage,
  } = props;
  const suppressTailscaleHint = useOfflineNoticeShowsTailscaleHint();
  if (retrying === true) {
    return (
      <>
        <span data-testid={deliveryTestId} role="status" className="bg-transparent p-0 font-medium text-status-waiting-fg">
          {t(locale, "conversation.delivery_retrying")}
        </span>
        {retryMessageId !== undefined && onCancelRetry !== undefined ? (
          <button
            type="button"
            data-testid={`cancel-retry-${retryMessageId}`}
            onClick={() => { onCancelRetry(retryMessageId); }}
            className="min-h-10 cursor-pointer touch-manipulation appearance-none rounded-md border border-solid border-border-strong bg-transparent px-3 py-1.5 font-sans text-caption leading-tight font-semibold text-text-primary hover:bg-bg-raised"
          >
            {t(locale, "conversation.delivery_retry_cancel")}
          </button>
        ) : null}
      </>
    );
  }
  if (failed === true) {
    return (
      <span data-testid={deliveryTestId} role="alert" className="bg-transparent p-0 font-medium text-danger-fg">
        {formatFailedStatusLabel(locale, failureCode, suppressTailscaleHint)}
      </span>
    );
  }
  if (deliveryTracking === "unverified") {
    return (
      <span data-testid={deliveryTestId} className="bg-transparent p-0 font-medium text-status-waiting-fg">
        {t(locale, "conversation.delivery_unverified_locate")}
      </span>
    );
  }
  if (delivery === undefined) return null;
  return (
    <span
      data-testid={deliveryTestId}
      className={mergeClassNames("bg-transparent p-0 font-medium", isLastOwnerMessage ? "text-accent" : "text-text-muted")}
    >
      {formatDeliveryStateLabel(locale, delivery)}
    </span>
  );
}
