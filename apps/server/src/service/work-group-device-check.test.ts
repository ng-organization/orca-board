// 派活前核对目标设备：herdr-core 版本、gh 登录、node / pnpm、退出登录后还能不能跑；以及只缓存全过的结果、没有跳过开关。
// 防泄露的三项（替身、gitleaks、私人词）见 work-group-device-check-shims.test.ts。
import { describe, expect, it } from "vitest";
import { EXPECTED, FakeDeviceClient, TARGET, device, failedChecks, preflight, refusalText, type DevicePatch } from "./work-group-device-check-test-fixture.ts";
import * as deviceCheck from "./work-group-device-check.ts";

const ALL_PASSED = [
  ["hc_version", "pass"], ["hc_version", "pass"], ["leak_guard_shims", "pass"], ["gitleaks", "pass"], ["private_words", "pass"],
  ["gh_auth", "pass"], ["runtime", "pass"], ["keeps_running_after_logout", "pass"],
];
const statuses = (result: deviceCheck.DevicePreflightResult) => result.checks.map((check) => [check.id, check.status]);

function checkerFor(client: FakeDeviceClient, now: () => number, extra: Readonly<Record<string, unknown>> = {}) {
  return deviceCheck.createWorkGroupDeviceChecker({ client, expected: EXPECTED, now, ttlMs: 60_000, ...extra });
}

describe("herdr-core 版本不低于 0.1.23，主控机和目标设备都核", () => {
  it.each(["hc 0.1.23\n", "herdr-core 0.1.24\n", "hc 0.1.100\n", "hc 0.2.0\n", "1.0.0\n"])("目标设备 %j 放行，两端各跑一次只读的版本命令", async (hc) => {
    const { result, client } = await preflight(device({ hc }));
    expect(result.ok, refusalText(result)).toBe(true);
    expect(statuses(result)).toEqual(ALL_PASSED);
    expect(client.violations).toEqual([]);
    const hcCalls = client.calls.filter((call) => call.argv[0] === "hc");
    expect(hcCalls.map((call) => ({ controller: call.onLocalCore === true, machine: call.machineName, argv: call.argv }))).toEqual([
      { controller: true, machine: TARGET, argv: ["hc", "--version"] }, { controller: false, machine: TARGET, argv: ["hc", "--version"] },
    ]);
  });

  it.each(["hc 0.1.22\n", "hc 0.1.9\n", "hc 0.0.99\n", "hc version unknown\n", null])("目标设备 %j 拒派，并给出升级那台设备的命令", async (hc) => {
    const { result } = await preflight(device({ hc }));
    expect(failedChecks(result)).toEqual(["hc_version"]);
    expect(result.ok).toBe(false);
    expect(refusalText(result)).toMatch(/device "devbox" and run `hc update` there/u);
  });

  it.each(["hc 0.1.22\n", "hc 0.1.9\n", null])("主控机 %j 拒派，并给出升级命令", async (hc) => {
    const { result } = await preflight(device(), device({ hc }));
    expect(failedChecks(result)).toEqual(["hc_version"]);
    expect(result.ok).toBe(false);
    expect(refusalText(result)).toMatch(/controller.*\n.*hc update/u);
  });
});

it("目标设备连不上：不抛错，在它上面跑的每一项都算没过", async () => {
  const client = new FakeDeviceClient({});
  const result = await deviceCheck.checkTargetDevicePreflight({ client, expected: EXPECTED }, { machine: TARGET });
  expect(result.ok).toBe(false);
  expect(failedChecks(result)).toEqual(["hc_version", "leak_guard_shims", "gitleaks", "private_words", "gh_auth", "runtime", "keeps_running_after_logout"]);
});

it("目标就是主控机时，每条命令都走本机 herdr-core", async () => {
  const client = new FakeDeviceClient({});
  const result = await deviceCheck.checkTargetDevicePreflight({ client, expected: EXPECTED }, { machine: "m1" });
  expect(result.ok, refusalText(result)).toBe(true);
  expect(client.calls.filter((call) => call.onLocalCore !== true)).toEqual([]);
});

it("命令超时就写明超时，不当成版本不对", async () => {
  const { result } = await preflight(device({ hangs: ["hc", "gitleaks"] }));
  expect(failedChecks(result)).toEqual(["hc_version", "gitleaks"]);
  for (const check of result.checks.filter((item) => item.status === "fail")) expect.soft(check.message).toContain("timed out");
});

