import type { DeviceName, PairingShortCode } from "@orca-board/contract";
import { normalizePairingShortCode } from "@orca-board/contract";
import { t, type Locale } from "@orca-board/i18n";
import { useEffect, useId, useState, type ReactElement, type SyntheticEvent } from "react";
import type { BoardApiErrorCode } from "../../shared/api/api-client.ts";
import { mergeClassNames } from "../../shared/shell/class-names.ts";
import { isTypableActiveElement, subscribeForegroundResume } from "../../shared/shell/foreground-resume.ts";
import { isPinchZoomed, type ViewportWindowLike } from "../../shared/shell/visual-viewport.ts";
import {
  HomeScreenGuideCard,
  PairingExchangingCard,
  PairingInlineAlert,
  PairingSuccessCard,
  PairingTopBar,
} from "./PairingStateCard.tsx";
import {
  deriveDefaultDeviceName,
  resolveSubmittedDeviceName,
  type PairingDeviceEnvironment,
} from "./device-environment.ts";

export type PairingViewMode =
  | { readonly kind: "form" }
  | {
      readonly kind: "exchanging";
      readonly deviceName: string;
      readonly formattedShortCode: string | null;
    }
  | { readonly kind: "succeeded"; readonly deviceName: string };

export interface PairingPageProps {
  readonly locale: Locale;
  readonly deviceEnvironment: PairingDeviceEnvironment;
  readonly customDeviceName: string | null;
  readonly onChangeDeviceName: (next: string) => void;
  readonly isSubmitting: boolean;
  readonly viewMode?: PairingViewMode | undefined;
  readonly activeError?: BoardApiErrorCode | null | undefined;
  readonly rateLimitRetrySeconds?: number | null | undefined;
  readonly onToggleLocale?: () => void;
  readonly onEnterBoard?: () => void;
  readonly onSubmitShortCode: (shortCode: PairingShortCode, deviceName: DeviceName) => void;
  readonly onInvalidShortCode: () => void;
}

function isKeyboardViewportShrunk(win: ViewportWindowLike): boolean {
  const vv = win.visualViewport ?? null;
  return vv !== null && win.innerHeight - vv.height > 40;
}

function bindKeyboardCloseScrollReset(win: ViewportWindowLike, doc: Document): () => void {
  let staleUntilResize = false;

  const maybeResetScroll = (): void => {
    if (isPinchZoomed(win)) return;
    if (isTypableActiveElement(doc)) {
      staleUntilResize = false;
      return;
    }
    const keyboardShrunk = isKeyboardViewportShrunk(win);
    if (!keyboardShrunk) {
      staleUntilResize = false;
    }
    if (keyboardShrunk && !staleUntilResize) return;
    if (win.scrollY > 0 && doc.documentElement.scrollHeight <= win.innerHeight + 2) {
      win.scrollTo(0, 0);
    }
  };

  const handleForegroundResume = (): void => {
    staleUntilResize = !isPinchZoomed(win) && !isTypableActiveElement(doc);
    maybeResetScroll();
  };

  const handleFocusIn = (): void => {
    if (isTypableActiveElement(doc)) {
      staleUntilResize = false;
    }
  };

  const handleVvResize = (): void => {
    staleUntilResize = false;
    maybeResetScroll();
  };

  const vv = win.visualViewport ?? null;
  const unsubscribeForeground = subscribeForegroundResume(
    win,
    doc,
    handleForegroundResume,
    maybeResetScroll,
  );
  win.addEventListener("focusin", handleFocusIn);
  win.addEventListener("focusout", maybeResetScroll);
  vv?.addEventListener("resize", handleVvResize);
  return () => {
    unsubscribeForeground();
    win.removeEventListener("focusin", handleFocusIn);
    win.removeEventListener("focusout", maybeResetScroll);
    vv?.removeEventListener("resize", handleVvResize);
  };
}

function useKeyboardCloseScrollReset(): void {
  useEffect(() => {
    if (typeof window === "undefined") return undefined;
    return bindKeyboardCloseScrollReset(window, document);
  }, []);
}

