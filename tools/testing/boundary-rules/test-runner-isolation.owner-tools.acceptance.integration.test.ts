import { expect, it } from "vitest";
import { childProcessPath, staticViolations } from "./test-runner-isolation.owner-tools.acceptance.integration-helper.ts";

it("#216 7 测试进程经 PATH 找到的 git、gh 写到的交办人那份路径只有允许的账号级文件", () => {
  expect(staticViolations(process.env["PATH"] ?? "")).toEqual([]);
});

it("#216 7 测试进程起的子进程经 PATH 找到的 git、gh 写到的交办人那份路径只有允许的账号级文件", () => {
  expect(staticViolations(childProcessPath())).toEqual([]);
});
