// 派活前的原话快照核对：远端缺了、坏了、旧了就补传，一致只刷心跳；说不准的一律拒派（fail-closed），没有绕过开关。
// 分片传输与原子替换见 work-group-quote-sync-transfer.test.ts，推送、心跳、撤设备见同名的几份场景测试。
import { homedir, userInfo } from "node:os";
import { describe, expect, it } from "vitest";
import { fakeHcExecResult } from "../adapters/herdr-exec-test-fixture.ts";
import { FakeFleet, type DeviceSpec, type FakeDevice } from "../testing/work-group-quote-fleet-test-fixture.ts";
import {
  chunkBytes, ensureOk, expectSafeTransfers, expectSynced, makeQuoteSync, makeSnap, REFUSED,
} from "./work-group-quote-sync-test-fixture.ts";

const DEVICES: Readonly<Record<string, DeviceSpec>> = { "dev-mac": { os: "Darwin" }, "dev-linux": { os: "Linux" } };

describe("派活前到远端核对摘要：缺失即传、一致只刷心跳", () => {
  it.each(["dev-mac", "dev-linux"])("%s 上没有快照：自动传输，落在 0700 私有目录，快照与元数据都是 0600", async (name) => {
    const fleet = new FakeFleet(DEVICES);
    const h = makeQuoteSync(fleet);
    await ensureOk(h, name);
    const dev = fleet.device(name);
    expectSafeTransfers(dev, expectSynced(dev, h.snap, h.clock.now));
    expect(fleet.violations).toEqual([]);
  });

  it("远端摘要已与最新导出一致：不碰快照、不传整包，只原子刷新心跳", async () => {
    const fleet = new FakeFleet(DEVICES);
    const h = makeQuoteSync(fleet, { snap: makeSnap(7) });
    const dev = fleet.device("dev-linux");
    await ensureOk(h, "dev-linux");
    const firstSnap = h.snap;
    const before = expectSynced(dev, firstSnap, h.clock.now);
    const transferred = chunkBytes(dev);

    h.clock.now += 45_000;
    h.snap = makeSnap(7, firstSnap.data.length, 9_999);
    await ensureOk(h, "dev-linux");

    const after = expectSynced(dev, firstSnap, h.clock.now);
    expect(after.snapshot.ino, "snapshot left untouched").toBe(before.snapshot.ino);
    expect(chunkBytes(dev), "no snapshot bytes re-sent").toBe(transferred);
    expect(after.meta.ino, "metadata replaced atomically").not.toBe(before.meta.ino);
  });

  it("元数据还在但快照文件被删、或被改坏：照样重传并复验", async () => {
    const fleet = new FakeFleet(DEVICES);
    const h = makeQuoteSync(fleet);
    const dev = fleet.device("dev-mac");
    await ensureOk(h, "dev-mac");

    const size = h.snap.data.length;
    dev.fs.remove(expectSynced(dev, h.snap, h.clock.now).snapshot.path, false);
    h.clock.now += 1_000;
    await ensureOk(h, "dev-mac");
    const second = expectSynced(dev, h.snap, h.clock.now);
    expect(chunkBytes(dev), "deleted snapshot re-sent").toBe(2 * size);

    const garbage = Buffer.from(second.snapshot.data);
    garbage.fill(0x5a, 4_096, 8_192);
    dev.fs.write(second.snapshot.path, garbage, 0o600, false);
    h.clock.now += 1_000;
    await ensureOk(h, "dev-mac");
    expect(chunkBytes(dev), "corrupted snapshot re-sent").toBe(3 * size);
    expectSafeTransfers(dev, expectSynced(dev, h.snap, h.clock.now));
  });
});

describe("设备或端口缺工具时换一种办法", () => {
  it("端口没有 readFile 时改用 cat 读元数据，设备没有 shasum 时改用 sha256sum，结果一样", async () => {
    const fleet = new FakeFleet(DEVICES);
    const dev = fleet.device("dev-mac");
    let shasumMissing = true;
    const h = makeQuoteSync(fleet, {
      active: ["dev-mac"], snap: makeSnap(15),
      deps: {
        client: {
          listMachines: () => fleet.client.listMachines(),
          execOnMachine: (params) => shasumMissing && params.argv[0] === "shasum"
            ? Promise.resolve(fakeHcExecResult({ code: 127, stderr: "shasum: not found" }))
            : fleet.client.execOnMachine(params),
        },
      },
    });
    await ensureOk(h, "dev-mac");
    const first = expectSynced(dev, h.snap, h.clock.now);
    const sent = chunkBytes(dev);

    shasumMissing = false;
    h.clock.now += 20_000;
    await ensureOk(h, "dev-mac");
    expect(expectSynced(dev, h.snap, h.clock.now).snapshot.ino).toBe(first.snapshot.ino);
    expect(chunkBytes(dev)).toBe(sent);

    h.clock.now += 15_000;
    await h.svc.sendHubHeartbeat();
    expectSynced(dev, h.snap, h.clock.now);
  });
});

