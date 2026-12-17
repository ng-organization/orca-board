import type { DeviceName, PairingShortCode } from "@orca-board/contract";
import { normalizePairingShortCode } from "@orca-board/contract";
import { t, type Locale } from "@orca-board/i18n";
import { useId, useState, type ReactElement, type SyntheticEvent } from "react";
import { mergeClassNames } from "../../shared/shell/class-names.ts";
import {
  deriveDefaultDeviceName,
  resolveSubmittedDeviceName,
  type PairingDeviceEnvironment,
} from "./device-environment.ts";

export interface PairingPageProps {
  readonly locale: Locale;
  readonly deviceEnvironment: PairingDeviceEnvironment;
  readonly customDeviceName: string | null;
  readonly onChangeDeviceName: (next: string) => void;
  readonly isSubmitting: boolean;
  readonly onToggleLocale?: () => void;
  readonly onSubmitShortCode: (
    shortCode: PairingShortCode,
    deviceName: DeviceName,
  ) => void;
  readonly onInvalidShortCode: () => void;
}

export function PairingTopBar(props: {
  readonly locale: Locale;
  readonly onToggleLocale?: (() => void) | undefined;
}): ReactElement {
  return (
    <header className={mergeClassNames("pairing-topbar")}>
      <span className="pairing-brand">{t(props.locale, "board.brand_name")}</span>
      <button
        type="button"
        className="pairing-locale-button"
        data-testid="locale-toggle"
        aria-label={t(props.locale, "board.locale_toggle_aria")}
        onClick={() => {
          props.onToggleLocale?.();
        }}
      >
        {t(props.locale, "board.locale_toggle_short")}
      </button>
    </header>
  );
}

function HomeScreenGuideCard(props: { readonly locale: Locale }): ReactElement {
  const { locale } = props;
  return (
    <section className={mergeClassNames("pairing-card", "pairing-card--guide")} data-testid="auth-required">
      <h2 className="pairing-title">{t(locale, "board.pairing_a2hs_title")}</h2>
      <p className="pairing-body">{t(locale, "board.pairing_a2hs_body")}</p>
      <ol className="pairing-steps">
        <li className="pairing-step-item">{t(locale, "board.pairing_a2hs_step_share")}</li>
        <li className="pairing-step-item">{t(locale, "board.pairing_a2hs_step_add")}</li>
        <li className="pairing-step-item">{t(locale, "board.pairing_a2hs_step_open")}</li>
      </ol>
    </section>
  );
}

function ShortCodePairingForm(props: PairingPageProps): ReactElement {
  const [shortCodeInput, setShortCodeInput] = useState<string>("");
  const shortCodeInputId = useId();
  const deviceNameInputId = useId();
  const defaultDeviceName = deriveDefaultDeviceName(props.locale, props.deviceEnvironment);
  const displayedDeviceName = props.customDeviceName ?? defaultDeviceName;

  const handleSubmit = (event: SyntheticEvent<HTMLFormElement>): void => {
    event.preventDefault();
    if (props.isSubmitting) return;
    const normalized = normalizePairingShortCode(shortCodeInput);
    if (normalized === null) {
      props.onInvalidShortCode();
      return;
    }
    props.onSubmitShortCode(
      normalized,
      resolveSubmittedDeviceName(displayedDeviceName, defaultDeviceName),
    );
  };

  return (
    <form className="pairing-form" onSubmit={handleSubmit} noValidate>
      <div className="pairing-field">
        <label className="pairing-field-label" htmlFor={shortCodeInputId}>
          {t(props.locale, "board.pairing_short_code_label")}
        </label>
        <input
          id={shortCodeInputId} type="text" className="pairing-input pairing-input--code"
          inputMode="text" autoCapitalize="characters" autoComplete="one-time-code"
          autoCorrect="off" spellCheck={false} maxLength={32}
          placeholder={t(props.locale, "board.pairing_short_code_placeholder")}
          value={shortCodeInput} disabled={props.isSubmitting}
          onChange={(event) => { setShortCodeInput(event.target.value); }}
        />
      </div>
      <div className="pairing-field">
        <label className="pairing-field-label" htmlFor={deviceNameInputId}>
          {t(props.locale, "board.pairing_device_name_label")}
        </label>
        <input
          id={deviceNameInputId} type="text" className="pairing-input"
          autoComplete="off" maxLength={120}
          placeholder={t(props.locale, "board.pairing_device_name_placeholder")}
          value={displayedDeviceName} disabled={props.isSubmitting}
          onChange={(event) => { props.onChangeDeviceName(event.target.value); }}
        />
      </div>
      <button type="submit" className="primary-button pairing-submit-button" disabled={props.isSubmitting}>
        {props.isSubmitting ? t(props.locale, "board.pairing_submitting") : t(props.locale, "board.pairing_submit")}
      </button>
    </form>
  );
}

export function PairingPage(props: PairingPageProps): ReactElement {
  return (
    <div className="pairing-page-shell">
      <PairingTopBar locale={props.locale} onToggleLocale={props.onToggleLocale} />
      {props.deviceEnvironment.requiresHomeScreenGuide ? (
        <HomeScreenGuideCard locale={props.locale} />
      ) : (
        <section className="pairing-card" data-testid="auth-required">
          <h2 className="pairing-title">{t(props.locale, "board.pairing_title")}</h2>
          <p className="pairing-body">{t(props.locale, "board.pairing_body")}</p>
          <ShortCodePairingForm {...props} />
        </section>
      )}
    </div>
  );
}
