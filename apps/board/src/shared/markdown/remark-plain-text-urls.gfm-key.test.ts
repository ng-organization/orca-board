import remarkGfm from "remark-gfm";
import { describe, expect, it } from "vitest";
import { remarkPlainTextUrls } from "./remark-plain-text-urls.ts";

function makeFakeGfmExtension(transforms: readonly unknown[]): object {
  return {
    enter: { literalAutolink: (): void => undefined },
    exit: { literalAutolink: (): void => undefined },
    transforms: [...transforms],
  };
}

describe("remarkPlainTextUrls 按键认 GFM literalAutolink 扩展", () => {
  it("正常挂载 remark-gfm 时恰好认出一个并摘除其 transforms", () => {
    const data: Record<string, unknown> = {};
    Reflect.apply(remarkGfm, { data: () => data }, []);
    const transformer = Reflect.apply(remarkPlainTextUrls, { data: () => data }, []);
    expect(typeof transformer).toBe("function");

    const fme = data["fromMarkdownExtensions"];
    const found: object[] = [];
    const walk = (ext: unknown): void => {
      if (Array.isArray(ext)) {
        for (const item of ext) walk(item);
        return;
      }
      if (typeof ext !== "object" || ext === null) return;
      const enter: unknown = Reflect.get(ext, "enter");
      if (typeof enter === "object" && enter !== null && Object.hasOwn(enter, "literalAutolink")) {
        found.push(ext);
      }
    };
    walk(fme);
    expect(found).toHaveLength(1);
    const first = found[0];
    if (first === undefined) throw new Error("expected matched extension");
    expect(Reflect.get(first, "transforms")).toEqual([]);
  });

  it("找不到 literalAutolink 扩展时直接抛错，不悄悄跳过", () => {
    const data: Record<string, unknown> = {
      fromMarkdownExtensions: [{ enter: { otherToken: (): void => undefined }, transforms: [() => undefined] }],
    };
    expect(() => Reflect.apply(remarkPlainTextUrls, { data: () => data }, [])).toThrow(/literalAutolink/u);
  });

  it("找到多个 literalAutolink 扩展时直接抛错，不悄悄跳过", () => {
    const data: Record<string, unknown> = {
      fromMarkdownExtensions: [
        makeFakeGfmExtension([() => undefined]),
        makeFakeGfmExtension([() => undefined]),
      ],
    };
    expect(() => Reflect.apply(remarkPlainTextUrls, { data: () => data }, [])).toThrow(/2/u);
  });

  it("匹配到的扩展里 transforms 不是恰好一个函数时直接抛错", () => {
    const zeroData: Record<string, unknown> = {
      fromMarkdownExtensions: [makeFakeGfmExtension([])],
    };
    expect(() => Reflect.apply(remarkPlainTextUrls, { data: () => zeroData }, [])).toThrow(/0/u);

    const twoData: Record<string, unknown> = {
      fromMarkdownExtensions: [makeFakeGfmExtension([() => undefined, () => undefined])],
    };
    expect(() => Reflect.apply(remarkPlainTextUrls, { data: () => twoData }, [])).toThrow(/2/u);
  });
});
