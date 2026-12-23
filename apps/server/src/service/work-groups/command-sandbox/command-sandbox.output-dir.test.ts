// 验收测试：审查的产出目录叫什么、清的时候清哪几个。只算名字，不碰文件。
// 角色目录里有凭证、设置和 orca，不许写；产出目录另建一个，名字由角色目录推出来，不另外登记。
import { describe, expect, it } from "vitest";
import { z } from "zod";
import { outputDirPathFor, roleDirsToRemove } from "./output-dir.ts";

const ROLE_DIR = "/tmp/orca-role.Ab12Cd34Ef";

/**
 * CLAUDE_CODE_TMPDIR 再长一个字符，Claude 就悄悄退回同一个用户共用的 /tmp/claude-<uid>。
 * 2.1.356 在 macOS 上真跑量的：33 个字符还认，34 个就退回去。
 */
const LONGEST_TMPDIR_CLAUDE_HONORS = 33;

function call(fn: unknown, roleDirPath: string): unknown {
  if (typeof fn !== "function") throw new Error("output-dir.ts 少导出了一个函数");
  return Reflect.apply(fn, undefined, [roleDirPath]);
}

const outputDirOf = (roleDirPath: string): string => z.string().parse(call(outputDirPathFor, roleDirPath));
const dirsToRemove = (roleDirPath: string): readonly string[] =>
  z.array(z.string()).parse(call(roleDirsToRemove, roleDirPath)).toSorted();

describe("「做什么」第 5 条：产出目录由角色目录推出来", () => {
  it("在 /tmp 下面，跟角色目录谁也不包着谁，路径够短，每次推出来一样", () => {
    const outputDir = outputDirOf(ROLE_DIR);
    expect(outputDir).toMatch(/^\/tmp\/[^/]+$/u);
    expect(`${outputDir}/`.startsWith(`${ROLE_DIR}/`)).toBe(false);
    expect(`${ROLE_DIR}/`.startsWith(`${outputDir}/`)).toBe(false);
    expect(outputDir.length).toBeLessThanOrEqual(LONGEST_TMPDIR_CLAUDE_HONORS);
    expect(outputDirOf(ROLE_DIR)).toBe(outputDir);
  });

  it("只差头一个或末一个字的角色目录，推出来的都不一样", () => {
    const roleDirs = [ROLE_DIR, "/tmp/orca-role.Xb12Cd34Ef", "/tmp/orca-role.Ab12Cd34Eg", "/tmp/orca-role.x"];
    expect(new Set(roleDirs.map(outputDirOf)).size).toBe(roleDirs.length);
  });

  it.each(["", "/tmp", "/tmp/other.Ab12Cd34Ef", "/tmp/orca-role-Ab12Cd34Ef", "/var/tmp/orca-role.Ab12Cd34Ef", "tmp/orca-role.Ab12Cd34Ef"])(
    "认不出的角色目录 %j：抛错",
    (roleDirPath) => {
      expect(() => outputDirOf(roleDirPath)).toThrow();
    },
  );
});

describe("标准 8：清角色目录时两个一起清", () => {
  it.each([ROLE_DIR, "/tmp/orca-role.x"])("%s：回角色目录和产出目录，不多不少", (roleDirPath) => {
    expect(dirsToRemove(roleDirPath)).toEqual([roleDirPath, outputDirOf(roleDirPath)].toSorted());
  });

  it.each(["/tmp/other.Ab12Cd34Ef", "/srv/old-role-dir"])("认不出的 %s：只回它自己，不抛", (roleDirPath) => {
    expect(dirsToRemove(roleDirPath)).toEqual([roleDirPath]);
  });
});