describe("目标或设备环境不对就拒派", () => {
  it.each(["m1", "", "   ", "bad\0name", "unknown-host"])("目标 %j 是主控机、无效或没登记：拒绝，不导出也不碰任何设备", async (target) => {
    const fleet = new FakeFleet(DEVICES);
    const h = makeQuoteSync(fleet);
    expect(await h.svc.ensureMachineQuoteSnapshot(target)).toEqual(REFUSED);
    expect(h.exports.count).toBe(0);
    expect([...fleet.devices.values()].map((dev) => dev.attempts)).toEqual([0, 0]);
    expect(fleet.violations).toEqual([]);
  });

  it.each([
    ["HOME 为空", "", "Linux", "Invalid remote HOME path"],
    ["HOME 是相对路径", "relative/home", "Linux", "Invalid remote HOME path"],
    ["HOME 带 ~", "~/orca", "Darwin", "Invalid remote HOME path"],
    ["HOME 是根目录", "/", "Linux", 'Refusing root "/" as remote HOME'],
    ["不支持的系统", "/home/orca-dev", "FreeBSD", 'Unsupported remote OS "FreeBSD"'],
  ])("%s：一个字节都没写就拒派，写明是哪里不对", async (label, home, os, why) => {
    const fleet = new FakeFleet(DEVICES);
    const h = makeQuoteSync(fleet, {
      deps: {
        client: {
          listMachines: () => fleet.client.listMachines(),
          execOnMachine: ({ argv }) => {
            const answers: Readonly<Record<string, string>> = { printenv: `${home}\n`, uname: `${os}\n` };
            return Promise.resolve(fakeHcExecResult({ stdout: answers[argv[0] ?? ""] ?? "" }));
          },
        },
      },
    });
    const reason: unknown = expect.stringContaining(why);
    expect(await h.svc.ensureMachineQuoteSnapshot("dev-linux"), label).toEqual({ ok: false, reason });
    expect(fleet.device("dev-linux").writes).toEqual([]);
  });

  it.each([
    ["家目录不可写，私有目录建不起来", (dev: FakeDevice) => { dev.fs.faults.readOnlyHome = true; }],
    ["设备不认权限，0600 / 0700 设不上", (dev: FakeDevice) => { dev.fs.faults.ignoreChmod = true; }],
    ["设备断线", (dev: FakeDevice) => { dev.state = "unreachable"; }],
    ["远端命令一律超时", (dev: FakeDevice) => { dev.faults.timedOut = true; }],
  ])("%s：拒派", async (label, breakIt) => {
    const fleet = new FakeFleet(DEVICES);
    const h = makeQuoteSync(fleet);
    breakIt(fleet.device("dev-linux"));
    expect(await h.svc.ensureMachineQuoteSnapshot("dev-linux"), label).toEqual(REFUSED);
    expect(fleet.violations).toEqual([]);
  });
});

describe("没有绕过开关，本机导不出快照也拒派", () => {
  it("塞进各种「跳过复验 / 强制」选项，复验不符照样拒派", async () => {
    const fleet = new FakeFleet(DEVICES);
    const bypass = { skipVerify: true, force: true, allowUnverified: true, bypass: true, verify: false, failOpen: true };
    const { svc } = makeQuoteSync(fleet, { deps: bypass });
    fleet.device("dev-mac").faults.corruptChunkWrite = 1;
    const ensure: unknown = Reflect.get(svc, "ensureMachineQuoteSnapshot");
    if (typeof ensure !== "function") throw new Error("ensureMachineQuoteSnapshot is not a function");
    const result: unknown = await Reflect.apply(ensure, svc, ["dev-mac", bypass]);
    expect(result).toEqual(REFUSED);
  });

  it("本机快照导出失败、或导出的摘要不合法：拒派，远端什么都不留", async () => {
    const fleet = new FakeFleet(DEVICES);
    const h = makeQuoteSync(fleet);
    h.exports.failure = new Error("sqlite busy");
    expect(await h.svc.ensureMachineQuoteSnapshot("dev-linux")).toEqual(REFUSED);
    h.exports.failure = null;
    h.snap = { sha: "not-a-sha256", data: Buffer.from("abc") };
    expect(await h.svc.ensureMachineQuoteSnapshot("dev-linux")).toEqual(REFUSED);
    expect(fleet.device("dev-linux").fs.files()).toEqual([]);
  });
});

function hubPaths(): readonly string[] {
  const out = [process.cwd(), homedir()];
  try {
    out.push(userInfo().homedir);
  } catch (err: unknown) {
    if (!(err instanceof Error)) throw err;
  }
  return out.filter((p) => p.length > 1);
}

it("远端命令、写入路径、元数据里没有主控机本机路径；远端绝对路径都在该设备家目录下", async () => {
  const fleet = new FakeFleet(DEVICES);
  const h = makeQuoteSync(fleet, { active: Object.keys(DEVICES) });
  await ensureOk(h, "dev-mac", "dev-linux");
  h.clock.now += 1_000;
  await h.svc.sendHubHeartbeat();

  for (const dev of fleet.devices.values()) {
    const texts = [
      ...dev.execs.flat(),
      ...dev.writes.map((w) => w.path),
      ...dev.fs.files().filter((f) => f.data[0] === 0x7b).map((f) => f.data.toString("utf8")),
    ];
    for (const hub of hubPaths()) expect(texts.filter((t) => t.includes(hub)), `hub path ${hub} leaked to ${dev.name}`).toEqual([]);
    const absolute = texts.flatMap((t) => [...t.matchAll(/(?:^|[\s'"=:])(\/[^\s'";&|]+)/gu)].map((m) => m[1] ?? ""));
    const foreign = absolute.filter((p) => !p.startsWith(`${dev.fs.home}/`) && !/^\/(?:dev\/null|(?:usr\/)?s?bin\/\w+)$/u.test(p));
    expect(foreign, `${dev.name}: absolute paths outside the device home`).toEqual([]);
  }
});
