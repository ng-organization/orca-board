import { t, type Locale } from "@orca-board/i18n";
import type { ReactElement } from "react";
import { mergeClassNames } from "../../shared/shell/class-names.ts";
import type { ComposerQuote } from "./composer-quote-format.ts";

function QuoteRemoveIcon(): ReactElement {
  return (
    <svg aria-hidden="true" viewBox="0 0 12 12" fill="none" className="size-3 shrink-0">
      <path d="M2.5 2.5L9.5 9.5M9.5 2.5L2.5 9.5" stroke="currentColor" strokeWidth="1.5" strokeLinecap="round" />
    </svg>
  );
}

function ComposerQuoteCard(props: {
  readonly locale: Locale;
  readonly quote: ComposerQuote;
  readonly index: number;
  readonly disabled: boolean;
  readonly onRemove: (index: number) => void;
}): ReactElement {
  const { locale, quote, index, disabled, onRemove } = props;
  return (
    <div
      className={mergeClassNames(
        "flex w-full min-w-0 items-start gap-1.5 rounded-md border border-l-2 border-border-subtle border-l-accent-border py-1 pr-1.5 pl-2 text-text-secondary",
        quote.fromCode ? "bg-terminal-bg" : "bg-bg-subtle",
      )}
      data-testid={`composer-quote-${String(index)}`}
    >
      <p
        className={mergeClassNames(
          "m-0 line-clamp-3 min-w-0 flex-1 text-caption leading-body whitespace-pre-wrap wrap-anywhere",
          quote.fromCode ? "font-mono text-terminal-fg" : "font-sans",
        )}
        title={t(locale, "conversation.raw_text", { text: quote.text })}
      >
        {t(locale, "conversation.raw_text", { text: quote.text })}
      </p>
      <button
        type="button"
        className="inline-flex shrink-0 cursor-pointer items-center justify-center rounded-sm border-0 bg-transparent p-1 text-text-muted hover:bg-bg-raised-hover hover:text-text-primary disabled:cursor-not-allowed disabled:opacity-45"
        disabled={disabled}
        aria-label={t(locale, "conversation.composer_remove_quote_aria")}
        onClick={() => { onRemove(index); }}
      >
        <QuoteRemoveIcon />
      </button>
    </div>
  );
}

export function ComposerQuoteStrip(props: {
  readonly locale: Locale;
  readonly quotes: readonly ComposerQuote[];
  readonly disabled: boolean;
  readonly onRemoveQuote: (index: number) => void;
}): ReactElement | null {
  if (props.quotes.length === 0) return null;
  const seenCounts = new Map<string, number>();
  const keyedQuotes = props.quotes.map((quote, index) => {
    const baseKey = `${quote.fromCode ? "code" : "text"}:${quote.text}`;
    const occurrence = seenCounts.get(baseKey) ?? 0;
    seenCounts.set(baseKey, occurrence + 1);
    return { quote, index, key: `${baseKey}#${String(occurrence)}` };
  });
  return (
    <div
      className="flex max-h-48 w-full min-w-0 flex-col gap-1 overflow-x-hidden overflow-y-auto overscroll-y-contain"
      data-testid="composer-quote-strip"
      role="region"
      aria-label={t(props.locale, "conversation.composer_quotes_aria")}
    >
      {keyedQuotes.map(({ quote, index, key }) => (
        <ComposerQuoteCard
          key={key}
          locale={props.locale}
          quote={quote}
          index={index}
          disabled={props.disabled}
          onRemove={props.onRemoveQuote}
        />
      ))}
    </div>
  );
}
