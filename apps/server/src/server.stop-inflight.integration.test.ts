import { appendFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, watch, writeFileSync, type FSWatcher } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { CONTRACT_VERSION, CONTRACT_VERSION_HEADER, ConversationSessionIdSchema } from "@orca-board/contract";
import { afterEach, expect, it } from "vitest";
import type { SessionLocatorPort } from "./adapters/conversation-types.ts";
import { createLocalFileSliceReader, type FileSliceReaderPort } from "./adapters/local-file-slice-reader.ts";
import { startServer, type RunningServer } from "./index.ts";
import { startFakeHerdrServer, type FakeHerdrServerHandle } from "./testing/fake-herdr-server.ts";
import { findRunningProcessesByCmdline } from "./testing/host-process-inspection-test-fixture.ts";

// #480 验收标准 1、2：后台已经接下交办人的操作（发消息、叫停、传图），这些操作要另起一个 `hc connect` 进程去找
// herdr-core 办；herdr-core 还没回话时后台被停（测试收尾、服务重启都会这样）。server.stop() 返回以后，
// 不得再有它起的 hc 进程活着，它的目录要能一次删干净。
//
// 主干 35a59f8 的 CI 里，board-composer-review.e2e 的收尾就是这样挂的：浏览器关掉、server.stop() 开始以后，
// 后台才为页面上刚点的「发送」起了 hc 进程；假 hc 往临时目录写 send-count.txt，stop() 返回时它还活着，
// afterEach 删临时目录时目录里又冒出文件，报 ENOTEMPTY。
//
// 假 hc 只认 `connect`：列出一个本机 Claude Code 终端；terminal.send / terminal.interrupt / terminal.put
// 只记一笔「收到了」，不回话（真 hc 办这些事本来就可能要等几十秒，后台给 terminal.send 留了 70 秒）。

const AGENT_PATH = `/api/agents/${encodeURIComponent("m1:t1")}`;

interface Fixture {
  readonly rootDir: string;
  readonly fakeHcBin: string;
  readonly receivedLog: string;
  readonly server: RunningServer;
}

const tempDirs: string[] = [];
const fakeBins: string[] = [];
const servers: RunningServer[] = [];
const fakeHerdrs: FakeHerdrServerHandle[] = [];

function errorCode(err: unknown): string | undefined {
  return err instanceof Error && "code" in err && typeof err.code === "string" ? err.code : undefined;
}

/** 这台机器上命令行里带着 `fakeHcBin` 的进程（pid + 命令行）。 */
function runningProcessesOf(fakeHcBin: string): string[] {
  return findRunningProcessesByCmdline(fakeHcBin);
}

function readLines(file: string): string[] {
  return existsSync(file) ? readFileSync(file, "utf8").split("\n").filter((l) => l !== "") : [];
}

/** `file` 里出现 `line` 这一行时兑现；靠目录变动事件来等，不按时间轮询。 */
function whenLineAppears(dir: string, file: string, line: string): { readonly seen: Promise<void>; readonly close: () => void } {
  let watcher: FSWatcher | undefined;
  const seen = new Promise<void>((done) => {
    const check = (): void => {
      if (!readLines(file).includes(line)) return;
      watcher?.close();
      done();
    };
    watcher = watch(dir, check);
    check();
  });
  return { seen, close: () => { watcher?.close(); } };
}

async function startFakeHc(workDir: string, receivedLog: string): Promise<FakeHerdrServerHandle> {
  // 发消息前后台要确认 AI 的进程活着，所以终端的 pid 指向这个测试进程。
  const hold = (method: string) => () => {
    appendFileSync(receivedLog, `${method}\n`);
    return new Promise<never>(() => undefined);
  };
  return startFakeHerdrServer({
    coreInfo: { id: "local-core", name: "local-host" },
    terminals: [{
      address: "t1", name: "claude-480", labels: {}, parent: null, argv: ["claude"], cwd: workDir, state: "live",
      createdMs: Date.parse("2026-12-10T08:00:00.000Z"), statusMs: Date.parse("2026-12-10T08:00:01.000Z"),
      turn: 1, reported: true, pid: process.pid, screen: "SCREEN_480",
      status: { state: "working", app: "claude-code" },
      foreground: { pid: process.pid, name: "claude", argv: ["claude"], cwd: workDir },
    }],
    handlers: {
      "terminal.send": hold("terminal.send"),
      "terminal.interrupt": hold("terminal.interrupt"),
      "terminal.put": hold("terminal.put"),
    },
  });
}

