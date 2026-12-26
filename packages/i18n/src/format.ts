import {
  stampLocalizedText,
  type Locale,
  type LocaleBundle,
  type LocaleMessages,
  type LocalizedText,
  type MessageDictionary,
  type MessageParamValue,
  type MessageParamsForEntry,
  type MessageValue,
  type PluralCategory,
} from "./types.ts";

const PLACEHOLDER_TOKEN_PATTERN = /\{([A-Za-z][A-Za-z0-9_]*)\}/gu;

export function extractPlaceholderNames(template: string): readonly string[] {
  const names = new Set<string>();
  for (const match of template.matchAll(PLACEHOLDER_TOKEN_PATTERN)) {
    const name = match[1];
    if (name !== undefined) {
      names.add(name);
    }
  }
  return [...names].sort();
}

function selectPluralTemplate(
  locale: Locale,
  entry: Exclude<MessageValue, string>,
  params: Readonly<Record<string, MessageParamValue>> | undefined,
): string {
  const rawCount = params?.["count"];
  if (typeof rawCount !== "number" || !Number.isFinite(rawCount)) {
    throw new TypeError("Plural message requires a finite numeric 'count' parameter");
  }
  if (rawCount === 0 && entry.zero !== undefined) {
    return entry.zero;
  }
  const category: PluralCategory = new Intl.PluralRules(locale).select(rawCount);
  const selected = entry[category];
  return selected ?? entry.other;
}

function interpolateTemplate(
  template: string,
  params: Readonly<Record<string, MessageParamValue>> | undefined,
): string {
  let result = "";
  let cursor = 0;
  for (const match of template.matchAll(PLACEHOLDER_TOKEN_PATTERN)) {
    const start = match.index;
    const name = match[1];
    if (name === undefined) continue;
    const value = params?.[name];
    if (value === undefined) {
      throw new RangeError(`Missing interpolation parameter: ${name}`);
    }
    result += template.slice(cursor, start) + String(value);
    cursor = start + match[0].length;
  }
  return result + template.slice(cursor);
}

export type TranslatorFn<
  TZh extends MessageDictionary,
  TEn extends LocaleMessages<TZh>,
> = <K extends keyof TZh & keyof TEn & string>(
  locale: Locale,
  key: K,
  ...rest: MessageParamsForEntry<TZh[K], TEn[K]> extends undefined
    ? readonly []
    : readonly [params: MessageParamsForEntry<TZh[K], TEn[K]>]
) => LocalizedText;

export interface Translator<
  TZh extends MessageDictionary,
  TEn extends LocaleMessages<TZh>,
> {
  readonly t: TranslatorFn<TZh, TEn>;
  readonly hasKey: (key: string) => key is keyof TZh & keyof TEn & string;
}

export function formatDate(
  locale: Locale,
  value: Date | number,
  options?: Intl.DateTimeFormatOptions,
): LocalizedText {
  return stampLocalizedText(new Intl.DateTimeFormat(locale, options).format(value));
}

export function formatNumber(
  locale: Locale,
  value: number,
  options?: Intl.NumberFormatOptions,
): LocalizedText {
  return stampLocalizedText(new Intl.NumberFormat(locale, options).format(value));
}

export function formatRelativeTime(
  locale: Locale,
  value: number,
  unit: Intl.RelativeTimeFormatUnit,
  options?: Intl.RelativeTimeFormatOptions,
): LocalizedText {
  return stampLocalizedText(
    new Intl.RelativeTimeFormat(locale, options).format(value, unit),
  );
}

export function createTranslator<
  const TZh extends MessageDictionary,
  const TEn extends LocaleMessages<TZh>,
>(bundle: LocaleBundle<TZh, TEn>): Translator<TZh, TEn> {
  const t: TranslatorFn<TZh, TEn> = (locale, key, ...rest) => {
    const entry: MessageValue | undefined =
      locale === "zh-CN" ? bundle["zh-CN"][key] : bundle.en[key];
    if (entry === undefined) {
      throw new RangeError(`Unknown i18n message key: ${key}`);
    }
    const params: Readonly<Record<string, MessageParamValue>> | undefined = rest[0];
    const template =
      typeof entry === "string"
        ? entry
        : selectPluralTemplate(locale, entry, params);
    return stampLocalizedText(interpolateTemplate(template, params));
  };

  const hasKey = (key: string): key is keyof TZh & keyof TEn & string =>
    Object.hasOwn(bundle["zh-CN"], key) && Object.hasOwn(bundle.en, key);

  return { t, hasKey };
}
