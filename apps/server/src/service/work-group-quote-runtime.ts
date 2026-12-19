import { existsSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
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

function exportLocalPureHashQuoteSnapshot(
  cacheDir: string,
  exportedAtMs: number,
): ExportedQuoteSnapshot {
  const localDbPath = join(cacheDir, OWNER_QUOTE_DB_FILE);
  if (!existsSync(localDbPath)) {
    throw new Error(
      "Local owner-quote index database is missing; cannot export pure-hash quote snapshot for remote dispatch.",
    );
  }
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
  return createWorkGroupQuoteSync({
    client: params.herdrClient,
    dispatch: params.herdrDispatch,
    now: () => nowFn().getTime(),
    exportSnapshot: () => {
      const cacheDir = resolveRuntimeOwnerQuoteCacheDir(params.homeDir, params.env);
      return Promise.resolve(exportLocalPureHashQuoteSnapshot(cacheDir, nowFn().getTime()));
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
