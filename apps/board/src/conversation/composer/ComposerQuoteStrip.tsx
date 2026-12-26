import { t, type Locale } from "@orca-board/i18n";
import type { ReactElement } from "react";
import {
  extractQuotePreviewLine,
  type ComposerQuote,
} from "./composer-quote-format.ts";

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
  const previewLine = extractQuotePreviewLine(quote.text);
  return (
    <div
      className="flex w-full min-w-0 items-center gap-2 rounded-xl border border-solid border-border-subtle bg-bg-subtle py-0 pr-2 pl-3 text-text-secondary lg:py-1.5"
      data-testid={`composer-quote-${String(index)}`}
    >
      <span
        aria-hidden="true"
        className="h-3.5 w-0.5 shrink-0 rounded-full bg-accent"
      />
      <p
        className="m-0 min-w-0 flex-1 truncate text-caption leading-tight"
        title={t(locale, "conversation.raw_text", { text: quote.text })}
      >
        <span className="font-medium text-text-muted">
          {t(locale, "conversation.composer_quote_prefix")}
        </span>
        <span className={quote.fromCode ? "font-mono text-text-primary" : "font-sans text-text-primary"}>
          {t(locale, "conversation.raw_text", { text: previewLine })}
        </span>
      </p>
      <button
        type="button"
        className="inline-flex -my-px size-11 shrink-0 cursor-pointer items-center justify-center rounded-full border-0 bg-transparent p-0 text-text-muted transition-colors hover:bg-bg-raised-hover hover:text-text-primary disabled:cursor-not-allowed disabled:opacity-45 lg:my-0 lg:size-5"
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
      className="flex max-h-36 w-full min-w-0 flex-col gap-1 overflow-x-hidden overflow-y-auto overscroll-y-contain select-none"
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
