// 远端探测走单独的连接（只读接口小单返工）：hc 的一条连接一次只跑一条命令，派活的 git fetch / clone 占着
// 每台电脑共用的那条时，探测不能排在后面被记成超时。真的后台和 HerdrClient、真的子进程，假 herdr-core。
import { existsSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { parseJson } from "@orca-board/contract";
import { afterEach, expect, it, vi } from "vitest";
import { z } from "zod";
import { fakeHcExecWireResult } from "../adapters/herdr-exec-test-fixture.ts";
import { createHerdrClient } from "../adapters/herdr-client.ts";
import { createNoopLogger } from "../adapters/logger.ts";
import { api } from "../device-pairing-test-fixture.ts";
import { startServer } from "../index.ts";
import { startFakeHerdrServer } from "../testing/fake-herdr-server.ts";
import { IDLE_HOST, runLoadProbe } from "../testing/machine-load-probe-test-fixture.ts";

const ResponseSchema = z.object({
  machines: z.array(z.object({ machineLabel: z.string().nullable(), load: z.object({ status: z.string() }) })),
});
const ExecSchema = z.object({ argv: z.array(z.string()) });

const cleanups: (() => void | Promise<void>)[] = [];
afterEach(async () => {
  vi.useRealTimers();
  while (cleanups.length > 0) await cleanups.pop()?.();
});

function isAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch (err: unknown) {
    if (err instanceof Error && "code" in err && err.code === "ESRCH") return false;
    throw err;
  }
}

async function boot(probe: "answers" | "hangs") {
  const dir = mkdtempSync(join(tmpdir(), "orca-probe-conn-"));
  cleanups.push(() => { rmSync(dir, { recursive: true, force: true }); });
  const pidFile = join(dir, "spawns.log");
  const never = new Promise<never>(() => undefined);
  let longCommands = 0;
  let probes = 0;
  let longCommand: Promise<unknown> | undefined;
  let longCommandError: unknown;
  const core = await startFakeHerdrServer({
    machines: [{ name: "box" }],
    relay: { pidFile },
    handlers: {
      "machine.exec": async (params) => {
        const { argv } = ExecSchema.parse(params);
        if (argv[0] === "git") {
          longCommands += 1;
          return never;
        }
        if (!argv.some((arg) => arg.includes("loadavg"))) return fakeHcExecWireResult();
        probes += 1;
        if (probe === "hangs") return never;
        const result = await runLoadProbe(argv, IDLE_HOST);
        return fakeHcExecWireResult({ stdout: result.stdout.toString("utf8") });
      },
    },
  });
  cleanups.push(() => core.close());
  const client = createHerdrClient({
    bin: core.hcBin, reconnectInitialMs: 20, reconnectMaxMs: 100, heartbeatTimeoutMs: 10_000, logger: createNoopLogger(),
  });
  const server = await startServer({
    configOptions: { env: { ORCA_HOME: join(dir, "home"), ORCA_PORT: "0", ORCA_TAILSCALE_BIN: "/nonexistent" }, homeDir: join(dir, "home") },
    boardDistDir: "", logger: createNoopLogger(), herdrClient: client,
    sessionLocator: { locate: () => Promise.resolve({ kind: "empty" }) },
    projectResolver: { resolveProject: () => Promise.reject(new Error("no terminals here")), lookupRemoteRepo: () => Promise.resolve(null), clearCache: () => undefined },
    createGithubCliAdapter: () => ({
      readJson: () => Promise.resolve({ ok: false, reason: "failed" } as const),
      readApi: () => Promise.resolve({ ok: false, reason: "failed" } as const),
      dispose: () => undefined,
    }),
  });
  cleanups.push(() => server.stop());

  const alive = (): number[] => (existsSync(pidFile) ? readFileSync(pidFile, "utf8") : "")
    .split("\n").filter((line) => line.trim() !== "").map(Number).filter(isAlive);
  const remoteStatus = async (): Promise<string | undefined> => {
    const result = await api(server, "GET", "/machine-overview", { token: server.ownerToken });
    return parseJson(result.text, ResponseSchema).machines.find((machine) => machine.machineLabel === "box")?.load.status;
  };
  const occupySharedConnection = async (): Promise<void> => {
    // 这条一直不回，收尾关客户端时才失败。
    longCommand = client.execOnMachine({ machineName: "box", argv: ["git", "fetch"], timeoutSeconds: 30 });
    longCommand.catch((err: unknown) => { longCommandError = err; });
    await vi.waitFor(() => { expect(longCommands).toBe(1); });
  };
  const longCommandFailed = (): boolean => longCommand !== undefined && longCommandError !== undefined;
  return { alive, remoteStatus, occupySharedConnection, longCommandFailed, probeCount: () => probes };
}

it("同一台有长命令在跑，探测照样 ok，用完那条连接就关掉", async () => {
  const rig = await boot("answers");
  await rig.occupySharedConnection();
  const before = rig.alive();

  expect(await rig.remoteStatus()).toBe("ok");
  await vi.waitFor(() => { expect(rig.alive().filter((pid) => !before.includes(pid))).toEqual([]); });
  expect(rig.longCommandFailed()).toBe(false);
});

it("探测一直不回：接口放弃以后，那条连接过了时限也会关掉，不留着越积越多", async () => {
  // 时限（接口 3.5 秒、连接 6 秒）用假时钟拨过去，不真等。
  vi.useFakeTimers({ shouldAdvanceTime: true, toFake: ["setTimeout", "clearTimeout"] });
  const rig = await boot("hangs");
  await rig.occupySharedConnection();
  const before = rig.alive();

  const status = rig.remoteStatus();
  await vi.waitFor(() => { expect(rig.probeCount()).toBe(1); });
  await vi.advanceTimersByTimeAsync(7_000);
  expect(await status).toBe("probe_timeout");
  await vi.waitFor(() => { expect(rig.alive().filter((pid) => !before.includes(pid))).toEqual([]); });
});