describe("运行环境", () => {
  it("macOS 没有 linger 这回事，算不适用，整体照样放行", async () => {
    const { result, client } = await preflight(device({ os: "Darwin" }));
    expect(result.ok, refusalText(result)).toBe(true);
    expect(statuses(result)).toEqual([...ALL_PASSED.slice(0, -1), ["keeps_running_after_logout", "not_applicable"]]);
    expect(client.violations).toEqual([]);
  });

  const BREAKS: readonly { readonly name: string; readonly patch: DevicePatch; readonly id: string; readonly hint: RegExp }[] = [
    { name: "gh 没登录", patch: { ghAuth: false }, id: "gh_auth", hint: /gh auth login/u },
    { name: "缺 node", patch: { node: null }, id: "runtime", hint: /missing or unusable.*node/u },
    { name: "缺 pnpm", patch: { pnpm: null }, id: "runtime", hint: /missing or unusable.*pnpm/u },
    { name: "Linux 没开 linger", patch: { linger: "no" }, id: "keeps_running_after_logout", hint: /enable-linger/u },
    { name: "不认得的系统", patch: { os: "FreeBSD" }, id: "keeps_running_after_logout", hint: /FreeBSD/u },
  ];
  it.each(BREAKS)("$name：拒派并写明原因与修法", async ({ patch, id, hint }) => {
    const { result } = await preflight(device(patch));
    expect(failedChecks(result)).toEqual([id]);
    expect(result.ok).toBe(false);
    expect(refusalText(result)).toMatch(hint);
  });
});

describe("短时缓存只收全过的结果", () => {
  it("时限内复用、过期重查", async () => {
    const clock = { now: 1_000 };
    const client = new FakeDeviceClient({ [TARGET]: device() });
    const checker = checkerFor(client, () => clock.now);
    expect((await checker.check({ machine: TARGET })).ok).toBe(true);
    const once = client.calls.length;
    clock.now += 59_999;
    expect((await checker.check({ machine: TARGET })).ok).toBe(true);
    expect(client.calls).toHaveLength(once);
    clock.now += 2;
    expect((await checker.check({ machine: TARGET })).ok).toBe(true);
    expect(client.calls).toHaveLength(once * 2);
  });

  it("时限设成 0 就每次都查", async () => {
    const client = new FakeDeviceClient({ [TARGET]: device() });
    const checker = checkerFor(client, () => 1_000, { ttlMs: 0 });
    expect((await checker.check({ machine: TARGET })).ok).toBe(true);
    const once = client.calls.length;
    expect((await checker.check({ machine: TARGET })).ok).toBe(true);
    expect(client.calls).toHaveLength(once * 2);
  });

  it.each([
    { name: "没开 linger", broken: { linger: "no" }, fixed: { linger: "yes" } },
    { name: "gitleaks 版本不对", broken: { gitleaks: "8.29.0\n" }, fixed: { gitleaks: "8.30.1\n" } },
    { name: "hc 过旧", broken: { hc: "hc 0.1.20\n" }, fixed: { hc: "hc 0.1.23\n" } },
  ] satisfies readonly { name: string; broken: DevicePatch; fixed: DevicePatch }[])("没过的不缓存，修好马上放行：$name", async ({ broken, fixed }) => {
    const target = device(broken);
    const client = new FakeDeviceClient({ [TARGET]: target });
    const checker = checkerFor(client, () => 5_000);
    expect((await checker.check({ machine: TARGET })).ok).toBe(false);
    const once = client.calls.length;
    expect((await checker.check({ machine: TARGET })).ok).toBe(false);
    expect(client.calls).toHaveLength(once * 2);
    Object.assign(target, fixed);
    expect(statuses(await checker.check({ machine: TARGET }))).toEqual(ALL_PASSED);
  });

  it("按设备分开：一台全过，另一台照样要查", async () => {
    const checker = checkerFor(new FakeDeviceClient({ [TARGET]: device(), "lab-box": device({ gitleaks: "8.31.0\n" }) }), () => 9_000);
    expect((await checker.check({ machine: TARGET })).ok).toBe(true);
    expect(failedChecks(await checker.check({ machine: "lab-box" }))).toEqual(["gitleaks"]);
  });
});

describe("没有跳过核对的开关", () => {
  const SKIP_ALL = ALL_PASSED.map(([id]) => id);
  const BYPASS = { skip: SKIP_ALL, skipChecks: SKIP_ALL, skipSecurityChecks: true, skipPreflight: true, bypass: true, force: true, allowUnsafe: true, insecure: true, noVerify: true };

  it("多塞跳过、强制一类的字段没用，一次性的和带缓存的都照样拒派", async () => {
    const broken = device({ gitleaks: "8.29.0\n" });
    expect.soft(failedChecks((await preflight(broken, device(), BYPASS)).result)).toEqual(["gitleaks"]);
    const checker = checkerFor(new FakeDeviceClient({ [TARGET]: broken }), () => 1, BYPASS);
    const cached = await checker.check({ machine: TARGET, ...BYPASS });
    expect.soft(failedChecks(cached)).toEqual(["gitleaks"]);
    expect.soft(cached.ok).toBe(false);
  });

  it("模块只导出这两个入口，没有跳过用的", () => {
    expect(Object.keys(deviceCheck).sort()).toEqual(["checkTargetDevicePreflight", "createWorkGroupDeviceChecker"]);
  });
});
