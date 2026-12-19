// 验收测试：#874（#746 M3b，ADR 0026 第 3 节第 3 条）第 1、2 条——派活前原话纯哈希快照的摘要核对、
// 分片原子同步与 fail-closed。第 3、4、5 条见 work-groups-874-quote-push.test.ts。纯内存假设备，见 work-groups-874-*-test-fixture.ts。
//
// 待实现：apps/server/src/service/work-group-quote-sync.ts（可按需拆辅助文件，每文件 ≤ 300 行）
//
//   export function createWorkGroupQuoteSync(deps: {
//     client: Pick<HerdrClientPort, "execOnMachine" | "listMachines"> & Partial<Pick<HerdrClientPort, "readFile">>;
//     dispatch: Pick<HerdrDispatchPort, "writeFile">;     // 两个端口都以对象方法调用（client.execOnMachine(...)），不解构、不浅拷贝
//     exportSnapshot(): Promise<{ snapshotSha256: string; data: Uint8Array }>;
//         // 主控机导出最新纯哈希快照（正式接线用 @orca-board/leak-scan 的 exportPureHashSnapshot 写进主控机私有临时文件再读出）；
//         // snapshotSha256 是表内容摘要，不是 data 的 SHA-256；内容没变时重新导出摘要相同、字节可能不同
//     listActiveMemberMachines(): Promise<readonly string[]>;  // 当前有活跃工作组成员的设备名（可能含 m1、断线设备）
//     now(): number;                                            // 主控机时钟，写进 lastHubHeartbeatMs
//     debounceMs?: number;                                      // 新对话防抖窗口，默认 60_000
//   }): {
//     ensureMachineQuoteSnapshot(machine: string): Promise<{ ok: true } | { ok: false; reason: string }>;  // 派活前调用
//     notifyOwnerConversationUpdated(): void;     // 交办人有新对话；防抖合并后导出一次、推给活跃且 connected 的远端设备
//     sendHubHeartbeat(): Promise<unknown>;       // 周期心跳：只刷新活跃远端设备元数据里的 lastHubHeartbeatMs
//     removeMachineQuoteSnapshot(machine: string): Promise<unknown>;  // 撤设备：删快照、元数据、私有目录，清本地状态
//     dispose?(): void;                           // 可选：清掉防抖定时器
//   };
//
// 远端落地约定（测试只看结果，不规定文件名）：
//   - 远端家目录下一个私有目录（0700），里面只放两样：快照文件（0600，字节 = 导出的 data）
//     和元数据 JSON 文件（0600），元数据至少含 { snapshotPath: 快照绝对路径, snapshotSha256, lastHubHeartbeatMs }。
//     远端家目录可用 `printenv HOME` 查；machine.exec 的 argv 不经 shell，`~` 不会展开。
//   - 字节只经 dispatch.writeFile（herdr file.write）送达，每次 ≤ 8 MiB；写之前私有目录必须已是 0700，
//     字节只落在私有目录里（临时分片 / 临时文件），绝不直接写最终文件：拼成 0600 临时文件后 `mv` 原子换上（小快照同样如此）。
//     元数据同样「临时文件 + chmod 0600 + mv」。
//   - 摘要核对与复验：每次派活前都到远端查，不只信本地记忆。远端快照缺失、被改坏，或元数据里的 snapshotSha256
//     与最新导出不同 → 重传；一致 → 不碰快照，只原子刷新元数据里的心跳。传完在远端复验（例如：主控机记下 data 的
//     SHA-256，远端用 sha256sum / shasum -a 256 算落地文件比对）并核对权限 0600（Darwin 用 `stat -f %Lp`，
//     Linux 用 `stat -c %a`，先 `uname -s` 分辨）。
//   - 任何一步失败（传输中断、复验不符、目录或权限设不上、设备断线、命令超时）→ { ok: false, reason }，
//     清掉远端临时文件，原有快照不动，也不能留下坏掉的快照或宣称新摘要的元数据；没有任何绕过开关。
//
// 假设备认得的远端命令（client.execOnMachine，argv 直接执行不经 shell，程序名按 basename 认；词表外一律退出码 127）：
//   printenv HOME | uname [-s] | test -e|-f|-d|-s <路径> | cat <文件>… | true | false
//   mkdir [-p] [-m 700] <目录>…（也认 -pm 700、-m700）| chmod [-f] <三位八进制> <路径>…（不认符号模式）
//   mv [-f] <源> <目标> | rm [-f] [-r|-R] <路径>… | rmdir <目录>…
//   sha256sum <文件>… | shasum -a 256 <文件>…（输出 "<hex>  <文件>"）
//   stat -f %Lp <路径>（只在 Darwin）| stat -c %a <路径>（只在 Linux）→ 例如 "600"
//   sh -c '<脚本>' <$0> <$1>…：脚本只认 &&、||、;、换行、引号、$0…$9、"$@"、$HOME、词首 ~/、> 文件、>> 文件、
//     > /dev/null、2> /dev/null、set -e、umask NNN、exit、:，命令同上（拼分片例：sh -c 'umask 077 && cat -- "$@" > "$0"'
//     <临时文件> <分片>…）；不认管道、$(…)、2>&1、if / for、变量赋值，遇到即退出码 2。
//   路径相对时从 cwd 算（缺省 = 该设备家目录）。
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { field } from "./work-groups-862-test-fixture.ts";
import { FakeFleet, type DeviceSpec } from "./work-groups-874-fleet-test-fixture.ts";
import {
  CHUNK_LIMIT, MiB, chunkBytes, expectSafeTransfers, expectSynced, makeQuoteSync, makeSnap, type QuoteSyncHarness,
} from "./work-groups-874-test-fixture.ts";

