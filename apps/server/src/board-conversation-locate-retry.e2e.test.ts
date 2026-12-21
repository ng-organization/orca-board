// #1035 验收测试 第 1 条（看板部分）：读首屏时后台「暂时查不到」对话文件，看板显示「正在读取」类提示（不是红色的「内部发生未预期错误」）并自动重试，
// 后台恢复后不用交办人操作就正常显示对话内容。
// 端到端：真起后台（startServer）和真看板（无头浏览器），herdr-core 换成假的（FakeU5Core）；
// 会话定位用真的 createSessionLocator，只把本机进程探测器换成可切换的假探测器：
// 先让列进程失败（抛出的错误与 Node execFile 跑 ps 超时被杀时同形），等看板显示提示并自己重试过后再恢复。
// 后台返回的可重试错误码由真实路由给出，测试不认它的名字。
import { mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { BrowserContext, Locator, Page } from "playwright-core";
import { expect, it, vi } from "vitest";
import type { HerdrClientPort } from "./adapters/herdr-types.ts";
import type { LocalProcessProbe } from "./adapters/process-tree.ts";
import { PerMachineSerialQueue } from "./adapters/remote-file-slice-reader.ts";
import { createSessionLocator } from "./adapters/session-locator.ts";
import { bootWithBoardClock, createScopedBoardContexts, getSharedBoardBrowser, mintBoardPairingCode } from "./board-browser-test-fixture.ts";
import { bootWithDistCleanup, resolvePrebuiltBoardDist, type ScopedBoardContexts } from "./board-browser-shared-test-fixture.ts";
import { FakeU5Core, U5_DESKTOP, openAgentConversation } from "./board-conversation-u5-test-fixture.ts";
import { startServer, type RunningServer } from "./index.ts";

const AGENT_ID = "m1:t1";
const TERMINAL_PID = 18_000;
const SESSION_ID = "sess-1035-board-retry";
const REPLY_MARK = "REPLY_1035_BOARD_RETRY_READY";
const CONVERSATION_PATH = `/api/agents/${AGENT_ID}/conversation`;
const LOADING_TEXT = /正在读取对话|正在重新读取|正在重试|读取中/u;
const INTERNAL_ERROR_TEXT = /内部发生未预期错误|An unexpected internal error occurred/u;

interface ProbeSwitch { failing: boolean }

function timeoutError(): Error {
  const cmd = "ps -eo pid=,ppid=,comm=";
  return Object.assign(new Error(`Command failed: ${cmd}`), { cmd, killed: true, signal: "SIGTERM", code: null });
}

function createProbe(state: ProbeSwitch, claudeHomeDir: string, convFile: string): LocalProcessProbe {
  const sessionJsonPath = join(claudeHomeDir, "sessions", `${String(TERMINAL_PID)}.json`);
  const sessionJson = JSON.stringify({ sessionId: SESSION_ID, pid: TERMINAL_PID, transcriptPath: convFile });
  return {
    listProcesses: () => (state.failing ? Promise.reject(timeoutError()) : Promise.resolve([{ pid: TERMINAL_PID, ppid: 1, startTimeTicks: null }])),
    listOpenFiles: () => Promise.resolve([]),
    readFileText: (path) => Promise.resolve(path === sessionJsonPath ? sessionJson : null),
    fileExists: (path) => Promise.resolve(path === convFile),
    listDirEntries: () => Promise.resolve([]),
  };
}

function writeConversation(file: string): void {
  const lines = [
    { type: "user", timestamp: "2026-12-20T09:00:01.000Z", message: { content: "Owner opens the conversation." } },
    { type: "assistant", timestamp: "2026-12-20T09:00:02.000Z", message: { content: [{ type: "text", text: `${REPLY_MARK} done.` }] } },
  ];
  writeFileSync(file, lines.map((line) => `${JSON.stringify(line)}\n`).join(""), "utf8");
}

function unusedHerdrClient(): HerdrClientPort {
  return { start: vi.fn(), listTerminals: vi.fn(), listMachines: vi.fn(), execOnMachine: vi.fn(), isConnected: () => true, close: vi.fn() };
}

interface RetryEnv {
  readonly page: Page;
  readonly probe: ProbeSwitch;
  readonly statuses: number[];
}

async function withLocateRetryBoard(run: (env: RetryEnv) => Promise<void>): Promise<void> {
  const rootDir = realpathSync(mkdtempSync(join(tmpdir(), "orca-1035-board-")));
  const core = await FakeU5Core.start([{ address: "t1", name: "worker-1035", project: "demo", state: "idle" }], rootDir);
  const convFile = join(rootDir, `${SESSION_ID}.jsonl`);
  writeConversation(convFile);
  const probe: ProbeSwitch = { failing: true };
  const sessionLocator = createSessionLocator({
    herdrClient: unusedHerdrClient(), remoteQueue: new PerMachineSerialQueue(), remoteExecTimeoutSeconds: 5,
    claudeHomeDir: join(rootDir, "claude-home"), localProbe: createProbe(probe, join(rootDir, "claude-home"), convFile),
  });
  let server: RunningServer | null = null;
  let contexts: ScopedBoardContexts<BrowserContext> | null = null;
  try {
    const env = { ORCA_HOME: join(rootDir, "orca-home"), ORCA_PORT: "0", ORCA_HC_BIN: core.relayIn(rootDir), HC_SESSION: "isolated-1035-e2e", XDG_RUNTIME_DIR: join(rootDir, "xdg-rt"), XDG_DATA_HOME: join(rootDir, "xdg-data") };
    server = await bootWithDistCleanup(await resolvePrebuiltBoardDist(), (boardDistDir) =>
      bootWithBoardClock((now) => startServer({ boardDistDir, configOptions: { env }, sessionLocator, now })));
    contexts = createScopedBoardContexts(await getSharedBoardBrowser());
    const page = await (await contexts.newContext({ viewport: { ...U5_DESKTOP }, locale: "zh-CN" })).newPage();
    const statuses: number[] = [];
    page.on("response", (res) => {
      if (res.request().method() === "GET" && decodeURIComponent(new URL(res.url()).pathname) === CONVERSATION_PATH) statuses.push(res.status());
    });
    await page.goto(`${server.baseUrl}/#code=${encodeURIComponent(await mintBoardPairingCode(server))}`);
    await page.locator('[data-testid="project-list"], [data-testid="sidebar-project-list"]').filter({ visible: true }).first().waitFor({ state: "visible", timeout: 8_000 });
    await run({ page, probe, statuses });
  } finally {
    await contexts?.closeAll();
    if (server !== null) await server.stop();
    await core.close();
    rmSync(rootDir, { recursive: true, force: true });
  }
}

async function dangerAlertCount(view: Locator): Promise<number> {
  const alerts = view.locator('[role="alert"]').filter({ visible: true });
  let count = 0;
  for (let i = 0; i < (await alerts.count()); i += 1) {
    if ((await alerts.nth(i).getAttribute("class") ?? "").includes("danger")) count += 1;
  }
  return count;
}

async function expectNeutralLoadingNotice(view: Locator): Promise<void> {
  await expect.poll(async () => view.innerText(), { timeout: 6_000 }).toMatch(LOADING_TEXT);
  expect(await view.innerText()).not.toMatch(INTERNAL_ERROR_TEXT);
  expect(await dangerAlertCount(view)).toBe(0);
}

it("#1035 第 1 条（看板）：读首屏遇到可重试的「暂时查不到」时显示「正在读取」类非红错提示并自动重试，后台恢复后正常显示对话内容", async () => {
  await withLocateRetryBoard(async ({ page, probe, statuses }) => {
    await openAgentConversation(page, AGENT_ID);
    const view = page.getByTestId("conversation-view");
    await expect.poll(() => statuses.length, { timeout: 6_000 }).toBeGreaterThanOrEqual(1);
    expect(statuses[0]).toBe(503);
    await expectNeutralLoadingNotice(view);
    await expect.poll(() => statuses.length, { timeout: 6_000 }).toBeGreaterThanOrEqual(2);
    expect(statuses.every((status) => status === 503)).toBe(true);
    await expectNeutralLoadingNotice(view);
    probe.failing = false;
    await expect.poll(async () => view.innerText(), { timeout: 8_000 }).toContain(REPLY_MARK);
    expect(statuses.at(-1)).toBe(200);
    expect(await view.innerText()).not.toMatch(LOADING_TEXT);
    expect(await view.innerText()).not.toMatch(INTERNAL_ERROR_TEXT);
  });
});