function locatorFor(workDir: string, convFile: string): SessionLocatorPort {
  return {
    locate: (target) => Promise.resolve(target.cwd === workDir
      ? {
          kind: "located",
          session: {
            provider: "claude_code", sessionId: ConversationSessionIdSchema.parse("sess-480"),
            filePath: convFile, fullFilePath: null, fileExists: true,
          },
        }
      : { kind: "empty" }),
  };
}

async function startFixture(prefix: string, localFileReader?: FileSliceReaderPort): Promise<Fixture> {
  const rootDir = mkdtempSync(join(tmpdir(), prefix));
  tempDirs.push(rootDir);
  const workDir = join(rootDir, "work");
  mkdirSync(workDir, { recursive: true });
  const convFile = join(rootDir, "sess-480.jsonl");
  writeFileSync(convFile, `${JSON.stringify({
    type: "assistant", timestamp: "2026-12-10T08:00:00.000Z",
    message: { role: "assistant", content: [{ type: "text", text: "ready" }] },
  })}\n`, "utf8");
  const receivedLog = join(rootDir, "hc-received.log");
  const fakeHerdr = await startFakeHc(workDir, receivedLog);
  fakeHerdrs.push(fakeHerdr);
  const fakeHcBin = fakeHerdr.hcBin;
  fakeBins.push(fakeHcBin);
  const server = await startServer({
    configOptions: {
      env: {
        ORCA_HOME: join(rootDir, "orca-home"), ORCA_PORT: "0", ORCA_HC_BIN: fakeHcBin,
        HC_SESSION: `isolated-${prefix}`, XDG_RUNTIME_DIR: join(rootDir, "xdg-rt"), XDG_DATA_HOME: join(rootDir, "xdg-data"),
      },
    },
    sessionLocator: locatorFor(workDir, convFile),
    ...(localFileReader !== undefined ? { localFileReader } : {}),
  });
  servers.push(server);
  return { rootDir, fakeHcBin, receivedLog, server };
}

function ownerHeaders(server: RunningServer, json: boolean): Record<string, string> {
  return {
    [CONTRACT_VERSION_HEADER]: CONTRACT_VERSION, authorization: `Bearer ${server.ownerToken}`,
    ...(json ? { "content-type": "application/json" } : {}),
  };
}

type OwnerAction = "send" | "interrupt" | "image";

const HC_METHOD: Readonly<Record<OwnerAction, string>> = {
  send: "terminal.send", interrupt: "terminal.interrupt", image: "terminal.put",
};

/** 以交办人身份发起一个操作；abort() 相当于关掉浏览器，`settled` 在请求有了结果（含连接断开）后兑现。 */
type RequestOutcome =
  | { readonly ok: true; readonly status: number; readonly body: string }
  | { readonly ok: false; readonly reason: string };

function startOwnerAction(server: RunningServer, action: OwnerAction): { readonly abort: () => void; readonly settled: Promise<RequestOutcome> } {
  const ac = new AbortController();
  let init: RequestInit;
  let path: string;
  if (action === "send") {
    path = `${AGENT_PATH}/messages`;
    init = { headers: ownerHeaders(server, true), body: JSON.stringify({ expectedStatus: "working", text: "hello 480" }) };
  } else if (action === "interrupt") {
    path = `${AGENT_PATH}/interrupt`;
    init = { headers: ownerHeaders(server, true), body: JSON.stringify({ confirmed: true }) };
  } else {
    const form = new FormData();
    form.set("file", new File([new Uint8Array([0x89, 0x50, 0x4e, 0x47])], "shot.png", { type: "image/png" }));
    path = `${AGENT_PATH}/images`;
    init = { headers: ownerHeaders(server, false), body: form };
  }
  const settled = fetch(`${server.baseUrl}${path}`, { ...init, method: "POST", signal: ac.signal }).then(
    async (res): Promise<RequestOutcome> => ({ ok: true, status: res.status, body: await res.text() }),
    // 被 abort() 或后台断开连接也算这次请求有了结果。
    (err: unknown): RequestOutcome => ({ ok: false, reason: err instanceof Error ? err.message : String(err) }),
  );
  return { abort: () => { ac.abort(); }, settled };
}

