// #1356 读对话不跟认项目抢连接：三处真入口（一轮的批量读、对话页的读、找对话文件）都得走读对话那条连接。
// 连接池会分开、调用的地方却忘了说走哪条，等于没分开；那种漏法只有从真入口发起才看得出来。
// 真的 HerdrClient、真的子进程，假 herdr-core 由 startFakeHerdrServer 起；每开一条连接就多一个进程。
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { MachineCodeSchema } from "@orca-board/contract";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { startFakeHerdrServer, type FakeHerdrServerHandle } from "../testing/fake-herdr-server.ts";
import { createHerdrClient } from "./herdr-client.ts";
import { fakeHcExecWireResult } from "./herdr-exec-test-fixture.ts";
import type { HerdrClientPort } from "./herdr-types.ts";
import { createNoopLogger } from "./logger.ts";
import { PerMachineSerialQueue, createRemoteFileSliceReader } from "./remote-file-slice-reader.ts";
import { readRemoteFileTails } from "./remote-file-tail-batch.ts";
import { locateRemoteSession } from "./session-locator-remote.ts";

const machineName = "box";
const machineCode = MachineCodeSchema.parse("m2");
const timeoutSeconds = 5;

let dir = "";
let core: FakeHerdrServerHandle;
let client: HerdrClientPort;
let conversationCommands = 0;

const openedConnections = (): number =>
  readFileSync(join(dir, "spawns.log"), "utf8").split("\n").filter((line) => line.trim() !== "").length;

function isGit(params: unknown): boolean {
  return typeof params === "object" && params !== null && "argv" in params && Array.isArray(params.argv) && params.argv[0] === "git";
}

beforeEach(async () => {
  dir = mkdtempSync(join(tmpdir(), "orca-conv-callers-"));
  conversationCommands = 0;
  core = await startFakeHerdrServer({
    relay: { pidFile: join(dir, "spawns.log") },
    handlers: {
      "machine.exec": (params) => {
        if (isGit(params)) return fakeHcExecWireResult({ stdout: "git" });
        conversationCommands += 1;
        return new Promise<never>(() => undefined);
      },
    },
  });
  client = createHerdrClient({ bin: core.hcBin, reconnectInitialMs: 20, reconnectMaxMs: 100, heartbeatTimeoutMs: 400, logger: createNoopLogger() });
});

afterEach(async () => {
  await client.close();
  await core.close();
  rmSync(dir, { recursive: true, force: true });
});

it.each<{ readonly what: string; readonly start: (queue: PerMachineSerialQueue) => Promise<unknown> }>([
  {
    what: "一轮的批量读",
    start: (queue) => readRemoteFileTails({
      herdrClient: client, machineName, machineCode, timeoutSeconds, queue, maxTailBytes: 4,
      requests: [{ filePath: "/work/a.jsonl", wantTail: true, known: null }],
    }),
  },
  {
    what: "对话页的读",
    start: (queue) => createRemoteFileSliceReader({ herdrClient: client, machineName, machineCode, timeoutSeconds, queue }).readTail("/work/a.jsonl", 4),
  },
  {
    what: "找对话文件",
    start: (queue) => locateRemoteSession({
      herdrClient: client, remoteQueue: queue, timeoutSeconds,
      target: { provider: "claude_code", machineCode, hcMachineName: machineName, machineConnected: true, rootPid: 1, foregroundPid: 1, cwd: "/work" },
    }),
  },
])("$what 一直不回：同一台机器认项目的命令走另一条连接，照样办完", async ({ start }) => {
  const reading = Promise.allSettled([start(new PerMachineSerialQueue())]);
  await vi.waitFor(() => { expect(conversationCommands).toBe(1); });
  expect(openedConnections()).toBe(1);
  const git = await client.execOnMachine({ machineName, machineCode, argv: ["git", "status"], timeoutSeconds });
  expect(git.stdout.toString("utf8")).toBe("git");
  expect(openedConnections(), "认项目应该另开一条连接").toBe(2);
  await client.close();
  await reading;
});
