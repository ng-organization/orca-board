import type { Locale, MessageDictionary, MessageValue } from "./types.ts";

declare const NO_MESSAGE_PARTS_YET: unique symbol;

/**
 * Messages registered by `zh-CN/<name>.part.ts`, keyed by `<name>`. Each part file adds its own
 * line with `declare module`. The symbol slot only keeps the interface from being empty.
 */
export interface ZhCnMessageParts {
  readonly [NO_MESSAGE_PARTS_YET]?: never;
}

/** Same as `ZhCnMessageParts`, for `en/<name>.part.ts`. */
export interface EnMessageParts {
  readonly [NO_MESSAGE_PARTS_YET]?: never;
}

/** A message part file, loaded but not checked yet. */
export interface MessagePartModule {
  /** Path relative to the package directory, such as `zh-CN/notice.part.ts`. */
  readonly file: string;
  readonly module: unknown;
}

type PartNames<Registry> = Extract<keyof Registry, string>;

/** The base dictionary type with every registered part merged in. */
type WithParts<Base, Registry> = (
  | ((dictionary: Base) => void)
  | { [Name in PartNames<Registry>]: (dictionary: Registry[Name]) => void }[PartNames<Registry>]
) extends (dictionary: infer Merged) => void
  ? Merged
  : never;

export interface AssembledMessages<
  ZhCn extends MessageDictionary,
  En extends MessageDictionary,
> {
  readonly "zh-CN": WithParts<ZhCn, ZhCnMessageParts>;
  readonly en: WithParts<En, EnMessageParts>;
}

interface LocaleParts {
  /** Part name (`notice` for `en/notice.part.ts`) to its messages. */
  readonly parts: ReadonlyMap<string, MessageDictionary>;
  readonly merged: MessageDictionary;
}

function toPartFile(locale: Locale, name: string): string {
  return `${locale}/${name}.part.ts`;
}

function isMessageValue(value: unknown): value is MessageValue {
  if (typeof value === "string") return true;
  return (
    typeof value === "object" &&
    value !== null &&
    typeof Reflect.get(value, "other") === "string" &&
    Object.values(value).every((template) => typeof template === "string")
  );
}

function isMessageDictionary(value: unknown): value is MessageDictionary {
  return (
    typeof value === "object" &&
    value !== null &&
    !Array.isArray(value) &&
    Object.values(value).every(isMessageValue)
  );
}

function readPart({ file, module }: MessagePartModule): MessageDictionary {
  const part: unknown =
    typeof module === "object" && module !== null ? Reflect.get(module, "part") : undefined;
  if (part === undefined) throw new Error(`Message part ${file} must export "part"`);
  if (!isMessageDictionary(part)) {
    throw new Error(`Message part ${file} must export "part" as an object of message templates`);
  }
  return part;
}

function collectLocaleParts(
  locale: Locale,
  base: MessageDictionary,
  modules: readonly MessagePartModule[],
): LocaleParts {
  const parts = new Map<string, MessageDictionary>();
  const owners = new Map<string, string>();
  for (const partModule of modules) {
    const { file } = partModule;
    if (!file.startsWith(`${locale}/`)) continue;
    const part = readPart(partModule);
    for (const key of Object.keys(part)) {
      if (Object.hasOwn(base, key)) {
        throw new Error(`Message key "${key}" in ${file} is already defined in the ${locale} dictionary`);
      }
      const owner = owners.get(key);
      if (owner !== undefined) {
        throw new Error(`Message key "${key}" is defined in both ${owner} and ${file}`);
      }
      owners.set(key, file);
    }
    parts.set(file.slice(locale.length + 1, -".part.ts".length), part);
  }
  const merged: MessageDictionary = Object.fromEntries(
    [base, ...parts.values()].flatMap((dictionary) => Object.entries(dictionary)),
  );
  return { parts, merged };
}

/** Every part and key on the `from` side must exist on the `to` side. */
function assertCovered(from: Locale, fromParts: LocaleParts, to: Locale, toParts: LocaleParts): void {
  for (const [name, part] of fromParts.parts) {
    const fromFile = toPartFile(from, name);
    const toFile = toPartFile(to, name);
    const counterpart = toParts.parts.get(name);
    if (counterpart === undefined) {
      throw new Error(`Message part ${fromFile} has no matching ${toFile}`);
    }
    const missing = Object.keys(part).filter((key) => !Object.hasOwn(counterpart, key));
    if (missing.length > 0) {
      throw new Error(`Message part ${toFile} lacks keys defined in ${fromFile}: ${missing.join(", ")}`);
    }
  }
}

/**
 * Merges the message part files into the two base dictionaries. Throws, naming the files involved,
 * when a part is malformed, lacks its other-language twin, or redefines an existing key.
 *
 * The result type comes from the parts' own `declare module` lines, which runtime code cannot see,
 * hence the looser implementation signature.
 */
export function assembleMessages<
  const ZhCn extends MessageDictionary,
  const En extends MessageDictionary,
>(
  base: { readonly "zh-CN": ZhCn; readonly en: En },
  modules: readonly MessagePartModule[],
): AssembledMessages<ZhCn, En>;
export function assembleMessages(
  base: Readonly<Record<Locale, MessageDictionary>>,
  modules: readonly MessagePartModule[],
): Readonly<Record<Locale, MessageDictionary>> {
  const zhCn = collectLocaleParts("zh-CN", base["zh-CN"], modules);
  const en = collectLocaleParts("en", base.en, modules);
  assertCovered("zh-CN", zhCn, "en", en);
  assertCovered("en", en, "zh-CN", zhCn);
  return { "zh-CN": zhCn.merged, en: en.merged };
}
