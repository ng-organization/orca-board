import { describe, expect, it } from "vitest";
import { hasUnscrubbedHomePath } from "./opaque-id-and-home-path.ts";

describe("hasUnscrubbedHomePath", () => {
  it.each([
    "cat ../home/zed7/a.txt",
    "cat ../../Users/zed7/a.txt",
    "cat .././home/zed7/a.txt",
    "cat ./../Users/zed7/a.txt",
    "cat ..\\..\\USERS\\other9\\a.txt",
    "cat ..\\..\\users\\other9\\a.txt",
    "cat .\\..\\HOME\\other9\\a.txt",
    "cat ..\\users/other9/a.txt",
  ])("认得出前面带 ./ 或 ../ 的主目录路径：%s", (input) => {
    expect(hasUnscrubbedHomePath(input)).toBe(true);
  });

  it.each([
    "homepage/x",
    "../home/",
    "src/home/index.ts",
    "../users/api/list.ts",
    "../home/index.ts",
  ])("守住普通相对路径，不误认：%s", (input) => {
    expect(hasUnscrubbedHomePath(input)).toBe(false);
  });
});
