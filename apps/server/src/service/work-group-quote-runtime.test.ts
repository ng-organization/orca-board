// #1110 验收测试（二）：看板服务按本机 owner-quote.sqlite 的 write_gen 缓存原话快照。
// 原话库没变时连续派发不再在系统临时目录重新导出整库快照、远端只刷新心跳；原话库一变（或被重建）立刻导出新快照并同步。
// 远端是纯内存假设备（FakeFleet），不起子进程；系统临时目录用 TMPDIR 临时指到一个空目录来观察。
import { mkdirSync, mkdtempSync, readdirSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import {
  parseJson,
  type ListAgentsOutput,
  type Segment5BoardEvent,
} from "@orca-board/contract";
import {
  exportPureHashSnapshot,
  updateOwnerQuoteCache,
  verifyPureHashSnapshot,
} from "@orca-board/leak-scan";
import { afterEach, describe, expect, it } from "vitest";
import { z } from "zod";
import type { HerdrClientPort, HerdrTerminal } from "../adapters/herdr-types.ts";
import { createSqliteStore, type StoragePort } from "../adapters/sqlite-store.ts";
import { FakeFleet, type FakeDevice } from "../testing/work-groups-874-fleet-test-fixture.ts";
import type { BoardService } from "./board-service.ts";
import { createRuntimeWorkGroupQuoteSync } from "./work-group-quote-runtime.ts";
import type { WorkGroupQuoteSync } from "./work-group-quote-sync.ts";

const REMOTE = "r1";
const OWNER_QUOTE_DB = "owner-quote.sqlite";

const cleanups: (() => void)[] = [];

afterEach(() => {
  while (cleanups.length > 0) cleanups.pop()?.();
});

function emptyStream(): AsyncGenerator<Segment5BoardEvent, void, void> {
  return (async function* () {
    const empty: readonly Segment5BoardEvent[] = [];
    for (const ev of empty) yield ev;
    await Promise.resolve();
  })();
}

function createIdleBoardService(): BoardService {
  return {
    start: () => Promise.resolve(),
    stop: () => Promise.resolve(),
    listAgents: (): ListAgentsOutput => ({ serverTime: "2026-12-21T00:00:00.000Z", latestSeq: 1, projects: [] }),
    markAgentRead: () => ({ ok: false, code: "AGENT_NOT_FOUND" }),
    subscribeEvents: () => emptyStream(),
    listMachineStates: () => [],
    pollMachinesOnce: () => Promise.resolve(),
    pruneExpiredCrashesOnce: () => undefined,
    getAgentRuntime: () => null,
    getTerminalRuntime: () => null,
    notifyConversationUpdated: () => undefined,
    onAgentLifecycleChange: () => () => undefined,
    readTerminalScreen: (terminalId) => Promise.resolve({ ok: false, code: "TERMINAL_NOT_FOUND", terminalId }),
    watchTerminalScreen: (terminalId) => Promise.resolve({ ok: false, code: "TERMINAL_NOT_FOUND", terminalId }),
  };
}

/** 远端 r1 上跑着一个带 group / orca.role 标签的活成员终端，心跳会把 r1 当成要同步的远端机器。 */
function createHerdrClient(fleet: FakeFleet): HerdrClientPort {
  const member: HerdrTerminal = {
    address: `${REMOTE}/w1`,
    parent: null,
    labels: { group: "wg-1110", "orca.role": "worker" },
    argv: [],
    cwd: "/",
    state: "live",
    created_ms: 0,
    title: "",
    turn: 0,
    reported: false,
  };
  return {
    start: () => Promise.resolve(),
    listTerminals: async () => ({ terminals: [member], hidden_finished: 0, machines: [...(await fleet.client.listMachines())] }),
    listMachines: () => fleet.client.listMachines(),
    execOnMachine: (params) => fleet.client.execOnMachine(params),
    readFile: (params) => fleet.client.readFile(params),
    getDoc: () => Promise.resolve({ value: null, version: 0 }),
    isConnected: () => true,
    close: () => Promise.resolve(),
  };
}

function writeTranscript(claudeRoot: string, name: string, quotes: readonly string[]): void {
  const filePath = join(claudeRoot, "projects", "-quote-runtime-repo", `${name}.jsonl`);
  mkdirSync(dirname(filePath), { recursive: true });
  const lines = quotes.map(
    (quote) => `${JSON.stringify({ type: "user", message: { role: "user", content: quote } })}\n`,
  );
  writeFileSync(filePath, lines.join(""));
}

function buildQuotes(count: number, tag: string): readonly string[] {
  const out: string[] = [];
  for (let i = 0; i < count; i += 1) {
    const words: string[] = [];
    for (let t = 0; t < 30; t += 1) words.push(`q${tag}${String(i)}x${String(t)}`);
    out.push(words.join(" "));
  }
  return out;
}

interface Harness {
  readonly root: string;
  readonly claudeRoot: string;
  readonly cacheDir: string;
  readonly dbPath: string;
  readonly fleet: FakeFleet;
  readonly dev: FakeDevice;
  readonly clock: { now: number };
  readonly svc: WorkGroupQuoteSync;
}

function createHarness(): Harness {
  const root = mkdtempSync(join(tmpdir(), "wgq-1110-"));
  cleanups.push(() => {
    rmSync(root, { recursive: true, force: true });
  });
  const claudeRoot = join(root, "claude");
  const cacheHome = join(root, "xdg-cache");
  const cacheDir = join(cacheHome, "orca-board", "owner-quote");
  writeTranscript(claudeRoot, "session-a", buildQuotes(40, "a"));
  updateOwnerQuoteCache({ roots: [claudeRoot], cacheDir, excludeFile: join(root, "no-exclude.txt") });

  const fleet = new FakeFleet({ [REMOTE]: { os: "Linux" } });
  const store: StoragePort = createSqliteStore({ dbFile: ":memory:", backupsDir: "" });
  cleanups.push(() => {
    store.close();
  });
  const clock = { now: 1_766_300_000_000 };
  const svc = createRuntimeWorkGroupQuoteSync({
    herdrClient: createHerdrClient(fleet),
    herdrDispatch: fleet.dispatch,
    boardService: createIdleBoardService(),
    store,
    homeDir: root,
    env: { HOME: root, XDG_CACHE_HOME: cacheHome },
    now: () => new Date(clock.now),
  });
  cleanups.push(() => {
    svc.close();
  });
  return { root, claudeRoot, cacheDir, dbPath: join(cacheDir, OWNER_QUOTE_DB), fleet, dev: fleet.device(REMOTE), clock, svc };
}

function resyncOwnerQuotes(h: Harness): void {
  updateOwnerQuoteCache({ roots: [h.claudeRoot], cacheDir: h.cacheDir, excludeFile: join(h.root, "no-exclude.txt") });
}

function readWriteGen(dbPath: string): number {
  const db = new DatabaseSync(dbPath, { readOnly: true });
  try {
    const value = db.prepare("SELECT value FROM meta WHERE key = 'write_gen'").get()?.["value"];
    if (!(value instanceof Uint8Array)) throw new Error("owner-quote meta.write_gen is missing");
    return Number(Buffer.from(value).toString("utf8"));
  } finally {
    db.close();
  }
}

/** 本机现在导出一份快照能得到的 snapshotSha256（导出到测试自己的目录，不碰系统临时目录）。 */
function expectedLocalSnapshotSha(h: Harness, label: string): string {
  const outDir = join(h.root, "expected");
  mkdirSync(outDir, { recursive: true });
  return exportPureHashSnapshot({ cacheDir: h.cacheDir, snapshotPath: join(outDir, `${label}.sqlite`) }).snapshotSha256;
}

interface RemoteState {
  readonly snapshotSha256: string;
  readonly lastHubHeartbeatMs: number;
  readonly snapshotIno: number;
  readonly snapshotBytes: Buffer;
}

const RemoteMetaSchema = z.object({ snapshotSha256: z.string(), lastHubHeartbeatMs: z.number() });
type RemoteMeta = z.infer<typeof RemoteMetaSchema>;

function parseMeta(data: Buffer): RemoteMeta | null {
  if (data[0] !== 0x7b) return null;
  try {
    return parseJson(data.toString("utf8"), RemoteMetaSchema);
  } catch (err: unknown) {
    if (err instanceof Error) return null;
    throw err;
  }
}

/** 远端应当恰好只有一份快照 + 一份元数据；快照本身要能通过纯哈希快照校验，且摘要与元数据一致。 */
function readRemoteState(h: Harness, label: string): RemoteState {
  const files = h.dev.fs.files();
  expect(files, `${label}: remote holds exactly the snapshot and its metadata`).toHaveLength(2);
  const metaFile = files.find((f) => parseMeta(f.data) !== null);
  const snapshotFile = files.find((f) => f !== metaFile);
  const meta = metaFile === undefined ? null : parseMeta(metaFile.data);
  if (meta === null || snapshotFile === undefined) throw new Error(`${label}: remote metadata or snapshot missing`);
  const verifyDir = join(h.root, "remote-verify");
  mkdirSync(verifyDir, { recursive: true });
  const localCopy = join(verifyDir, `${label}-${String(snapshotFile.ino)}.sqlite`);
  writeFileSync(localCopy, snapshotFile.data);
  const verified = verifyPureHashSnapshot(localCopy, meta.snapshotSha256);
  expect(verified, `${label}: remote snapshot passes pure-hash verification against its metadata`).toMatchObject({
    ok: true,
    snapshotSha256: meta.snapshotSha256,
  });
  return {
    snapshotSha256: meta.snapshotSha256,
    lastHubHeartbeatMs: meta.lastHubHeartbeatMs,
    snapshotIno: snapshotFile.ino,
    snapshotBytes: snapshotFile.data,
  };
}

interface TmpDirProbe {
  readonly entries: readonly string[];
  readonly mtimeNs: bigint;
}

function probeTmpDir(dir: string): TmpDirProbe {
  return { entries: readdirSync(dir), mtimeNs: statSync(dir, { bigint: true }).mtimeNs };
}

/**
 * 把系统临时目录（node:os tmpdir() 每次都现读 TMPDIR）临时指到一个新的空目录，跑完恢复。
 * 返回期间该目录的前后状态：只要有人在里面建过又删掉任何文件或目录，目录 mtime 就会变。
 */
async function withIsolatedSystemTmpdir(
  parent: string,
  run: () => Promise<void>,
): Promise<{ readonly dir: string; readonly before: TmpDirProbe; readonly after: TmpDirProbe }> {
  const dir = mkdtempSync(join(parent, "sys-tmp-"));
  const original = process.env["TMPDIR"];
  process.env["TMPDIR"] = dir;
  try {
    expect(tmpdir(), "precondition: system temp dir is redirected to the probe dir").toBe(dir);
    const before = probeTmpDir(dir);
    await run();
    return { dir, before, after: probeTmpDir(dir) };
  } finally {
    if (original === undefined) Reflect.deleteProperty(process.env, "TMPDIR");
    else process.env["TMPDIR"] = original;
  }
}

describe("#1110 AC2 原话库没变时不重复导出快照", () => {
  it("AC2: 首次派发导出快照并写到远端；write_gen 不变时连续派发与心跳不在系统临时目录生成快照文件，远端只刷新心跳元数据", async () => {
    const h = createHarness();
    await expect(h.svc.ensureMachineQuoteSnapshot(REMOTE)).resolves.toEqual({ ok: true });
    const first = readRemoteState(h, "first dispatch");
    expect(first.snapshotSha256, "first dispatch syncs the current local snapshot").toBe(
      expectedLocalSnapshotSha(h, "initial"),
    );
    expect(first.lastHubHeartbeatMs).toBe(h.clock.now);
    const genBefore = readWriteGen(h.dbPath);
    const chunkWritesBefore = h.dev.chunkWrites;
    const heartbeats: number[] = [];

    const probe = await withIsolatedSystemTmpdir(h.root, async () => {
      for (let round = 0; round < 3; round += 1) {
        h.clock.now += 10_000;
        await expect(h.svc.ensureMachineQuoteSnapshot(REMOTE), `dispatch round ${String(round)}`).resolves.toEqual({ ok: true });
        heartbeats.push(h.clock.now);
        h.clock.now += 10_000;
        await expect(h.svc.sendHubHeartbeat(), `heartbeat round ${String(round)}`).resolves.toEqual({ ok: true });
        heartbeats.push(h.clock.now);
      }
    });

    expect(readWriteGen(h.dbPath), "precondition: owner-quote write_gen did not change").toBe(genBefore);
    expect(probe.after.entries, `nothing left in system temp dir ${probe.dir}`).toEqual([]);
    expect(
      probe.after.mtimeNs,
      "no snapshot file/dir was created (even transiently) in the system temp dir while write_gen was unchanged",
    ).toBe(probe.before.mtimeNs);

    const settled = readRemoteState(h, "after unchanged rounds");
    expect(settled.snapshotSha256).toBe(first.snapshotSha256);
    expect(settled.lastHubHeartbeatMs, "remote heartbeat metadata refreshed by the last call").toBe(heartbeats.at(-1));
    expect(settled.snapshotIno, "remote snapshot file was not replaced").toBe(first.snapshotIno);
    expect(h.dev.chunkWrites, "no snapshot body was re-uploaded").toBe(chunkWritesBefore);
  });
});

describe("#1110 AC2 原话库变了立刻同步最新快照", () => {
  it("AC2: owner-quote.sqlite 更新使 write_gen 递增后，下一次派发立即导出新快照并把新 snapshotSha256 与快照文件同步到远端", async () => {
    const h = createHarness();
    await expect(h.svc.ensureMachineQuoteSnapshot(REMOTE)).resolves.toEqual({ ok: true });
    const first = readRemoteState(h, "first dispatch");
    const genBefore = readWriteGen(h.dbPath);

    writeTranscript(h.claudeRoot, "session-b", buildQuotes(20, "b"));
    resyncOwnerQuotes(h);
    expect(readWriteGen(h.dbPath), "precondition: updating owner quotes bumps write_gen").toBeGreaterThan(genBefore);
    const expectedSha = expectedLocalSnapshotSha(h, "updated");
    expect(expectedSha, "precondition: new quotes change the snapshot digest").not.toBe(first.snapshotSha256);
    const chunkWritesBefore = h.dev.chunkWrites;

    h.clock.now += 1_000;
    await expect(h.svc.ensureMachineQuoteSnapshot(REMOTE)).resolves.toEqual({ ok: true });
    const updated = readRemoteState(h, "after update");
    expect(updated.snapshotSha256, "remote now carries the latest snapshot digest").toBe(expectedSha);
    expect(updated.lastHubHeartbeatMs).toBe(h.clock.now);
    expect(updated.snapshotBytes.equals(first.snapshotBytes), "remote snapshot file content was replaced").toBe(false);
    expect(h.dev.chunkWrites, "the new snapshot body was uploaded").toBeGreaterThan(chunkWritesBefore);

    h.clock.now += 1_000;
    await expect(h.svc.sendHubHeartbeat()).resolves.toEqual({ ok: true });
    expect(readRemoteState(h, "heartbeat after update").snapshotSha256).toBe(expectedSha);
  });

  it("AC2: 原话库被删掉重建（新 hash_key，write_gen 与旧库相同）时不误用旧快照缓存", async () => {
    const h = createHarness();
    await expect(h.svc.ensureMachineQuoteSnapshot(REMOTE)).resolves.toEqual({ ok: true });
    const first = readRemoteState(h, "first dispatch");
    const oldGen = readWriteGen(h.dbPath);

    for (const suffix of ["", "-wal", "-shm"]) rmSync(`${h.dbPath}${suffix}`, { force: true });
    resyncOwnerQuotes(h);
    const db = new DatabaseSync(h.dbPath);
    try {
      db.prepare("UPDATE meta SET value = ? WHERE key = 'write_gen'").run(Buffer.from(String(oldGen), "utf8"));
    } finally {
      db.close();
    }
    expect(readWriteGen(h.dbPath), "precondition: rebuilt cache reports the same write_gen").toBe(oldGen);
    const expectedSha = expectedLocalSnapshotSha(h, "rebuilt");
    expect(expectedSha, "precondition: rebuilt cache (new hash_key) has a different snapshot digest").not.toBe(
      first.snapshotSha256,
    );

    h.clock.now += 1_000;
    await expect(h.svc.ensureMachineQuoteSnapshot(REMOTE)).resolves.toEqual({ ok: true });
    const rebuilt = readRemoteState(h, "after rebuild");
    expect(rebuilt.snapshotSha256, "remote snapshot follows the rebuilt cache, not the stale cached export").toBe(
      expectedSha,
    );
  });
});
