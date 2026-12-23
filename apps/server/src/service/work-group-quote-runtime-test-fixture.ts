// 看板服务端原话快照同步的测试台：真的本机原话库（临时目录里建）+ 纯内存假远端 r1，不起子进程。
import { mkdirSync, mkdtempSync, readdirSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { parseJson, type ListAgentsOutput, type Segment5BoardEvent } from "@orca-board/contract";
import { exportPureHashSnapshot, updateOwnerQuoteCache, verifyPureHashSnapshot } from "@orca-board/leak-scan";
import { expect } from "vitest";
import { z } from "zod";
import type { HerdrClientPort, HerdrTerminal } from "../adapters/herdr-types.ts";
import { createSqliteStore, type StoragePort } from "../adapters/sqlite-store.ts";
import { FakeFleet, type FakeDevice } from "../testing/work-group-quote-fleet-test-fixture.ts";
import type { BoardService } from "./board-service.ts";
import { createRuntimeWorkGroupQuoteSync } from "./work-group-quote-runtime.ts";
import type { WorkGroupQuoteSync } from "./work-group-quote-sync.ts";

export const REMOTE = "r1";
const OWNER_QUOTE_DB = "owner-quote.sqlite";

const cleanups: (() => void)[] = [];

/** 放进 afterEach：关服务和库、删临时目录。 */
export function runQuoteRuntimeCleanups(): void {
  while (cleanups.length > 0) cleanups.pop()?.();
}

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

/** members 里每一项覆盖缺省的成员终端。缺省：远端 r1 上跑着一个带 group / orca.role 标签的活成员终端，心跳会把 r1 当成要同步的远端机器。 */
function createHerdrClient(fleet: FakeFleet, members: readonly Partial<HerdrTerminal>[]): HerdrClientPort {
  const member: HerdrTerminal = {
    address: `${REMOTE}/w1`,
    parent: null,
    labels: { group: "wg-quote", "orca.role": "worker" },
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
    listTerminals: async () => ({ terminals: members.map((patch) => ({ ...member, ...patch })), hidden_finished: 0, machines: [...(await fleet.client.listMachines())] }),
    listMachines: () => fleet.client.listMachines(),
    execOnMachine: (params) => fleet.client.execOnMachine(params),
    readFile: (params) => fleet.client.readFile(params),
    getDoc: () => Promise.resolve({ value: null, version: 0 }),
    isConnected: () => true,
    close: () => Promise.resolve(),
  };
}

export function writeTranscript(claudeRoot: string, name: string, quotes: readonly string[]): void {
  const filePath = join(claudeRoot, "projects", "-quote-runtime-repo", `${name}.jsonl`);
  mkdirSync(dirname(filePath), { recursive: true });
  const lines = quotes.map(
    (quote) => `${JSON.stringify({ type: "user", message: { role: "user", content: quote } })}\n`,
  );
  writeFileSync(filePath, lines.join(""));
}

export function buildQuotes(count: number, tag: string): readonly string[] {
  const out: string[] = [];
  for (let i = 0; i < count; i += 1) {
    const words: string[] = [];
    for (let t = 0; t < 30; t += 1) words.push(`q${tag}${String(i)}x${String(t)}`);
    out.push(words.join(" "));
  }
  return out;
}

export interface QuoteRuntimeHarness {
  readonly root: string;
  readonly claudeRoot: string;
  readonly cacheDir: string;
  readonly dbPath: string;
  readonly fleet: FakeFleet;
  readonly dev: FakeDevice;
  readonly clock: { now: number };
  readonly svc: WorkGroupQuoteSync;
}

export function createQuoteRuntimeHarness(members: readonly Partial<HerdrTerminal>[] = [{}]): QuoteRuntimeHarness {
  const root = mkdtempSync(join(tmpdir(), "orca-quote-runtime-"));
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
    herdrClient: createHerdrClient(fleet, members),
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

export function resyncOwnerQuotes(h: QuoteRuntimeHarness): void {
  updateOwnerQuoteCache({ roots: [h.claudeRoot], cacheDir: h.cacheDir, excludeFile: join(h.root, "no-exclude.txt") });
}

export function readWriteGen(dbPath: string): number {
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
export function expectedLocalSnapshotSha(h: QuoteRuntimeHarness, label: string): string {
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
export function readRemoteState(h: QuoteRuntimeHarness, label: string): RemoteState {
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
export async function withIsolatedSystemTmpdir(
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
