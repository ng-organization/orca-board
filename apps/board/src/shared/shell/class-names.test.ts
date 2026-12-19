import { expect, it } from "vitest";
import { mergeClassNames } from "./class-names.ts";

// #641 验收标准第 1 条（合并类名）：自定义字号不与颜色冲突，自定义圆角/行高/阴影后写胜出，支持条件拼接。

it("#641 验收 1（合并类名）：text-body text-text-primary 字号不被吃掉，自定义字号与颜色共存且同组字号后写胜出", () => {
  const fromArgs = mergeClassNames("text-body", "text-text-primary").split(/\s+/u);
  expect(fromArgs, "分开传参时保留 text-body 与 text-text-primary").toEqual(
    expect.arrayContaining(["text-body", "text-text-primary"]),
  );

  const fromSingle = mergeClassNames("text-body text-text-primary").split(/\s+/u);
  expect(fromSingle, "单串传参时保留 text-body 与 text-text-primary").toEqual(
    expect.arrayContaining(["text-body", "text-text-primary"]),
  );

  const projectTokens = mergeClassNames("text-project", "text-text-secondary").split(/\s+/u);
  expect(projectTokens, "自定义项目字号与颜色共存").toEqual(
    expect.arrayContaining(["text-project", "text-text-secondary"]),
  );

  const captionTokens = mergeClassNames("text-caption", "text-text-muted").split(/\s+/u);
  expect(captionTokens, "自定义说明字号与颜色共存").toEqual(
    expect.arrayContaining(["text-caption", "text-text-muted"]),
  );

  for (const sizeClass of ["text-subhead", "text-compact", "text-micro"] as const) {
    expect(mergeClassNames(sizeClass, "text-text-secondary").split(/\s+/u)).toEqual(
      expect.arrayContaining([sizeClass, "text-text-secondary"]),
    );
  }

  expect(mergeClassNames("text-body", "text-caption"), "两个自定义字号冲突时后面的赢").toBe("text-caption");
  expect(mergeClassNames("text-subhead", "text-micro")).toBe("text-micro");
});

it("#641 验收 1（合并类名）：自定义圆角、行高、阴影冲突时后面的赢", () => {
  expect(mergeClassNames("rounded-md", "rounded-composer"), "圆角分开传参后面的赢").toBe("rounded-composer");
  expect(mergeClassNames("rounded-md rounded-composer"), "圆角单串传参后面的赢").toBe("rounded-composer");

  expect(mergeClassNames("leading-body", "leading-tight"), "行高分开传参后面的赢").toBe("leading-tight");
  expect(mergeClassNames("leading-body leading-tight"), "行高单串传参后面的赢").toBe("leading-tight");
  expect(mergeClassNames("leading-body", "leading-compact")).toBe("leading-compact");
  expect(mergeClassNames("leading-body", "leading-prose")).toBe("leading-prose");

  expect(mergeClassNames("shadow-card", "shadow-float"), "阴影分开传参后面的赢").toBe("shadow-float");
  expect(mergeClassNames("shadow-card shadow-float"), "阴影单串传参后面的赢").toBe("shadow-float");
});

it("#641 验收 1（合并类名）：支持条件拼接并忽略 falsy 值", () => {
  const merged = mergeClassNames(
    "flex",
    false,
    null,
    undefined,
    "",
    "items-center",
    { "gap-2": true, hidden: false },
  );
  expect(merged, "忽略 falsy 值并保留为真的条件类名").toBe("flex items-center gap-2");
  expect(mergeClassNames(false, null, undefined, ""), "全为 falsy 时返回空串").toBe("");
});
