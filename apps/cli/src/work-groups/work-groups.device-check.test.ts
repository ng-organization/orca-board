// `orca device check <机器>`：工作组检查设备接口的手写入口，经整条命令行跑。参数解析的细枝末节在 pairing/device-check-command.test.ts。
import { expect, it } from "vitest";
import { HAN, OWNER_TOKEN, failureOf, invalidOption, makeOrcaHome, runCli } from "./work-groups-test-fixture.ts";

const OTHER_TOKEN = "owner_token_fedcba9876543210fedcba9876543210";
const ENDPOINT = "POST /api/work-groups/devices/m2/check";
const OUTPUT = { ok: true, machine: "m2", checks: [{ id: "hc_version", status: "pass", message: "hc ready" }] };
const replies = { [ENDPOINT]: OUTPUT };

function optionLine(help: string, option: string): string {
  const line = help.split("\n").find((candidate) => candidate.trimStart().startsWith(option)) ?? "";
  return line.trimStart().slice(option.length);
}

it.each([
  { shown: "device check m2", argv: ["device", "check", "m2"] },
  { shown: "device check --machine m2", argv: ["device", "check", "--machine", "m2"] },
])("$shown 带交办人凭证调检查设备接口，输出标准 JSON", async ({ argv }) => {
  const run = await runCli(argv, { replies });
  expect.soft({ code: run.code, stderr: run.stderr }).toEqual({ code: 0, stderr: "" });
  expect.soft(run.requests.map((seen) => [seen.endpoint, seen.authorization])).toEqual([[ENDPOINT, `Bearer ${OWNER_TOKEN}`]]);
  expect.soft(run.stdout).toBe(`${JSON.stringify(OUTPUT, null, 2)}\n`);
});

it("--url 换后台地址", async () => {
  const run = await runCli(["device", "check", "m2", "--url", "http://127.0.0.1:49911"], { replies });
  expect.soft(run.code).toBe(0);
  expect.soft(run.requests.map((seen) => seen.origin)).toEqual(["http://127.0.0.1:49911"]);
  expect.soft(run.requests[0]?.endpoint).toMatch(/^POST .*\/work-groups\/devices\/m2\/check$/u);
});

it("--orca-home 换凭证目录", async () => {
  const run = await runCli(["device", "check", "--machine", "m2", "--orca-home", await makeOrcaHome(OTHER_TOKEN)], { replies });
  expect.soft(run.code).toBe(0);
  expect.soft(run.requests.map((seen) => seen.authorization)).toEqual([`Bearer ${OTHER_TOKEN}`]);
});

it.each(["--help", "-h"])("device check %s 中英文各用各的语言写全选项，不发请求", async (flag) => {
  const zh = await runCli(["device", "check", flag]);
  const en = await runCli(["device", "check", flag], { lang: "en" });
  for (const run of [zh, en]) {
    expect.soft({ code: run.code, stderr: run.stderr, requests: run.requests }).toEqual({ code: 0, stderr: "", requests: [] });
  }
  for (const option of ["--machine", "--url", "--orca-home", "-h, --help"]) {
    expect.soft(optionLine(zh.stdout, option), option).toMatch(HAN);
    expect.soft(optionLine(en.stdout, option), option).toMatch(/^\P{Script=Han}{3,}$/u);
  }
  expect.soft(zh.stdout).toContain("device check");
});

it("上层帮助列出 check：orca device --help 有这一行，orca --help 的 device 摘要中英文都带它", async () => {
  const device = await runCli(["device", "--help"]);
  const zh = await runCli(["--help"]);
  const en = await runCli(["--help"], { lang: "en" });
  expect.soft(device.stdout).toMatch(/^ {2}check\s+\S/mu);
  expect.soft(zh.stdout).toMatch(/^ {2}device {5}\S.*（ls、revoke、check）$/mu);
  const enLine = en.stdout.split("\n").find((line) => line.startsWith("  device ")) ?? "";
  expect.soft(enLine).toMatch(/\bcheck\b/u);
  expect.soft(enLine).not.toMatch(HAN);
});

it.each([
  { problem: "缺机器名", args: [], field: "machine" },
  { problem: "机器名给了两遍", args: ["m2", "--machine", "m3"], field: "machine" },
  { problem: "多给一个参数", args: ["m2", "m3"], field: "machine" },
  { problem: "机器名不合格", args: ["bad machine!"], field: "machine" },
  { problem: "机器名像选项", args: ["--machine", "-oops"], field: "args" },
  { problem: "不认识的选项", args: ["m2", "--bogus"], field: "args" },
])("$problem 时在本地按统一格式报错，不发请求", async ({ args, field }) => {
  const run = await runCli(["device", "check", ...args]);
  expect.soft(run.requests).toEqual([]);
  expect.soft(failureOf(run)).toEqual(invalidOption(field));
});

it("后台连不上时按统一格式报错并标明可重试", async () => {
  const run = await runCli(["device", "check", "m2"], { networkDown: true });
  expect(failureOf(run)).toEqual({
    exit: 5, stdout: "", code: "BACKEND_UNAVAILABLE", retryable: true, detailKey: "cli.error.backend_not_running", field: undefined,
  });
});
