// #1081 验收测试夹具：看板发话时找对话文件失败照常发、送终端临时失败自动重发。
// 真起后台（startServer）和真看板（无头浏览器）；herdr-core 是假的（startFakeHerdrServer），只有一台空闲的 Claude 终端 m1:t1，
// 终端进程和终端里正在运行的 claude 进程（foreground）都用本测试进程的进程号（后台发前查「进程还活着」时查得到）。
// - 送终端（terminal.send）由 sendGate 开关控制：failing 为 true 时轮流抛「终端尚未就绪」（herdr 错误 kind=unavailable，后台映射成 TERMINAL_NOT_READY）
//   和一般连接错误（后台映射成 MACHINE_UNREACHABLE）；为 false 时成功，并把终端收到的文字原样记进 delivered。attempts / failures 记每次尝试。
// - 找对话文件用真的 createSessionLocator，只把本机进程探测器换成可切换的：locate.failing 为 true 时列进程抛出与 Node execFile 跑 ps 超时被杀同形的错误。
// - openConversation 开一个看板窗口（桌面 1280×800，或 390×844 的手机触屏 hasTouch + isMobile），打开 m1:t1 的对话，等对话内容出现。
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import type { Browser, Page } from "playwright-core";
import { z } from "zod";
import type { HerdrClientPort } from "../adapters/herdr-types.ts";
import type { LocalProcessProbe } from "../adapters/process-tree.ts";
import { PerMachineSerialQueue } from "../adapters/remote-file-slice-reader.ts";
import { createSessionLocator } from "../adapters/session-locator.ts";
import { freshLoginUrl, startBoardServer, withServerAndBrowser } from "../board-composer-slash-picker-test-fixture.ts";
import { U5_DESKTOP, U5_MOBILE, openAgentConversation } from "../board-conversation-u5-test-fixture.ts";
import type { RunningServer } from "../index.ts";
import { startFakeHerdrServer, type FakeHerdrServerHandle } from "./fake-herdr-server.ts";

const SEND_RETRY_AGENT_ID = "m1:t1";
/** 对话文件里最后一条回复的字样：看板上出现它，说明对话已经打开、可以发话。 */
const SEND_RETRY_REPLY_MARK = "REPLY_1081_CONVERSATION_READY";

const SESSION_ID = "sess-1081-send-retry";
const BORN_MS = Date.parse("2026-12-20T09:00:00.000Z");

/** 送终端开关与记录。 */
export interface SendGate {
  failing: boolean;
  attempts: number;
  failures: number;
  readonly delivered: string[];
}

/** 找对话文件开关：failing 为 true 时列进程一直失败。 */
interface LocateSwitch { failing: boolean }

interface OpenConversationOptions {
  readonly locale: "zh-CN" | "en";
  readonly touch: boolean;
}

export interface SendRetryBoard {
  readonly sendGate: SendGate;
  readonly locate: LocateSwitch;
  readonly openConversation: (options: OpenConversationOptions) => Promise<Page>;
}

const SendParamsSchema = z.object({ text: z.string() });

function nextSendFailure(failureNo: number): Error {
  if (failureNo % 2 === 1) {
    return Object.assign(new Error("terminal is not ready yet"), { code: -32001, data: { kind: "unavailable" } });
  }
  return new Error("connection to the machine was reset");
}

function terminalSendHandler(gate: SendGate): (params: unknown) => unknown {
  return (params) => {
    gate.attempts += 1;
    if (gate.failing) {
      gate.failures += 1;
      throw nextSendFailure(gate.failures);
    }
    gate.delivered.push(SendParamsSchema.parse(params).text);
    return { started: true, status: "ok", turn: 1 + gate.delivered.length };
  };
}

function psKilledByTimeout(): Error {
  const cmd = "ps -eo pid=,ppid=,comm=";
  return Object.assign(new Error(`Command failed: ${cmd}`), { cmd, killed: true, signal: "SIGTERM", code: null });
}

function switchableProbe(sw: LocateSwitch, claudeHome: string, convFile: string): LocalProcessProbe {
  const pid = process.pid;
  const sessionFile = join(claudeHome, "sessions", `${String(pid)}.json`);
  const sessionText = JSON.stringify({ sessionId: SESSION_ID, pid, transcriptPath: convFile });
  return {
    listProcesses: () => (sw.failing ? Promise.reject(psKilledByTimeout()) : Promise.resolve([{ pid, ppid: 1, startTimeTicks: null }])),
    listOpenFiles: () => Promise.resolve([]),
    readFileText: (path) => Promise.resolve(!sw.failing && path === sessionFile ? sessionText : null),
    fileExists: (path) => Promise.resolve(path === convFile),
    listDirEntries: () => Promise.resolve([]),
  };
}

