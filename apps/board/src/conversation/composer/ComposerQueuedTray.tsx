import { t, type Locale } from "@orca-board/i18n";
import type { ReactElement } from "react";
import { formatDeliveryStateLabel } from "../../agents/state/labels.ts";
import { mergeClassNames } from "../../shared/shell/class-names.ts";
import type { QueuedTrayItem } from "../session/conversation-queue-view.ts";

interface ComposerQueuedTrayProps {
  readonly locale: Locale;
  readonly items: readonly QueuedTrayItem[];
}

function resolveQueuedBadgeClass(
  deliveryState: QueuedTrayItem["deliveryState"],
  isLatest: boolean,
): string {
  if (deliveryState === "queued") {
    return "shrink-0 rounded-full bg-status-working-bg px-2 py-0.5 text-caption leading-tight font-semibold whitespace-nowrap text-status-working-fg";
  }
  return mergeClassNames(
    "shrink-0 text-caption leading-tight font-medium whitespace-nowrap",
    isLatest ? "text-accent" : "text-text-muted",
  );
}

function QueuedTrayCard(props: {
  readonly locale: Locale;
  readonly item: QueuedTrayItem;
  readonly isLatest: boolean;
}): ReactElement {
  const { locale, item, isLatest } = props;
  const stacked = item.text.includes("\n") || item.text.length > 26;
  return (
    <article
      className={mergeClassNames(
        "flex w-full min-w-0 shrink-0 rounded-xl bg-bg-subtle px-3 py-1.5 text-text-primary",
        stacked ? "flex-col items-start gap-1" : "items-center gap-2",
      )}
      data-testid={item.testId}
    >
      <span className="sr-only">{t(locale, "conversation.role_owner")}</span>
      <div className="flex max-w-full min-w-0 items-center gap-2">
        <span
          className={resolveQueuedBadgeClass(item.deliveryState, isLatest)}
          data-testid={item.badgeTestId}
        >
          {formatDeliveryStateLabel(locale, item.deliveryState)}
        </span>
        {stacked && item.imageCount > 0 ? (
          <span className="shrink-0 text-caption leading-tight whitespace-nowrap text-text-muted">
            {t(locale, "conversation.owner_image_count", { count: item.imageCount })}
          </span>
        ) : null}
      </div>
      {item.text.length > 0 ? (
        <p
          className={mergeClassNames(
            "m-0 min-w-0 font-sans text-caption leading-body whitespace-pre-wrap wrap-anywhere text-text-primary",
            stacked ? "w-full" : "flex-1",
          )}
        >
          {t(locale, "conversation.raw_text", { text: item.text })}
        </p>
      ) : null}
      {!stacked && item.imageCount > 0 ? (
        <span className="shrink-0 text-caption leading-body whitespace-nowrap text-text-muted">
          {t(locale, "conversation.owner_image_count", { count: item.imageCount })}
        </span>
      ) : null}
    </article>
  );
}

export function ComposerQueuedTray(
  props: ComposerQueuedTrayProps,
): ReactElement | null {
  const { locale, items } = props;
  if (items.length === 0) return null;
  return (
    <div
      className="flex max-h-56 w-full min-w-0 flex-col gap-1.5 overflow-x-hidden overflow-y-auto overscroll-y-contain"
      data-testid="composer-queued-tray"
      role="region"
      aria-label={t(locale, "conversation.composer_queued_aria")}
    >
      {items.map((item, idx) => (
        <QueuedTrayCard
          key={item.key}
          locale={locale}
          item={item}
          isLatest={idx === items.length - 1}
        />
      ))}
    </div>
  );
}
