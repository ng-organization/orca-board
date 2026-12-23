import { expect } from "vitest";

const escapeRegExp = (text: string): string => text.replace(/[\\^$.*+?()[\]{}|]/gu, "\\$&");

/** 断言用的占位：整段文字含 needles 每一项、且不含 forbidden 任何一项才算相等。 */
export function textWith(needles: readonly string[], forbidden: readonly string[] = []): unknown {
  const has = needles.map((text) => `(?=[\\s\\S]*${escapeRegExp(text)})`);
  const lacks = forbidden.map((text) => `(?![\\s\\S]*${escapeRegExp(text)})`);
  const matcher: unknown = expect.stringMatching(new RegExp(`^${[...has, ...lacks].join("")}`, "u"));
  return matcher;
}

/** 「拦下」的判断结果：理由写明「已拦下」，含 needles 每一项，不回显 forbidden 任何一项。 */
export function deniedWith(needles: readonly string[], forbidden: readonly string[] = []): unknown {
  return { action: "deny", reason: textWith(["已拦下", ...needles], forbidden) };
}

/** 「放行」的判断结果。 */
export function allowedWith(stdinBytes: Buffer | null = null): unknown {
  return { action: "allow", stdinBytes };
}
