// #216 验收：打回的测试（第 7 条：跑全部测试期间，测试的进程不碰交办人那份）。按 #280 收回 shims/ 例外：
// 替身已挪到账号级新位置，经 PATH 找到的 git、gh 对数据目录、状态目录和单元文件一律不准碰；
// 配置目录里只准只读账号级的私人词（gitleaks-private.toml）和 release-keys/，别的照样算违反，范围见 integration-helper 开头。
// 这里是静态那一半：测试进程、和测试进程起的子进程，经 PATH 找到的 git、gh 是文本脚本的话，
// 里面写到的交办人那份路径只能是允许的那几样。实跑那一半在同名的 e2e 测试里。没装替身的机器上照常过。
import { expect, it } from "vitest";
import { childProcessPath, staticViolations } from "./test-runner-isolation.owner-tools.acceptance.integration-helper.ts";

it("#216 7 测试进程经 PATH 找到的 git、gh 写到的交办人那份路径只有允许的账号级文件", () => {
  expect(staticViolations(process.env["PATH"] ?? "")).toEqual([]);
});

it("#216 7 测试进程起的子进程经 PATH 找到的 git、gh 写到的交办人那份路径只有允许的账号级文件", () => {
  expect(staticViolations(childProcessPath())).toEqual([]);
});
