// #280 验收预写：第 1 条静态那一半里「程序本身放在哪」。经 PATH 找到的 git、gh 程序本身（解开软链后）放在
// orca 数据目录 <HOME>/.local/share/orca-board 里，包括 shims/ 下，都要报违规；放在兄弟目录 orca-board-shims/ 下照旧不报。
// 不能真往数据目录里放程序：这里把帮手用的系统账号家目录（node:os 的 userInfo().homedir）换成 mkdtemp 建的临时目录，
// 在临时目录里摆出 <HOME>/.local/share/orca-board/... 的样子。所有读写都只在这个临时目录里，真家目录一处不碰。
import { chmodSync, mkdirSync, mkdtempSync, realpathSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import type * as NodeOs from "node:os";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, expect, it, vi } from "vitest";
import { staticViolations } from "./test-runner-isolation.owner-tools.acceptance.integration-helper.ts";

// vi.mock 会被提到文件最前面、在别的 import 之前跑，工厂里只能用 vi.hoisted 里的东西和动态 import。
const fake = vi.hoisted(() => ({ home: "", prefix: "orca-280-home-" }));

async function osWithFakeHome(importOriginal: <T = unknown>() => Promise<T>): Promise<Record<string, unknown>> {
  const actual = await importOriginal<typeof NodeOs>();
  if (fake.home === "") {
    const fs = await import("node:fs");
    const path = await import("node:path");
    fake.home = fs.realpathSync(fs.mkdtempSync(path.join(actual.tmpdir(), fake.prefix)));
  }
  const userInfo = (): ReturnType<typeof actual.userInfo> => ({ ...actual.userInfo(), homedir: fake.home });
  return { ...actual, userInfo, default: { ...actual, userInfo } };
}

vi.mock("node:os", osWithFakeHome);
vi.mock("os", osWithFakeHome);

function isFakeHome(dir: string): boolean {
  return dir.startsWith(`${realpathSync(tmpdir())}/${fake.prefix}`);
}

afterAll(() => {
  if (isFakeHome(fake.home)) rmSync(fake.home, { recursive: true, force: true });
});

/** 在 <假 HOME>/<relativeParent> 下新建一个子目录，放一个可执行的 tool 文本脚本，返回这个子目录。 */
function programUnder(relativeParent: string, tool: "git" | "gh"): string {
  if (!isFakeHome(fake.home)) throw new Error("假家目录没换上，不往任何地方写");
  const parent = join(fake.home, relativeParent);
  mkdirSync(parent, { recursive: true });
  const dir = mkdtempSync(join(parent, "r-"));
  const file = join(dir, tool);
  writeFileSync(file, ["#!/bin/sh", `# 测试造的 ${tool}`, "exit 0", ""].join("\n"), "utf8");
  chmodSync(file, 0o755);
  return dir;
}

it("#280 1 前提：帮手用的就是这里换上的临时家目录（数据目录里 shims/ 以外的 git 照旧报）", () => {
  expect(isFakeHome(fake.home)).toBe(true);
  expect(staticViolations(programUnder(".local/share/orca-board/bin", "git"))).not.toEqual([]);
});

for (const tool of ["git", "gh"] as const) {
  it(`#280 1 ${tool} 程序本身在 <HOME>/.local/share/orca-board/shims/releases/<版本>/ 下（PATH 直接指到这里）：报违规`, () => {
    expect(staticViolations(programUnder(".local/share/orca-board/shims/releases", tool))).not.toEqual([]);
  });
}

it("#280 1 PATH 里的 git 是软链，解开后在 <HOME>/.local/share/orca-board/shims/ 下：报违规", () => {
  const target = programUnder(".local/share/orca-board/shims/releases", "git");
  const binDir = mkdtempSync(join(fake.home, "bin-"));
  symlinkSync(join(target, "git"), join(binDir, "git"));
  expect(staticViolations(binDir)).not.toEqual([]);
});

it("#280 1 git、gh 程序本身在兄弟目录 <HOME>/.local/share/orca-board-shims/ 下：照旧不报", () => {
  const dir = programUnder(".local/share/orca-board-shims/releases", "git");
  const ghDir = programUnder(".local/share/orca-board-shims/releases", "gh");
  expect(staticViolations([dir, ghDir].join(":"))).toEqual([]);
});
