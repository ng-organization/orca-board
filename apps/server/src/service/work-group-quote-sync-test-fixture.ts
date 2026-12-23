// 原话快照同步的测试台：假快照生成、接好假端口的服务，以及「远端落地是否合规」的断言。
// 假设备与假端口见 testing/work-group-quote-fleet-test-fixture.ts。
import { createHash } from "node:crypto";
import { posix } from "node:path";
import { parseJson } from "@orca-board/contract";
import { expect } from "vitest";
import { z } from "zod";
import type { FakeDevice, FakeFleet } from "../testing/work-group-quote-fleet-test-fixture.ts";
import type { FileView } from "../testing/work-group-quote-remote-fs-test-fixture.ts";
import {
  createWorkGroupQuoteSync, type EnsureQuoteSnapshotResult, type ExportedQuoteSnapshot, type WorkGroupQuoteSync,
  type WorkGroupQuoteSyncDeps,
} from "./work-group-quote-sync.ts";

export const CHUNK_LIMIT = 8 * 1024 * 1024;

interface Snap {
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

export interface QuoteSyncHarness {
  readonly svc: WorkGroupQuoteSync;
  readonly active: Set<string>;
  readonly clock: { now: number };
  /** 导出过几次；failure 设了就每次都导出失败。 */
  readonly exports: { count: number; failure: Error | null };
  snap: Snap;
}

/** 接上假端口与可控依赖的快照同步服务；deps 里的键原样并进依赖（也用来塞假「绕过开关」）。 */
export function makeQuoteSync(
  fleet: FakeFleet,
  options: {
    readonly active?: readonly string[];
    readonly snap?: Snap;
    readonly deps?: Partial<WorkGroupQuoteSyncDeps> & Readonly<Record<string, unknown>>;
  } = {},
): QuoteSyncHarness {
  const active = new Set(options.active ?? []);
  const clock = { now: 1_766_000_000_000 };
  const exports: QuoteSyncHarness["exports"] = { count: 0, failure: null };
  const live = { snap: options.snap ?? makeSnap(1) };
  const svc = createWorkGroupQuoteSync({
    client: fleet.client,
    dispatch: fleet.dispatch,
    exportSnapshot: (): Promise<ExportedQuoteSnapshot> => {
      exports.count += 1;
      if (exports.failure !== null) return Promise.reject(exports.failure);
      return Promise.resolve({ snapshotSha256: live.snap.sha, data: Buffer.from(live.snap.data) });
    },
    listActiveMemberMachines: () => Promise.resolve([...active]),
    now: () => clock.now,
    ...options.deps,
  });
  return Object.assign(live, { svc, active, clock, exports });
}

const anyReason: unknown = expect.stringMatching(/\S/u);
/** 失败的结果：ok 为 false，且 reason 写明了原因（非空白）。 */
export const REFUSED: unknown = { ok: false, reason: anyReason };

const SYNCED: EnsureQuoteSnapshotResult = { ok: true };

/** 派活前同步一次并要求成功。 */
export async function ensureOk(h: QuoteSyncHarness, ...machines: readonly string[]): Promise<void> {
  for (const machine of machines) {
    await expect(h.svc.ensureMachineQuoteSnapshot(machine), machine).resolves.toEqual(SYNCED);
  }
}

const MetaSchema = z.object({
  snapshotPath: z.string(),
  snapshotSha256: z.string(),
  lastHubHeartbeatMs: z.number(),
});

interface SyncedLayout {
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
