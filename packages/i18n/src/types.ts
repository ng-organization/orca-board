declare const ORCA_LOCALIZED_TEXT_BRAND: unique symbol;

export type LocalizedText = string & {
  readonly [ORCA_LOCALIZED_TEXT_BRAND]: "LocalizedText";
};

export const SUPPORTED_LOCALES = ["zh-CN", "en"] as const;

export type Locale = (typeof SUPPORTED_LOCALES)[number];

export type PluralCategory = "zero" | "one" | "two" | "few" | "many" | "other";

export type MessageValue =
  | string
  | ({
      readonly other: string;
    } & {
      readonly [K in Exclude<PluralCategory, "other">]?: string;
    });

export type MessageDictionary = Readonly<Record<string, MessageValue>>;

export type ExtractPlaceholders<S extends string> =
  S extends `${string}{${infer Param}}${infer Rest}`
    ? Param | ExtractPlaceholders<Rest>
    : never;

type UnionToIntersection<U> = (
  U extends unknown ? (arg: U) => void : never
) extends (arg: infer I) => void
  ? I
  : never;

type RequireAllPlaceholders<P extends string> = [P] extends [never]
  ? string
  : string &
      UnionToIntersection<P extends string ? `${string}{${P}}${string}` : never>;

export type PluralTemplate<P extends string> = {
  readonly other: RequireAllPlaceholders<P>;
  readonly zero?: RequireAllPlaceholders<P>;
  readonly one?: RequireAllPlaceholders<P>;
  readonly two?: RequireAllPlaceholders<P>;
  readonly few?: RequireAllPlaceholders<P>;
  readonly many?: RequireAllPlaceholders<P>;
};

export type MessageTemplate<P extends string> =
  | RequireAllPlaceholders<P>
  | PluralTemplate<P>;

export type EntryPlaceholders<V> = V extends string
  ? ExtractPlaceholders<V>
  : V extends { readonly other: infer O extends string }
    ? ExtractPlaceholders<O>
    : never;

export type LocaleMessages<Source extends MessageDictionary> = {
  readonly [K in keyof Source]: MessageTemplate<EntryPlaceholders<Source[K]>>;
};

type PlaceholdersExact<Expected extends string, Actual extends string> = [
  Expected,
] extends [Actual]
  ? [Actual] extends [Expected]
    ? true
    : false
  : false;

type ExactValuePlaceholders<SourceVal, TargetVal> = TargetVal extends string
  ? PlaceholdersExact<
      EntryPlaceholders<SourceVal>,
      ExtractPlaceholders<TargetVal>
    > extends true
    ? TargetVal
    : {
        readonly __placeholderMismatch: {
          readonly expected: [EntryPlaceholders<SourceVal>] extends [never]
            ? "(none)"
            : EntryPlaceholders<SourceVal>;
          readonly actual: [ExtractPlaceholders<TargetVal>] extends [never]
            ? "(none)"
            : ExtractPlaceholders<TargetVal>;
        };
      }
  : TargetVal extends { readonly other: string }
    ? {
        readonly [P in keyof TargetVal]: TargetVal[P] extends string
          ? PlaceholdersExact<
              EntryPlaceholders<SourceVal>,
              ExtractPlaceholders<TargetVal[P]>
            > extends true
            ? TargetVal[P]
            : {
                readonly __placeholderMismatch: {
                  readonly expected: [EntryPlaceholders<SourceVal>] extends [never]
                    ? "(none)"
                    : EntryPlaceholders<SourceVal>;
                  readonly actual: [ExtractPlaceholders<TargetVal[P]>] extends [never]
                    ? "(none)"
                    : ExtractPlaceholders<TargetVal[P]>;
                };
              }
          : TargetVal[P];
      }
    : never;

export type ExactTranslation<
  Source extends MessageDictionary,
  Target extends Readonly<Record<keyof Source, MessageValue>>,
> = {
  readonly [K in keyof Source]: ExactValuePlaceholders<Source[K], Target[K]>;
} & {
  readonly [K in Exclude<keyof Target, keyof Source>]: never;
};

type IsPluralEntry<V> = V extends string ? false : true;

export type MessageParamValue = string | number;

export type MessageParamsForEntry<ZhEntry, EnEntry> = [
  EntryPlaceholders<ZhEntry>,
] extends [never]
  ? undefined
  : {
      readonly [P in EntryPlaceholders<ZhEntry>]: IsPluralEntry<ZhEntry> extends true
        ? P extends "count"
          ? number
          : MessageParamValue
        : IsPluralEntry<EnEntry> extends true
          ? P extends "count"
            ? number
            : MessageParamValue
          : MessageParamValue;
    };

export interface LocaleBundle<
  TZh extends MessageDictionary,
  TEn extends LocaleMessages<TZh>,
> {
  readonly "zh-CN": TZh;
  readonly en: TEn;
}

export function defineTranslation<const Source extends MessageDictionary>(): <
  const Target extends Readonly<Record<keyof Source, MessageValue>>,
>(
  messages: Target & ExactTranslation<Source, Target>,
) => Target {
  return <const Target extends Readonly<Record<keyof Source, MessageValue>>>(
    messages: Target & ExactTranslation<Source, Target>,
  ): Target => messages;
}

function assertLocalizedText(value: unknown): asserts value is LocalizedText {
  if (typeof value !== "string") {
    throw new TypeError("LocalizedText value must be a string");
  }
}

export function stampLocalizedText(value: string): LocalizedText {
  assertLocalizedText(value);
  return value;
}