function ShortCodeField(props: {
  readonly locale: Locale;
  readonly value: string;
  readonly disabled: boolean;
  readonly isInvalidCodeError: boolean;
  readonly onChange: (next: string) => void;
}): ReactElement {
  const inputId = useId();
  return (
    <div className="flex min-w-0 flex-col gap-1.5">
      <div className="flex min-w-0 items-baseline justify-between gap-2">
        <label className="text-caption leading-tight font-semibold wrap-anywhere text-text-secondary" htmlFor={inputId}>
          {t(props.locale, "board.pairing_short_code_label")}
        </label>
        {props.isInvalidCodeError ? (
          <span className="shrink-0 text-caption leading-tight font-medium text-danger-fg">
            {t(props.locale, "board.pairing_short_code_expired_hint")}
          </span>
        ) : null}
      </div>
      <input
        id={inputId}
        type="text"
        inputMode="text"
        autoCapitalize="characters"
        autoComplete="one-time-code"
        autoCorrect="off"
        spellCheck={false}
        maxLength={32}
        placeholder={t(props.locale, "board.pairing_short_code_placeholder")}
        value={props.value}
        disabled={props.disabled}
        onChange={(event) => { props.onChange(event.target.value); }}
        className={mergeClassNames(
          "w-full min-w-0 rounded-xl border bg-bg-page px-3 py-2 font-mono text-body leading-body font-bold tracking-widest text-text-primary placeholder:font-normal placeholder:tracking-normal placeholder:text-text-muted focus:border-accent focus:outline-none disabled:cursor-not-allowed disabled:opacity-60",
          props.isInvalidCodeError ? "border-danger-border bg-danger-bg" : "border-border-subtle",
        )}
      />
    </div>
  );
}

function DeviceNameField(props: {
  readonly locale: Locale;
  readonly value: string;
  readonly disabled: boolean;
  readonly onChange: (next: string) => void;
}): ReactElement {
  const inputId = useId();
  return (
    <div className="flex min-w-0 flex-col gap-1.5">
      <div className="flex min-w-0 items-baseline justify-between gap-2">
        <label className="text-caption leading-tight font-semibold wrap-anywhere text-text-secondary" htmlFor={inputId}>
          {t(props.locale, "board.pairing_device_name_label")}
        </label>
        <span className="shrink-0 text-caption leading-tight text-text-muted">
          {t(props.locale, "board.pairing_device_name_hint")}
        </span>
      </div>
      <input
        id={inputId}
        type="text"
        autoComplete="off"
        maxLength={120}
        placeholder={t(props.locale, "board.pairing_device_name_placeholder")}
        value={props.value}
        disabled={props.disabled}
        onChange={(event) => { props.onChange(event.target.value); }}
        className="w-full min-w-0 rounded-xl border border-border-subtle bg-bg-page px-3 py-2 font-sans text-body leading-body text-text-primary placeholder:text-text-muted focus:border-accent focus:outline-none disabled:cursor-not-allowed disabled:opacity-60"
      />
    </div>
  );
}

function ShortCodePairingForm(props: {
  readonly page: PairingPageProps;
  readonly shortCodeInput: string;
  readonly onChangeShortCodeInput: (next: string) => void;
}): ReactElement {
  const { page } = props;
  const defaultDeviceName = deriveDefaultDeviceName(page.locale, page.deviceEnvironment);
  const displayedDeviceName = page.customDeviceName ?? defaultDeviceName;
  const activeError = page.activeError ?? null;

  const handleSubmit = (event: SyntheticEvent<HTMLFormElement>): void => {
    event.preventDefault();
    if (page.isSubmitting) return;
    const normalized = normalizePairingShortCode(props.shortCodeInput);
    if (normalized === null) {
      page.onInvalidShortCode();
      return;
    }
    page.onSubmitShortCode(normalized, resolveSubmittedDeviceName(displayedDeviceName, defaultDeviceName));
  };

  const submitLabel = page.isSubmitting
    ? t(page.locale, "board.pairing_submitting")
    : activeError !== null
      ? t(page.locale, "board.pairing_submit_retry")
      : t(page.locale, "board.pairing_submit");

  return (
    <form className="flex min-w-0 flex-col gap-3 rounded-xl bg-bg-surface p-4" onSubmit={handleSubmit} noValidate>
      <ShortCodeField
        locale={page.locale} value={props.shortCodeInput} disabled={page.isSubmitting}
        isInvalidCodeError={activeError === "INVALID_ONE_TIME_CODE"} onChange={props.onChangeShortCodeInput}
      />
      <DeviceNameField
        locale={page.locale} value={displayedDeviceName}
        disabled={page.isSubmitting} onChange={page.onChangeDeviceName}
      />
      <button
        type="submit"
        disabled={page.isSubmitting}
        className="mt-1 inline-flex w-full cursor-pointer items-center justify-center rounded-xl border-0 bg-text-primary px-4 py-2 text-agent leading-body font-semibold text-bg-page hover:opacity-90 disabled:cursor-not-allowed disabled:opacity-50"
      >
        {submitLabel}
      </button>
    </form>
  );
}

