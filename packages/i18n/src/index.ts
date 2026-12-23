import { messagePartModules } from "#message-part-modules";
import { enMessages as enBaseMessages } from "../en/index.ts";
import { enShellRecovery } from "../en/shell_recovery.ts";
import { zhCnMessages as zhCnBaseMessages } from "../zh-CN/index.ts";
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
import { assembleMessages } from "./message-parts.ts";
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

const messages = assembleMessages({ "zh-CN": zhCnBaseMessages, en: enBaseMessages }, messagePartModules);
const zhCnMessages = messages["zh-CN"];
const enMessages = messages.en;

export type ZhCnMessages = typeof zhCnMessages;
export type EnMessages = typeof enMessages;
export type MessageKey = Extract<keyof ZhCnMessages, string>;

export const defaultTranslator: Translator<ZhCnMessages, EnMessages> =
  createTranslator(messages);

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
