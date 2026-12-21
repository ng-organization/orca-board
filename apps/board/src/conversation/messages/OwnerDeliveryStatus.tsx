import type {
  MessageDeliveryState,
  MessageDeliveryTracking,
  OutboundMessageId,
} from "@orca-board/contract";
import { t, type Locale } from "@orca-board/i18n";
import type { ReactElement } from "react";
import { formatDeliveryStateLabel } from "../../agents/state/labels.ts";
import { mergeClassNames } from "../../shared/shell/class-names.ts";

export interface OwnerDeliveryStatusProps {
  readonly locale: Locale;
  readonly delivery: MessageDeliveryState | undefined;
  readonly deliveryTracking?: MessageDeliveryTracking | undefined;
  readonly retrying?: boolean | undefined;
  readonly retryMessageId?: OutboundMessageId | undefined;
  readonly onCancelRetry?: ((messageId: OutboundMessageId) => void) | undefined;
  readonly deliveryTestId: string;
  readonly isLastOwnerMessage: boolean;
}

export function OwnerDeliveryStatus(props: OwnerDeliveryStatusProps): ReactElement | null {
  const {
    locale, delivery, deliveryTracking, retrying,
    retryMessageId, onCancelRetry, deliveryTestId, isLastOwnerMessage,
  } = props;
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
            className="min-h-7 cursor-pointer touch-manipulation appearance-none rounded-md border border-solid border-border-strong bg-transparent px-2 py-0.5 font-sans text-caption leading-tight font-semibold text-text-primary hover:bg-bg-raised"
          >
            {t(locale, "conversation.delivery_retry_cancel")}
          </button>
        ) : null}
      </>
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
