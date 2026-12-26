import { t, type Locale, type LocalizedText } from "@orca-board/i18n";
import { useEffect, useRef, useState, type ReactElement, type SyntheticEvent } from "react";
import { mergeClassNames } from "../shared/shell/class-names.ts";
import type { AskPickResult } from "./ask-page-view.ts";

export interface AskPageOtherProps {
  readonly locale: Locale;
  readonly placeholder: LocalizedText;
  readonly ariaLabel: LocalizedText;
  readonly submitLabel: LocalizedText;
  readonly disabled?: boolean;
  readonly onSubmit: (text: string) => Promise<AskPickResult>;
}

export function AskPageOther(props: AskPageOtherProps): ReactElement {
  const { locale, placeholder, ariaLabel, submitLabel, disabled = false, onSubmit } = props;
  const [draft, setDraft] = useState("");
  const mountedRef = useRef(true);
  const trimmed = draft.trim();
  const canSubmit = !disabled && trimmed.length > 0;

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
    };
  }, []);

  const handleSubmit = (event: SyntheticEvent<HTMLFormElement>): void => {
    event.preventDefault();
    if (!canSubmit) return;
    onSubmit(trimmed)
      .then((result) => {
        if (result.ok && mountedRef.current) setDraft("");
      })
      .catch((error: unknown) => {
        throw new Error("ask_page_other_submit_failed", { cause: error });
      });
  };

  return (
    <form onSubmit={handleSubmit} className="flex min-w-0 flex-wrap items-center gap-2">
      <input
        type="text"
        value={draft}
        disabled={disabled}
        placeholder={placeholder}
        aria-label={ariaLabel}
        onChange={(event) => { setDraft(event.target.value); }}
        className="min-h-11 min-w-0 flex-1 basis-52 rounded-lg border border-border-subtle bg-bg-subtle px-3 py-2 text-body leading-compact text-text-primary placeholder:text-text-muted focus-visible:outline-2 focus-visible:-outline-offset-2 focus-visible:outline-accent disabled:opacity-60"
      />
      <button
        type="submit"
        disabled={!canSubmit}
        className={mergeClassNames(
          "ml-auto min-h-11 shrink-0 cursor-pointer rounded-lg border border-accent-border bg-accent-bg px-4 text-agent font-medium text-text-primary transition-colors focus-visible:outline-2 focus-visible:-outline-offset-2 focus-visible:outline-accent",
          canSubmit ? "hover:bg-accent-bg-hover" : "cursor-not-allowed opacity-50",
        )}
      >
        {submitLabel.length > 0 ? submitLabel : t(locale, "questions.ask_submit_button")}
      </button>
    </form>
  );
}
