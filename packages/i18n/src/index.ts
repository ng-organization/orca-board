import { enMessages } from "../en/index.ts";
import { enShellRecovery } from "../en/shell_recovery.ts";
import { zhCnMessages } from "../zh-CN/index.ts";
import { zhCnShellRecovery } from "../zh-CN/shell_recovery.ts";
import {
  createTranslator,
  extractPlaceholderNames,
  formatDate,
  formatNumber,
  formatRelativeTime,
  type Translator,
  type TranslatorFn,
} from "./format.ts";
import {
  SUPPORTED_LOCALES,
  defineTranslation,
  type EntryPlaceholders,
  type ExactTranslation,
  type ExtractPlaceholders,
  type Locale,
  type LocaleBundle,
  type LocaleMessages,
  type LocalizedText,
  type MessageDictionary,
  type MessageParamValue,
  type MessageParamsForEntry,
  type MessageTemplate,
  type MessageValue,
  type PluralCategory,
  type PluralTemplate,
} from "./types.ts";

export type ZhCnMessages = typeof zhCnMessages;
export type EnMessages = typeof enMessages;
export type MessageKey = Extract<keyof ZhCnMessages, string>;

export const defaultTranslator: Translator<ZhCnMessages, EnMessages> =
  createTranslator({
    "zh-CN": zhCnMessages,
    en: enMessages,
  });

export const t: TranslatorFn<ZhCnMessages, EnMessages> = defaultTranslator.t;

export {
  SUPPORTED_LOCALES,
  createTranslator,
  defineTranslation,
  enMessages,
  enShellRecovery,
  extractPlaceholderNames,
  formatDate,
  formatNumber,
  formatRelativeTime,
  zhCnMessages,
  zhCnShellRecovery,
  type EntryPlaceholders,
  type ExactTranslation,
  type ExtractPlaceholders,
  type Locale,
  type LocaleBundle,
  type LocaleMessages,
  type LocalizedText,
  type MessageDictionary,
  type MessageParamValue,
  type MessageParamsForEntry,
  type MessageTemplate,
  type MessageValue,
  type PluralCategory,
  type PluralTemplate,
  type Translator,
  type TranslatorFn,
};
