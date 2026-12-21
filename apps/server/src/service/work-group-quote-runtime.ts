import { existsSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { LOCAL_MACHINE_CODE } from "@orca-board/contract";
import {
  exportPureHashSnapshot,
  resolveDefaultOwnerQuoteCacheDir,
} from "@orca-board/leak-scan";
import type { HerdrDispatchPort } from "../adapters/herdr-dispatch.ts";
import type { HerdrClientPort } from "../adapters/herdr-types.ts";
import type { StoragePort } from "../adapters/sqlite-store.ts";
import type { BoardService } from "./board-service.ts";
import { readAllWorkGroupRosters } from "./work-group-orphan-cleanup.ts";
import {
  createWorkGroupQuoteSync,
  type ExportedQuoteSnapshot,
  type WorkGroupQuoteSync,
} from "./work-group-quote-sync.ts";
import {
  buildMachineLookupFromViews,
  resolveTerminalRef,
} from "./work-group-terminal-address.ts";

const OWNER_QUOTE_DB_FILE = "owner-quote.sqlite";
const SNAPSHOT_TEMP_FILE = "hub-owner-quote.snapshot.sqlite";
const NON_NEG_INT_RE = /^(?:0|[1-9][0-9]*)$/u;

interface LocalQuoteSnapshotCacheKey {
  readonly cacheDir: string;
  readonly hashKeyHex: string;
  readonly writeGen: number;
}

interface CachedLocalQuoteSnapshot {
  readonly key: LocalQuoteSnapshotCacheKey;
  readonly exported: ExportedQuoteSnapshot;
}

interface RuntimeWorkGroupQuoteSyncParams {
  readonly herdrClient: HerdrClientPort;
  readonly herdrDispatch: HerdrDispatchPort;
  readonly boardService: BoardService;
  readonly store: StoragePort;
  readonly homeDir: string;
  readonly env?: Readonly<Record<string, string | undefined>>;
  readonly now?: () => Date;
}

function resolveRuntimeOwnerQuoteCacheDir(
  homeDir: string,
  env?: Readonly<Record<string, string | undefined>>,
): string {
  const effectiveEnv: Record<string, string | undefined> =
    env !== undefined
      ? { HOME: env["HOME"] ?? homeDir, ...env }
      : { ...process.env, HOME: process.env["HOME"] ?? homeDir };
  return resolveDefaultOwnerQuoteCacheDir(effectiveEnv);
}

function assertLocalQuoteDbExists(cacheDir: string): string {
  const localDbPath = join(cacheDir, OWNER_QUOTE_DB_FILE);
  if (!existsSync(localDbPath)) {
    throw new Error(
      "Local owner-quote index database is missing; cannot export pure-hash quote snapshot for remote dispatch.",
    );
  }
  return localDbPath;
}

function isSameQuoteSnapshotCacheKey(
  a: LocalQuoteSnapshotCacheKey,
  b: LocalQuoteSnapshotCacheKey,
): boolean {
  return a.cacheDir === b.cacheDir && a.hashKeyHex === b.hashKeyHex && a.writeGen === b.writeGen;
}

function parseWriteGenValue(raw: unknown): number | null {
  if (!(raw instanceof Uint8Array) || raw.byteLength === 0) return null;
  const text = Buffer.from(raw).toString("utf8");
  if (!NON_NEG_INT_RE.test(text)) return null;
  const value = Number(text);
  return Number.isSafeInteger(value) ? value : null;
}

function readLocalQuoteSnapshotCacheKey(
  cacheDir: string,
  localDbPath: string,
): LocalQuoteSnapshotCacheKey | null {
  let db: DatabaseSync | undefined;
  try {
    db = new DatabaseSync(localDbPath, { readOnly: true });
    db.exec("BEGIN;");
    const stmt = db.prepare("SELECT value FROM meta WHERE key = ?");
    const rawKey = stmt.get("hash_key")?.["value"];
    const rawGen = stmt.get("write_gen")?.["value"];
    db.exec("COMMIT;");
    if (!(rawKey instanceof Uint8Array) || rawKey.byteLength === 0) return null;
    const writeGen = parseWriteGenValue(rawGen);
    if (writeGen === null) return null;
    return { cacheDir, hashKeyHex: Buffer.from(rawKey).toString("hex"), writeGen };
  } catch (err: unknown) {
    if (err instanceof Error) return null;
    throw err;
  } finally {
    db?.close();
  }
}

function exportLocalPureHashQuoteSnapshot(
  cacheDir: string,
  exportedAtMs: number,
): ExportedQuoteSnapshot {
  const tempDir = mkdtempSync(join(tmpdir(), "orca-quote-snap-"));
  try {
    const snapshotPath = join(tempDir, SNAPSHOT_TEMP_FILE);
    const { snapshotSha256 } = exportPureHashSnapshot({
      cacheDir,
      snapshotPath,
      exportedAtMs,
    });
    const data = new Uint8Array(readFileSync(snapshotPath));
    return { snapshotSha256, data };
  } finally {
    rmSync(tempDir, { recursive: true, force: true });
  }
}

function createCachedLocalQuoteSnapshotExporter(): (
  cacheDir: string,
  exportedAtMs: number,
) => ExportedQuoteSnapshot {
  let cached: CachedLocalQuoteSnapshot | null = null;
  return (cacheDir: string, exportedAtMs: number): ExportedQuoteSnapshot => {
    let localDbPath: string;
    try {
      localDbPath = assertLocalQuoteDbExists(cacheDir);
    } catch (err: unknown) {
      cached = null;
      throw err;
    }
    const liveKey = readLocalQuoteSnapshotCacheKey(cacheDir, localDbPath);
    if (cached !== null && liveKey !== null && isSameQuoteSnapshotCacheKey(cached.key, liveKey)) {
      return cached.exported;
    }
    const exported = exportLocalPureHashQuoteSnapshot(cacheDir, exportedAtMs);
    cached = liveKey !== null ? { key: liveKey, exported } : null;
    return exported;
  };
}

function addRemoteMachineFromAddress(
  out: Set<string>,
  address: string,
): void {
  const slashIdx = address.indexOf("/");
  if (slashIdx <= 0) return;
  const machineName = address.slice(0, slashIdx);
  if (machineName.length > 0 && machineName !== LOCAL_MACHINE_CODE) {
    out.add(machineName);
  }
}

async function listActiveRemoteMemberMachines(params: {
  readonly herdrClient: HerdrClientPort;
  readonly boardService: BoardService;
  readonly store: StoragePort;
  readonly nowIso: string;
}): Promise<readonly string[]> {
  const [rosters, listed] = await Promise.all([
    readAllWorkGroupRosters(params.herdrClient),
    params.herdrClient.listTerminals(true),
  ]);
  const machineCtx = buildMachineLookupFromViews({
    boardService: params.boardService,
    store: params.store,
    machines: listed.machines,
    nowIso: params.nowIso,
  });
  const remoteMachines = new Set<string>();
  for (const roster of rosters) {
    for (const member of roster.members) {
      const resolved = resolveTerminalRef(member.terminalId, machineCtx);
      addRemoteMachineFromAddress(remoteMachines, resolved.address);
      addRemoteMachineFromAddress(remoteMachines, member.address);
    }
  }
  for (const terminal of listed.terminals) {
    if (terminal.state !== "live") continue;
    if (terminal.labels["group"] === undefined || terminal.labels["orca.role"] === undefined) {
      continue;
    }
    addRemoteMachineFromAddress(remoteMachines, terminal.address);
  }
  return [...remoteMachines];
}

export function createRuntimeWorkGroupQuoteSync(
  params: RuntimeWorkGroupQuoteSyncParams,
): WorkGroupQuoteSync {
  const nowFn = params.now ?? (() => new Date());
  const exportCachedSnapshot = createCachedLocalQuoteSnapshotExporter();
  return createWorkGroupQuoteSync({
    client: params.herdrClient,
    dispatch: params.herdrDispatch,
    now: () => nowFn().getTime(),
    exportSnapshot: () => {
      const cacheDir = resolveRuntimeOwnerQuoteCacheDir(params.homeDir, params.env);
      return Promise.resolve(exportCachedSnapshot(cacheDir, nowFn().getTime()));
    },
    listActiveMemberMachines: () =>
      listActiveRemoteMemberMachines({
        herdrClient: params.herdrClient,
        boardService: params.boardService,
        store: params.store,
        nowIso: nowFn().toISOString(),
      }),
  });
}
