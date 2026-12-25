import { t, type Locale, type LocalizedText } from "@orca-board/i18n";
import { useState, type ReactElement, type SyntheticEvent } from "react";
import { mergeClassNames } from "../shared/shell/class-names.ts";

export interface AskPageOtherProps {
  readonly locale: Locale;
  readonly placeholder: LocalizedText;
  readonly ariaLabel: LocalizedText;
  readonly submitLabel: LocalizedText;
  readonly disabled?: boolean;
  readonly onSubmit: (text: string) => void;
}

/** Free-text answer or problem report input with >=16px font size to avoid iOS zoom. */
export function AskPageOther(props: AskPageOtherProps): ReactElement {
  const { locale, placeholder, ariaLabel, submitLabel, disabled = false, onSubmit } = props;
  const [draft, setDraft] = useState("");
  const trimmed = draft.trim();
  const canSubmit = !disabled && trimmed.length > 0;

  const handleSubmit = (event: SyntheticEvent<HTMLFormElement>): void => {
    event.preventDefault();
    if (!canSubmit) return;
    onSubmit(trimmed);
    setDraft("");
  };

  return (
    <form onSubmit={handleSubmit} className="flex min-w-0 items-center gap-2">
      <input
        type="text"
        value={draft}
        disabled={disabled}
        placeholder={placeholder}
        aria-label={ariaLabel}
        onChange={(event) => { setDraft(event.target.value); }}
        className="min-h-11 min-w-0 flex-1 rounded-lg border border-border-subtle bg-bg-subtle px-3 py-2 text-body leading-compact text-text-primary placeholder:text-text-muted focus-visible:outline-2 focus-visible:-outline-offset-2 focus-visible:outline-accent disabled:opacity-60"
      />
      <button
        type="submit"
        disabled={!canSubmit}
        className={mergeClassNames(
          "min-h-11 shrink-0 cursor-pointer rounded-lg border border-accent-border bg-accent-bg px-4 text-agent font-medium text-text-primary transition-colors focus-visible:outline-2 focus-visible:-outline-offset-2 focus-visible:outline-accent",
          canSubmit ? "hover:bg-accent-bg-hover" : "cursor-not-allowed opacity-50",
        )}
      >
        {submitLabel.length > 0 ? submitLabel : t(locale, "questions.ask_submit_button")}
      </button>
    </form>
  );
}