const DEVICES: Readonly<Record<string, DeviceSpec>> = { "dev-mac": { os: "Darwin" }, "dev-linux": { os: "Linux" } };

async function ensure(h: QuoteSyncHarness, machine: string, ...extra: unknown[]): Promise<unknown> {
  return h.call("ensureMachineQuoteSnapshot", machine, ...extra);
}

const REFUSED = { ok: false, hasReason: true };

/** 把结果收成 { ok, hasReason }：拒派时 ok === false 且 reason 是非空字符串。 */
function refusal(result: unknown): { readonly ok: unknown; readonly hasReason: boolean } {
  const reason = field(result, "reason");
  return { ok: field(result, "ok"), hasReason: typeof reason === "string" && reason.trim().length > 0 };
}

/** 换成新一版快照并告知有新对话（实现可以每次重导出，也可以只在通知后重导出）。 */
function publish(h: QuoteSyncHarness, snap: ReturnType<typeof makeSnap>): void {
  h.snap = snap;
  h.fire("notifyOwnerConversationUpdated");
}

beforeEach(() => {
  vi.useFakeTimers();
});

afterEach(() => {
  vi.useRealTimers();
});

describe("#874 验收 1：派活前到远端核对摘要，缺失即传、一致即跳过只刷心跳", () => {
  it.each(["dev-mac", "dev-linux"])("%s 上没有快照：自动传输，落在 0700 私有目录，快照与元数据都是 0600", async (name) => {
    const fleet = new FakeFleet(DEVICES);
    const h = await makeQuoteSync(fleet);
    const dev = fleet.device(name);

    await expect(ensure(h, name)).resolves.toMatchObject({ ok: true });

    expectSafeTransfers(dev, expectSynced(dev, h.snap, h.clock.now));
    expect(fleet.violations).toEqual([]);
  });

  it("远端摘要已与最新导出一致：不碰快照、不传整包，只原子刷新心跳", async () => {
    const fleet = new FakeFleet(DEVICES);
    const h = await makeQuoteSync(fleet, { snap: makeSnap(7) });
    const dev = fleet.device("dev-linux");
    await expect(ensure(h, "dev-linux")).resolves.toMatchObject({ ok: true });
    const before = expectSynced(dev, h.snap, h.clock.now);
    const firstBytes = h.snap;
    const transferred = chunkBytes(dev);

    h.clock.now += 45_000;
    h.snap = makeSnap(7, firstBytes.data.length, 9_999);
    await expect(ensure(h, "dev-linux")).resolves.toMatchObject({ ok: true });

    const after = expectSynced(dev, firstBytes, h.clock.now);
    expect(after.snapshot.ino, "snapshot left untouched").toBe(before.snapshot.ino);
    expect(chunkBytes(dev), "no snapshot bytes re-sent").toBe(transferred);
    expect(after.meta.ino, "metadata replaced atomically").not.toBe(before.meta.ino);
  });

  it("元数据还在但快照文件被删、或被改坏：照样重传并复验", async () => {
    const fleet = new FakeFleet(DEVICES);
    const h = await makeQuoteSync(fleet);
    const dev = fleet.device("dev-mac");
    await expect(ensure(h, "dev-mac")).resolves.toMatchObject({ ok: true });
    const first = expectSynced(dev, h.snap, h.clock.now);

    dev.fs.remove(first.snapshot.path, false);
    h.clock.now += 1_000;
    await expect(ensure(h, "dev-mac")).resolves.toMatchObject({ ok: true });
    const second = expectSynced(dev, h.snap, h.clock.now);

    const garbage = Buffer.from(second.snapshot.data);
    garbage.fill(0x5a, 4_096, 8_192);
    dev.fs.write(second.snapshot.path, garbage, 0o600, false);
    h.clock.now += 1_000;
    await expect(ensure(h, "dev-mac")).resolves.toMatchObject({ ok: true });
    expectSafeTransfers(dev, expectSynced(dev, h.snap, h.clock.now));
  });

});