function noRemoteHerdrClient(): HerdrClientPort {
  const unused = (): Promise<never> => Promise.reject(new Error("not used by the #1081 board fixture"));
  return { start: unused, listTerminals: unused, listMachines: unused, execOnMachine: unused, isConnected: () => true, close: () => Promise.resolve() };
}

function seedConversation(convFile: string): void {
  const lines = [
    { type: "user", timestamp: new Date(BORN_MS + 1_000).toISOString(), message: { content: "Owner opens the #1081 conversation." } },
    { type: "assistant", timestamp: new Date(BORN_MS + 2_000).toISOString(), message: { content: [{ type: "text", text: `${SEND_RETRY_REPLY_MARK} ok.` }] } },
  ];
  writeFileSync(convFile, lines.map((line) => `${JSON.stringify(line)}\n`).join(""), "utf8");
}

function startIdleClaudeCore(workDir: string, gate: SendGate): Promise<FakeHerdrServerHandle> {
  const pid = process.pid;
  return startFakeHerdrServer({
    coreInfo: { id: "send-1081-core", name: "send-1081-host" },
    terminals: [{
      address: "t1", name: "worker-1081", labels: {}, parent: null, argv: ["claude"], cwd: workDir, state: "live",
      createdMs: BORN_MS, statusMs: BORN_MS + 30_000, turn: 1, reported: true, pid, screen: "SEND_1081_SCREEN",
      status: { state: "idle", app: "claude-code" },
      foreground: { pid, name: "claude", argv: ["claude"], cwd: workDir },
    }],
    handlers: { "terminal.send": terminalSendHandler(gate) },
  });
}

async function openConversationPage(browser: Browser, server: RunningServer, options: OpenConversationOptions): Promise<Page> {
  const touchOptions = options.touch ? { hasTouch: true, isMobile: true } : {};
  const viewport = options.touch ? U5_MOBILE : U5_DESKTOP;
  const context = await browser.newContext({ viewport: { ...viewport }, locale: options.locale, ...touchOptions });
  const page = await context.newPage();
  page.setDefaultTimeout(8_000);
  await page.goto(await freshLoginUrl(server));
  await page.locator('[data-testid="project-list"], [data-testid="sidebar-project-list"]').filter({ visible: true }).first().waitFor({ state: "visible" });
  await openAgentConversation(page, SEND_RETRY_AGENT_ID);
  await page.getByTestId("conversation-view").getByText(SEND_RETRY_REPLY_MARK).waitFor({ state: "visible" });
  return page;
}

export async function withSendRetryBoard(run: (board: SendRetryBoard) => Promise<void>): Promise<void> {
  const sendGate: SendGate = { failing: false, attempts: 0, failures: 0, delivered: [] };
  const locate: LocateSwitch = { failing: false };
  const cores: FakeHerdrServerHandle[] = [];
  try {
    await withServerAndBrowser("orca-1081-send-", async (rootDir) => {
      const workDir = join(rootDir, "demo");
      mkdirSync(workDir, { recursive: true });
      const convFile = join(rootDir, `${SESSION_ID}.jsonl`);
      seedConversation(convFile);
      const core = await startIdleClaudeCore(workDir, sendGate);
      cores.push(core);
      const claudeHome = join(rootDir, "claude-home");
      const sessionLocator = createSessionLocator({
        herdrClient: noRemoteHerdrClient(), remoteQueue: new PerMachineSerialQueue(), remoteExecTimeoutSeconds: 5,
        claudeHomeDir: claudeHome, localProbe: switchableProbe(locate, claudeHome, convFile),
      });
      return startBoardServer(rootDir, { hcBin: core.hcBin, convFile, sessionId: SESSION_ID, hcSession: "isolated-1081-send-e2e", sessionLocator });
    }, async (server, browser) => {
      await run({ sendGate, locate, openConversation: (options) => openConversationPage(browser, server, options) });
    });
  } finally {
    for (const core of cores.splice(0)) await core.close();
  }
}
