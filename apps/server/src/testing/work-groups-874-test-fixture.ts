// #874 验收测试夹具（四）：把还不存在的 apps/server/src/service/work-group-quote-sync.ts 动态装进来的测试台，
// 假快照生成，以及「远端落地是否合规」的断言。假设备与假端口见 work-groups-874-fleet-test-fixture.ts。
import { createHash } from "node:crypto";
import { posix } from "node:path";
import { parseJson } from "@orca-board/contract";
import { expect } from "vitest";
import { z } from "zod";
import type { FakeDevice, FakeFleet } from "./work-groups-874-fleet-test-fixture.ts";
import type { FileView } from "./work-groups-874-remote-fs-test-fixture.ts";
import { field, loadOptionalModule } from "./work-groups-862-test-fixture.ts";

export const MiB = 1024 * 1024;
export const CHUNK_LIMIT = 8 * MiB;

export interface Snap {
  /** 逻辑摘要 snapshot_sha256（真快照里是表内容摘要，不等于文件字节的 SHA-256；这里也故意不等）。 */
  readonly sha: string;
  readonly data: Buffer;
}

/** 造一份假纯哈希快照：同一个 seed 摘要相同；bytesSeed 不同则字节不同（模拟「内容没变、重新导出」）。 */
export function makeSnap(seed: number, size = 96 * 1024, bytesSeed = seed): Snap {
  const words = new Uint32Array(Math.ceil(size / 4));
  let x = (bytesSeed * 2_654_435_761 + 1) >>> 0;
  for (let i = 0; i < words.length; i += 1) {
    x = (x ^ (x << 13)) >>> 0;
    x = (x ^ (x >>> 17)) >>> 0;
    x = (x ^ (x << 5)) >>> 0;
    words[i] = x;
  }
  const data = Buffer.from(words.buffer, 0, size);
  data.write("SQLite format 3\0", 0, "latin1");
  return { sha: createHash("sha256").update(`pure-hash-snapshot:${String(seed)}`).digest("hex"), data };
}

const QUOTE_SYNC_MODULE = "service/work-group-quote-sync.ts";
const QUOTE_SYNC_FACTORY = "createWorkGroupQuoteSync";

export interface QuoteSyncHarness {
  readonly fleet: FakeFleet;
  readonly active: Set<string>;
  readonly clock: { now: number };
  readonly exports: { count: number };
  readonly pending: Promise<unknown>[];
  snap: Snap;
  call(method: string, ...args: unknown[]): Promise<unknown>;
  /** 同步调用（notifyOwnerConversationUpdated 用）：返回值若是 Promise 只收着不等。 */
  fire(method: string, ...args: unknown[]): void;
}

/** 装上待实现模块，传入假端口与可控依赖；extra 里的键原样并进依赖（用来塞假「绕过开关」等）。 */
export async function makeQuoteSync(
  fleet: FakeFleet,
  options: { readonly active?: readonly string[]; readonly snap?: Snap; readonly extra?: Readonly<Record<string, unknown>> } = {},
): Promise<QuoteSyncHarness> {
  const mod = await loadOptionalModule(QUOTE_SYNC_MODULE).catch((err: unknown) => {
    throw new Error(`#874 pending: ${String(err)}`);
  });
  const factory = mod[QUOTE_SYNC_FACTORY];
  if (typeof factory !== "function") throw new Error(`#874 pending: ${QUOTE_SYNC_FACTORY} is not exported`);
  const h: QuoteSyncHarness = {
    fleet, active: new Set(options.active ?? []), clock: { now: 1_766_000_000_000 }, exports: { count: 0 }, pending: [],
    snap: options.snap ?? makeSnap(1),
    call: () => Promise.reject(new Error("not ready")),
    fire: () => undefined,
  };
  const deps = {
    client: fleet.client,
    dispatch: fleet.dispatch,
    exportSnapshot: (): Promise<{ snapshotSha256: string; data: Uint8Array }> => {
      h.exports.count += 1;
      return Promise.resolve({ snapshotSha256: h.snap.sha, data: Buffer.from(h.snap.data) });
    },
    listActiveMemberMachines: (): Promise<readonly string[]> => Promise.resolve([...h.active]),
    now: (): number => h.clock.now,
    ...options.extra,
  };
  const svc: unknown = await Promise.resolve(Reflect.apply(factory, undefined, [deps]));
  const method = (name: string): ((...args: unknown[]) => unknown) => {
    const fn = field(svc, name);
    if (typeof fn !== "function") throw new Error(`#874 pending: ${QUOTE_SYNC_FACTORY}() result has no ${name}() method`);
    return (...args) => {
      const out: unknown = Reflect.apply(fn, svc, args);
      return out;
    };
  };
  h.call = async (name, ...args) => {
    const out: unknown = await Promise.resolve(method(name)(...args));
    return out;
  };
  h.fire = (name, ...args) => {
    const out = method(name)(...args);
    if (out instanceof Promise) h.pending.push(out.catch((err: unknown) => err));
  };
  return h;
}