function PairingFormSection(props: {
  readonly page: PairingPageProps;
  readonly alertNode: ReactElement | null;
  readonly shortCodeInput: string;
  readonly onChangeShortCodeInput: (next: string) => void;
}): ReactElement {
  const { locale } = props.page;
  return (
    <section
      className="mx-auto flex w-full max-w-(--size-note-max-width) min-w-0 flex-col gap-4"
      data-testid="auth-required"
    >
      <div className="flex flex-col gap-1.5">
        <h2 className="m-0 text-project leading-tight font-bold wrap-anywhere text-text-primary">
          {t(locale, "board.pairing_title")}
        </h2>
        <p className="m-0 text-caption leading-body wrap-anywhere text-text-muted">
          {t(locale, "board.pairing_body")}
        </p>
      </div>
      {props.alertNode}
      <ShortCodePairingForm
        page={props.page} shortCodeInput={props.shortCodeInput}
        onChangeShortCodeInput={props.onChangeShortCodeInput}
      />
      <div className="flex flex-col gap-1.5 rounded-xl bg-bg-subtle px-4 py-3">
        <span className="text-caption leading-tight font-semibold text-text-secondary">
          {t(locale, "board.pairing_tips_title")}
        </span>
        <p className="m-0 text-caption leading-body wrap-anywhere text-text-muted">
          {t(locale, "board.pairing_tips_body")}
        </p>
      </div>
    </section>
  );
}

function renderPairingMainBody(
  props: PairingPageProps,
  shortCodeInput: string,
  onChangeShortCodeInput: (next: string) => void,
): ReactElement {
  const activeError = props.activeError ?? null;
  const alertNode = activeError !== null ? (
    <PairingInlineAlert locale={props.locale} errorCode={activeError} rateLimitRetrySeconds={props.rateLimitRetrySeconds} />
  ) : null;
  if (props.deviceEnvironment.requiresHomeScreenGuide) {
    return (
      <div className="mx-auto flex w-full max-w-(--size-note-max-width) min-w-0 flex-col gap-3">
        {alertNode}
        <HomeScreenGuideCard locale={props.locale} />
      </div>
    );
  }
  const mode = props.viewMode ?? { kind: "form" };
  if (mode.kind === "succeeded") {
    return <PairingSuccessCard locale={props.locale} deviceName={mode.deviceName} onEnterBoard={props.onEnterBoard} />;
  }
  if (mode.kind === "exchanging") {
    return (
      <PairingExchangingCard
        locale={props.locale} deviceName={mode.deviceName} formattedShortCode={mode.formattedShortCode}
      />
    );
  }
  return (
    <PairingFormSection
      page={props} alertNode={alertNode}
      shortCodeInput={shortCodeInput} onChangeShortCodeInput={onChangeShortCodeInput}
    />
  );
}

export function PairingPage(props: PairingPageProps): ReactElement {
  const [shortCodeInput, setShortCodeInput] = useState<string>("");
  useKeyboardCloseScrollReset();

  return (
    <div className="flex min-h-0 w-full max-w-full min-w-0 flex-1 flex-col gap-4 overflow-y-auto overscroll-y-contain">
      <PairingTopBar locale={props.locale} onToggleLocale={props.onToggleLocale} />
      {renderPairingMainBody(props, shortCodeInput, setShortCodeInput)}
    </div>
  );
}
