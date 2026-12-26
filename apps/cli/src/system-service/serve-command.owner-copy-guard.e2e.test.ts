import { mkdir, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { parseJson } from "@orca-board/contract";
import { afterEach, describe, expect, it } from "vitest";
import { z } from "zod";
import {
  REFUSED_BEFORE_ACTING,
  refusalVerdict,
  requireBackendGuard,
  requireCliGuard,
  runBackend,
  runOrca,
  startBackend,
  withoutXdgDataDirs,
} from "../shared/owner-copy-guard.e2e-helper.ts";
import {
  MARKER,
  OWNER_PORT,
  createGuardSandbox,
  exists,
  ownerCopyPaths,
  seatbeltMark,
  seatbeltSince,
  type GuardSandbox,
} from "../shared/owner-copy-sandbox.e2e-helper.ts";

const cleanups: Array<() => Promise<void>> = [];
let backendGuard: Promise<void> | undefined;
let cliGuard: Promise<void> | undefined;

afterEach(async () => {
  for (const fn of cleanups.splice(0).reverse()) await fn();
});

async function sandbox(): Promise<GuardSandbox> {
  const sb = await createGuardSandbox();
  cleanups.push(sb.cleanup);
  return sb;
}

function isolatedEnv(sb: GuardSandbox): Record<string, string> {
  return { ...sb.env, [MARKER]: "1", ORCA_HOME: sb.iso, ORCA_HC_BIN: sb.fakeHc };
}

function ownLogDir(sb: GuardSandbox): Record<string, string> {
  return { ORCA_LOG_DIR: join(sb.root, "own-logs") };
}

async function expectNothingOpenedIn(iso: string): Promise<void> {
  expect(await exists(join(iso, "data"))).toBe(false);
  expect(await exists(join(iso, "state"))).toBe(false);
}

describe("#205 1a 后台的本套目录撞上交办人那份：真进程在开锁、开库、写日志之前被拒", () => {
  it("#205 1a HOME 为空（退回系统账号家目录）：被拒，诊断日志只写到标准错误，没写进交办人的日志目录", async () => {
    backendGuard ??= requireBackendGuard();
    await backendGuard;
    const sb = await sandbox();
    const owner = ownerCopyPaths();
    const env = withoutXdgDataDirs({ ...sb.env, [MARKER]: "1", HOME: "", ORCA_PORT: "0", ORCA_HC_BIN: sb.fakeHc });
    const since = await seatbeltMark(sb);
    const run = await runBackend(env);
    expect(await refusalVerdict(sb, run, {
      mentionsOneOf: [owner.configDir, owner.dataDir, owner.stateDir, owner.logDir],
      fix: "path",
      since,
    }), run.stderr).toEqual(REFUSED_BEFORE_ACTING);
  });

  it("#205 1a ORCA_LOG_DIR 指进交办人的日志目录：被拒，诊断日志没写进那个目录，本次的锁和库都没开", async () => {
    backendGuard ??= requireBackendGuard();
    await backendGuard;
    const sb = await sandbox();
    const owner = ownerCopyPaths();
    const since = await seatbeltMark(sb);
    const run = await runBackend({ ...isolatedEnv(sb), ORCA_LOG_DIR: owner.logDir, ORCA_PORT: "0" });
    expect(await refusalVerdict(sb, run, { mentionsOneOf: [owner.logDir], fix: "path", since }), run.stderr).toEqual(REFUSED_BEFORE_ACTING);
    await expectNothingOpenedIn(sb.iso);
  });
});

describe("#205 1b 后台要听 47821：在开锁、开库之前被拒", () => {
  it("#205 1b `orca serve --port 47821`：被拒，后台没起来", async () => {
    cliGuard ??= requireCliGuard();
    await cliGuard;
    const sb = await sandbox();
    const since = await seatbeltMark(sb);
    const run = await runOrca(["serve", "--port", String(OWNER_PORT)], { ...isolatedEnv(sb), ...ownLogDir(sb) });
    expect(await refusalVerdict(sb, run, { mentionsOneOf: [String(OWNER_PORT)], fix: "port", since }), run.stderr).toEqual(REFUSED_BEFORE_ACTING);
    await expectNothingOpenedIn(sb.iso);
  });

  it("#205 1b ORCA_PORT=47821：后台被拒", async () => {
    const sb = await sandbox();
    const since = await seatbeltMark(sb);
    const run = await runBackend({ ...isolatedEnv(sb), ...ownLogDir(sb), ORCA_PORT: String(OWNER_PORT) });
    expect(await refusalVerdict(sb, run, { mentionsOneOf: [String(OWNER_PORT)], fix: "port", since }), run.stderr).toEqual(REFUSED_BEFORE_ACTING);
    await expectNothingOpenedIn(sb.iso);
  });

  it("#205 1b 配置文件 [server] port = 47821：后台被拒", async () => {
    const sb = await sandbox();
    await mkdir(join(sb.iso, "config"), { recursive: true });
    await writeFile(join(sb.iso, "config", "config.toml"), `[server]\nport = ${String(OWNER_PORT)}\n`, "utf8");
    const since = await seatbeltMark(sb);
    const run = await runBackend({ ...isolatedEnv(sb), ...ownLogDir(sb) });
    expect(await refusalVerdict(sb, run, { mentionsOneOf: [String(OWNER_PORT)], fix: "port", since }), run.stderr).toEqual(REFUSED_BEFORE_ACTING);
    await expectNothingOpenedIn(sb.iso);
  });
});

describe("#205 2 设了标记、用单独的目录和端口：后台照常起来，orca serve 起的后台环境里有标记", () => {
  it("#205 2 后台照常起来并应答健康检查", async () => {
    const sb = await sandbox();
    const since = await seatbeltMark(sb);
    const backend = await startBackend({ ...isolatedEnv(sb), ORCA_PORT: "0" });
    cleanups.push(backend.stop);
    expect(backend.baseUrl, backend.output).not.toBeNull();
    const health = await fetch(`${backend.baseUrl ?? "http://127.0.0.1:1"}/health`);
    expect(health.status).toBe(200);
    expect((await seatbeltSince(sb, since)).violations).toEqual([]);
  });

  it("#205 2 `orca serve` 起的后台进程环境里有标记", async () => {
    const sb = await sandbox();
    const stub = join(sb.root, "stub-server.mjs");
    await writeFile(stub, "process.stdout.write(JSON.stringify({ marker: process.env.ORCA_ISOLATED_RUN ?? null }) + '\\n');\n", "utf8");
    const run = await runOrca(["serve"], { ...isolatedEnv(sb), ORCA_PORT: "0", ORCA_SERVER_ENTRY: stub });
    expect(run.code, run.stderr).toBe(0);
    const lastLine = run.stdout.trim().split("\n").at(-1) ?? "";
    expect(parseJson(lastLine, z.object({ marker: z.string().nullable() })).marker).toBe("1");
  });
});