const MetaSchema = z.object({
  snapshotPath: z.string(),
  snapshotSha256: z.string(),
  lastHubHeartbeatMs: z.number(),
});

export interface SyncedLayout {
  readonly dir: string;
  readonly snapshot: FileView;
  readonly meta: FileView;
}

/** 断言该设备上恰好只剩快照 + 元数据两个文件，都在家目录下同一个 0700 私有目录里、都是 0600，元数据内容对得上。 */
export function expectSynced(dev: FakeDevice, snap: Snap, heartbeatMs: number): SyncedLayout {
  const files = dev.fs.files();
  const snapshot = files.find((f) => f.data.equals(snap.data));
  expect(snapshot, `${dev.name}: the exported snapshot bytes are not on the device`).toBeDefined();
  const dir = posix.dirname(snapshot?.path ?? "/");
  const meta = files.find((f) => f !== snapshot);
  expect(files.map((f) => f.path), `${dev.name}: exactly the snapshot and its metadata file, no leftovers`).toHaveLength(2);
  expect(meta === undefined ? null : posix.dirname(meta.path), "metadata sits next to the snapshot").toBe(dir);
  expect(dir.startsWith(`${dev.fs.home}/`), `private dir ${dir} lives under the device home`).toBe(true);
  expect((dev.fs.get(dir)?.mode ?? 0) & 0o7777, `private dir ${dir} mode`).toBe(0o700);
  expect((snapshot?.mode ?? 0) & 0o7777, "snapshot file mode").toBe(0o600);
  expect((meta?.mode ?? 0) & 0o7777, "metadata file mode").toBe(0o600);
  const parsed = parseJson((meta?.data ?? Buffer.from("null")).toString("utf8"), MetaSchema);
  expect(parsed).toEqual({ snapshotPath: snapshot?.path, snapshotSha256: snap.sha, lastHubHeartbeatMs: heartbeatMs });
  if (snapshot === undefined || meta === undefined) throw new Error("layout incomplete");
  return { dir, snapshot, meta };
}

/** 断言写入都只进私有目录、写时目录已是 0700、从不直接写最终文件、换进最终位置的临时文件已是 0600。 */
export function expectSafeTransfers(dev: FakeDevice, layout: SyncedLayout): void {
  const finals = [layout.snapshot.path, layout.meta.path];
  for (const w of dev.writes) {
    expect(posix.dirname(w.path), `${w.path}: writes stay inside the private dir`).toBe(layout.dir);
    expect(w.parentMode, `${w.path}: private dir must already be 0700 when bytes land`).toBe(0o700);
    expect(finals.includes(w.path), `${w.path}: never write the final file directly (temp file + mv)`).toBe(false);
  }
  const intoFinal = dev.fs.moves.filter((m) => finals.includes(m.dst));
  expect(intoFinal.length, "final files arrive via mv").toBeGreaterThan(0);
  for (const m of intoFinal) expect(m.srcMode & 0o777, `${m.src} → ${m.dst}: temp file is 0600 before mv`).toBe(0o600);
}

export const chunkBytes = (dev: FakeDevice): number =>
  dev.writes.filter((w) => w.chunk).reduce((sum, w) => sum + w.size, 0);
