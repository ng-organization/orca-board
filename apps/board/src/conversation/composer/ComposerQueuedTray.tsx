import { t, type Locale } from "@orca-board/i18n";
import type { ReactElement } from "react";
import { formatDeliveryStateLabel } from "../../agents/state/labels.ts";
import type { QueuedTrayItem } from "../session/conversation-queue-view.ts";

export interface ComposerQueuedTrayProps {
  readonly locale: Locale;
  readonly items: readonly QueuedTrayItem[];
}

export function ComposerQueuedTray(
  props: ComposerQueuedTrayProps,
): ReactElement | null {
  const { locale, items } = props;
  if (items.length === 0) return null;
  return (
    <div
      className="composer-queued-tray"
      data-testid="composer-queued-tray"
      role="region"
      aria-label={t(locale, "conversation.composer_queued_aria")}
    >
      {items.map((item, idx) => {
        const isLatest = idx === items.length - 1;
        return (
          <article
            key={item.key}
            className="composer-queued-card"
            data-testid={item.testId}
          >
            <span className="chat-role-label sr-only">
              {t(locale, "conversation.role_owner")}
            </span>
            {item.text.length > 0 ? (
              <p className="composer-queued-text">
                {t(locale, "conversation.raw_text", { text: item.text })}
              </p>
            ) : null}
            <div className="composer-queued-meta">
              {item.imageCount > 0 ? (
                <span className="chat-image-count">
                  {t(locale, "conversation.owner_image_count", {
                    count: item.imageCount,
                  })}
                </span>
              ) : null}
              <span
                className={`delivery-badge delivery-badge--${item.deliveryState}${isLatest ? " delivery-badge--latest" : ""}`}
                data-testid={item.badgeTestId}
              >
                {formatDeliveryStateLabel(locale, item.deliveryState)}
              </span>
            </div>
          </article>
        );
      })}
    </div>
  );
}