function killIfRunning(pid: number): void {
  try {
    process.kill(pid, "SIGKILL");
  } catch (err: unknown) {
    if (errorCode(err) !== "ESRCH") throw err;
  }
}

afterEach(async () => {
  while (servers.length > 0) await servers.pop()?.stop();
  while (fakeHerdrs.length > 0) await fakeHerdrs.pop()?.close();
  // 没过的时候（现在的代码）会留下还活着的假 hc：先收掉、等它们真的退出，再删目录。
  for (const bin of fakeBins.splice(0)) {
    for (const proc of runningProcessesOf(bin)) killIfRunning(Number(proc.split(" ")[0]));
    await expect.poll(() => runningProcessesOf(bin), { message: "收尾：留下的假 hc 已退出" }).toEqual([]);
  }
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop();
    if (dir !== undefined) rmSync(dir, { recursive: true, force: true });
  }
});

it.each<[OwnerAction, string]>([
  ["send", "发消息"],
  ["interrupt", "叫停"],
  ["image", "传图"],
])("#480 标准 2：%s（%s）已交给 hc、hc 还没回话，交办人关了页面后停后台：stop() 返回后没有它起的 hc 进程活着，目录能一次删干净", async (action) => {
  const fx = await startFixture(`orca-stop-inflight-480-${action}-`);
  const op = startOwnerAction(fx.server, action);
  await expect.poll(() => readLines(fx.receivedLog), { message: "假 hc 收到了这次操作" }).toContain(HC_METHOD[action]);
  expect(runningProcessesOf(fx.fakeHcBin), "假 hc 活着时应能被查到").not.toEqual([]);
  op.abort();
  await op.settled;

  await fx.server.stop();

  expect(runningProcessesOf(fx.fakeHcBin), "server.stop() 返回后，它起的 hc 进程不该还活着").toEqual([]);
  expect(() => { rmSync(fx.rootDir, { recursive: true }); }, "server.stop() 返回后，它的目录能一次删干净").not.toThrow();
});

it("#480 标准 1、2（CI 里的顺序）：后台已接下发消息、还没交给 hc 时开始停后台，这次发消息在 stop() 开始以后才往下走：stop() 返回后没有它起的 hc 进程活着，目录能一次删干净", async () => {
  // 让这次发消息停在「交给 hc 之前」：后台发消息前会先量一下对话文件多长，这一步先按住。
  const real = createLocalFileSliceReader();
  let armed = false;
  let release: () => void = () => undefined;
  let markParked: () => void = () => undefined;
  const parked = new Promise<void>((done) => { markParked = done; });
  const gatedReader: FileSliceReaderPort = {
    ...real,
    statFile: async (filePath) => {
      if (armed) {
        armed = false;
        await new Promise<void>((done) => { release = done; markParked(); });
      }
      return real.statFile(filePath);
    },
  };
  const fx = await startFixture("orca-stop-inflight-480-late-", gatedReader);

  armed = true;
  const op = startOwnerAction(fx.server, "send");
  await parked;
  expect(runningProcessesOf(fx.fakeHcBin), "停后台前活着的假 hc 应能被查到").not.toEqual([]);

  // 跟 CI 里一样：stop() 先开始，这次发消息随后才往下走。
  const reachedHc = whenLineAppears(fx.rootDir, fx.receivedLog, "terminal.send");
  const stopping = fx.server.stop();
  release();
  // 等这次发消息走到头：要么已经交给了 hc，要么后台对这个请求给了结果（拒绝、报错或断开）。然后交办人关掉页面。
  await Promise.race([reachedHc.seen, op.settled]);
  reachedHc.close();
  op.abort();
  await op.settled;
  await stopping;

  expect(runningProcessesOf(fx.fakeHcBin), "server.stop() 返回后，它起的 hc 进程不该还活着").toEqual([]);
  expect(() => { rmSync(fx.rootDir, { recursive: true }); }, "server.stop() 返回后，它的目录能一次删干净").not.toThrow();
});