describe("#874 验收 1：摘要变了要重传；复验不符、目录 / 权限设不上、断线、超时一律拒派，没有绕过开关", () => {
  it("最新导出摘要变了：重传新版，原子替换（目标文件 inode 换新）", async () => {
    const fleet = new FakeFleet(DEVICES);
    const h = await makeQuoteSync(fleet, { snap: makeSnap(1) });
    const dev = fleet.device("dev-linux");
    await expect(ensure(h, "dev-linux")).resolves.toMatchObject({ ok: true });
    const first = expectSynced(dev, h.snap, h.clock.now);

    publish(h, makeSnap(2, 200 * 1024));
    h.clock.now += 5_000;
    await expect(ensure(h, "dev-linux")).resolves.toMatchObject({ ok: true });

    const second = expectSynced(dev, h.snap, h.clock.now);
    expect(second.snapshot.path).toBe(first.snapshot.path);
    expect(second.snapshot.ino, "replaced by mv, not overwritten in place").not.toBe(first.snapshot.ino);
    expectSafeTransfers(dev, second);
  });

  it("远端复验摘要不符：拒派，不留临时文件、不留坏快照，元数据不宣称新摘要", async () => {
    const fleet = new FakeFleet(DEVICES);
    const h = await makeQuoteSync(fleet, { snap: makeSnap(1) });
    const dev = fleet.device("dev-mac");
    await expect(ensure(h, "dev-mac")).resolves.toMatchObject({ ok: true });
    const good = expectSynced(dev, h.snap, h.clock.now);
    const oldSnap = h.snap;

    publish(h, makeSnap(3));
    dev.faults.corruptChunkWrite = dev.chunkWrites + 1;
    expect(refusal(await ensure(h, "dev-mac"))).toEqual(REFUSED);

    const paths = dev.fs.files().map((f) => f.path);
    expect(paths.every((p) => p === good.snapshot.path || p === good.meta.path), `leftovers: ${paths.join(", ")}`).toBe(true);
    const target = dev.fs.get(good.snapshot.path);
    expect(target === undefined || target.data.equals(oldSnap.data), "corrupted bytes must not stay as the snapshot").toBe(true);
    const meta = dev.fs.get(good.meta.path)?.data.toString("utf8") ?? "";
    expect(meta.includes(h.snap.sha), "metadata must not claim the unverified digest").toBe(false);
  });

  it.each([
    ["家目录不可写，私有目录建不起来", (f: FakeFleet) => { f.device("dev-linux").fs.faults.readOnlyHome = true; }],
    ["设备不认权限，0600 / 0700 设不上", (f: FakeFleet) => { f.device("dev-linux").fs.faults.ignoreChmod = true; }],
    ["设备断线", (f: FakeFleet) => { f.device("dev-linux").state = "unreachable"; }],
    ["远端命令一律超时", (f: FakeFleet) => { f.device("dev-linux").faults.timedOut = true; }],
  ])("%s：拒派（fail-closed）", async (label, breakIt) => {
    const fleet = new FakeFleet(DEVICES);
    const h = await makeQuoteSync(fleet);
    breakIt(fleet);

    expect(refusal(await ensure(h, "dev-linux")), label).toEqual(REFUSED);
    expect(fleet.violations).toEqual([]);
  });

  it("没有绕过开关：塞进各种「跳过复验 / 强制」选项，复验不符照样拒派", async () => {
    const fleet = new FakeFleet(DEVICES);
    const bypass = { skipVerify: true, force: true, allowUnverified: true, bypass: true, verify: false, failOpen: true };
    const h = await makeQuoteSync(fleet, { extra: bypass });
    fleet.device("dev-mac").faults.corruptChunkWrite = 1;

    expect(refusal(await ensure(h, "dev-mac", bypass))).toEqual(REFUSED);
  });
});

describe("#874 验收 2：> 8 MiB 分片传输 + 0600 原子替换，传输失败不破坏原有文件", () => {
  it("8 MiB + 1 KiB 的快照拆成多片（每片 ≤ 8 MiB）经 file.write 写入，远端拼成 0600 临时文件后 mv 换上", async () => {
    const fleet = new FakeFleet(DEVICES);
    const h = await makeQuoteSync(fleet, { snap: makeSnap(11, CHUNK_LIMIT + 1_024) });
    const dev = fleet.device("dev-mac");

    await expect(ensure(h, "dev-mac")).resolves.toMatchObject({ ok: true });

    const chunks = dev.writes.filter((w) => w.chunk);
    expect(chunks.length, "split into several file.write calls").toBeGreaterThanOrEqual(2);
    expect(Math.max(...chunks.map((w) => w.size)), "each chunk ≤ 8 MiB").toBeLessThanOrEqual(CHUNK_LIMIT);
    expect(chunkBytes(dev)).toBe(h.snap.data.length);
    expectSafeTransfers(dev, expectSynced(dev, h.snap, h.clock.now));
  });

  it("分片中途断开：拒派，清掉已写的临时分片，原有快照与元数据原样不动", async () => {
    const fleet = new FakeFleet(DEVICES);
    const h = await makeQuoteSync(fleet, { snap: makeSnap(1, 2 * MiB) });
    const dev = fleet.device("dev-linux");
    await expect(ensure(h, "dev-linux")).resolves.toMatchObject({ ok: true });
    const oldSnap = h.snap;
    const old = expectSynced(dev, oldSnap, h.clock.now);
    const oldHeartbeat = h.clock.now;

    publish(h, makeSnap(5, CHUNK_LIMIT + 2_048));
    h.clock.now += 10_000;
    const chunksBefore = dev.chunkWrites;
    dev.faults.failChunkWrite = chunksBefore + 2;
    expect(refusal(await ensure(h, "dev-linux"))).toEqual(REFUSED);

    const kept = expectSynced(dev, oldSnap, oldHeartbeat);
    expect(kept.snapshot.ino, "original snapshot untouched").toBe(old.snapshot.ino);
    expect(dev.chunkWrites, "the second chunk was really attempted").toBeGreaterThanOrEqual(chunksBefore + 2);
  });
});
