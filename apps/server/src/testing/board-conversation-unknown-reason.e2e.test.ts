// 验收：真后台 + 真浏览器，电脑 1280×800（鼠标）和手机 390×844（触屏）各一遍，中文真实内容。
// - 找不到会话登记：对话页写明查不到和原因，「模型与用量」里也写查不到；登记出现以后，页面不刷新自己换成对话。
// - 读不到本机进程、顶着旧对话：写「可能不是最新的」；读得到以后，这句自己消失。
// - 整页不横向溢出，这些字没有被截断。后台问的 tailscale 是一份只答「没在运行」的假命令。
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { BrowserContext, Locator, Page } from "playwright-core";
import { afterAll, beforeAll, expect, it } from "vitest";
import { z } from "zod";
import { PerMachineSerialQueue } from "../adapters/remote-file-slice-reader.ts";
import { createSessionLocator, encodeClaudeProjectDirName } from "../adapters/session-locator.ts";
import {
  bootWithBoardClock, bootWithDistCleanup, createScopedBoardContexts, getSharedBoardBrowser, mintBoardPairingCode, resolvePrebuiltBoardDist,
  type ScopedBoardContexts,
} from "../board-browser-test-fixture.ts";
import { FakeU5Core, U5_DESKTOP, U5_MOBILE, openAgentConversation } from "../board-conversation-u5-test-fixture.ts";
import { startServer, type RunningServer } from "../index.ts";
import { FlakyHost } from "./conversation-flaky-host-test-fixture.ts";
import { EmptyHerdrClient } from "./http-app-tailscale-test-fixture.ts";
import { claudeTurn } from "./session-locate-cache-world-test-fixture.ts";

/** FakeU5Core 按顺序给终端发的进程号。 */
const FIRST_PID = 18_000;
const REPLY = "已经查完三处日志：重试写在循环外面，断线以后只试一次。下一步把重试挪进去，再补一条断线两次的测试。";
const DEVICES = [
  { name: "电脑 1280×800 鼠标", viewport: U5_DESKTOP, touch: false, lost: 0, outdated: 1 },
  { name: "手机 390×844 触屏", viewport: U5_MOBILE, touch: true, lost: 2, outdated: 3 },
] as const;
type Device = (typeof DEVICES)[number];

interface Suite {
  readonly rootDir: string;
  readonly host: FlakyHost;
  readonly core: FakeU5Core;
  readonly server: RunningServer;
  readonly contexts: ScopedBoardContexts<BrowserContext>;
}
let suite: Suite | null = null;

function live(): Suite {
  if (suite === null) throw new Error("board was not started");
  return suite;
}

const agentId = (index: number): string => `m1:t${String(index + 1)}`;
const registrationPath = (rootDir: string, index: number): string => join(rootDir, "claude-home", "sessions", `${String(FIRST_PID + index)}.json`);

/** 这个终端里的 Claude 登记了会话，对话文件里有一问一答。 */
function register({ host, rootDir }: Pick<Suite, "host" | "rootDir">, index: number): void {
  const cwd = join(rootDir, "demo");
  const sessionId = `sess-unknown-${String(index)}`;
  host.writeFile(join(rootDir, "claude-home", "projects", encodeClaudeProjectDirName(cwd), `${sessionId}.jsonl`), claudeTurn("断线以后为什么不重试？", REPLY));
  host.writeFile(registrationPath(rootDir, index), JSON.stringify({ sessionId, pid: FIRST_PID + index, cwd }));
}

beforeAll(async () => {
  const rootDir = realpathSync(mkdtempSync(join(tmpdir(), "orca-unknown-reason-")));
  const host = new FlakyHost();
  const names = ["日志排查-电脑", "重试改写-电脑", "日志排查-手机", "重试改写-手机"];
  names.forEach((...[, index]) => { host.addProcess({ pid: FIRST_PID + index, ppid: 1, comm: "claude", argv: ["claude"] }); });
  for (const device of DEVICES) register({ host, rootDir }, device.outdated);
  const core = await FakeU5Core.start(names.map((name, index) => ({ address: `t${String(index + 1)}`, name, project: "demo", state: "idle" as const })), rootDir);
  const claudeHomeDir = join(rootDir, "claude-home");
  const tailscaleBin = join(rootDir, "fake-tailscale");
  writeFileSync(tailscaleBin, `#!/bin/sh\necho '{"BackendState":"Stopped"}'\n`, { encoding: "utf8", mode: 0o755 });
  // 主目录也指到临时目录：不写 HOME，后台会退回去用这台机器真的主目录。
  const homeDir = join(rootDir, "home");
  mkdirSync(homeDir, { mode: 0o700 });
  const env = {
    HOME: homeDir, ORCA_HOME: join(rootDir, "orca-home"), ORCA_PORT: "0", ORCA_HC_BIN: core.relayIn(rootDir), ORCA_TAILSCALE_BIN: tailscaleBin,
    HC_SESSION: "isolated-unknown-reason-e2e", XDG_DATA_HOME: join(rootDir, "xdg-data"), XDG_RUNTIME_DIR: join(rootDir, "xdg-rt"),
  };
  const sessionLocator = createSessionLocator({
    localProbe: host.createProbe(), claudeHomeDir, herdrClient: new EmptyHerdrClient(), remoteQueue: new PerMachineSerialQueue(), remoteExecTimeoutSeconds: 5,
  });
  const server = await bootWithDistCleanup(await resolvePrebuiltBoardDist(), (boardDistDir) =>
    bootWithBoardClock((now) => startServer({ now, boardDistDir, claudeHomeDir, sessionLocator, configOptions: { env, homeDir } })));
  suite = { rootDir, host, core, server, contexts: createScopedBoardContexts(await getSharedBoardBrowser()) };
});

afterAll(async () => {
  if (suite === null) return;
  await suite.contexts.closeAll();
  await suite.server.stop();
  await suite.core.close();
  rmSync(suite.rootDir, { recursive: true, force: true });
});

/** AI 列表出来以后才能点开某个 AI；刚打开页面要先等它。 */
async function waitForAgentList(page: Page): Promise<void> {
  await page.locator("[data-testid=project-list], [data-testid=sidebar-project-list]").filter({ visible: true }).first().waitFor({ state: "visible", timeout: 8_000 });
}

async function openBoard(device: Device): Promise<Page> {
  const { server, contexts } = live();
  const context = await contexts.newContext({ viewport: { ...device.viewport }, hasTouch: device.touch, locale: "zh-CN" });
  // 比整条测试的时限短：等不到的时候，报错里写得出在等什么。
  context.setDefaultTimeout(6_000);
  const page = await context.newPage();
  await page.goto(`${server.baseUrl}/#code=${encodeURIComponent(await mintBoardPairingCode(server))}`);
  await waitForAgentList(page);
  return page;
}

const press = (device: Device, target: Locator): Promise<void> => (device.touch ? target.tap() : target.click());

/** 整页不横向溢出；这个元素整个在屏幕里，里面的字没有被省略号截掉。 */
async function expectReadable(page: Page, target: Locator): Promise<void> {
  await target.waitFor({ state: "visible" });
  const overflow = z.number().parse(await page.evaluate("document.documentElement.scrollWidth - document.documentElement.clientWidth"));
  expect(overflow, "整页横向溢出的像素").toBeLessThanOrEqual(0);
  const box = await target.boundingBox();
  const width = page.viewportSize()?.width ?? 0;
  expect(box?.x ?? -1, "左边没有出屏幕").toBeGreaterThanOrEqual(0);
  expect((box?.x ?? 0) + (box?.width ?? Infinity), "右边没有出屏幕").toBeLessThanOrEqual(width + 0.5);
  const cut = await target.evaluate((el: { readonly scrollWidth: number; readonly clientWidth: number }) => el.scrollWidth - el.clientWidth);
  expect(cut, "被截掉的像素").toBeLessThanOrEqual(1);
}

it.each(DEVICES)("[$name] 找不到会话登记：写明查不到和原因；登记出现后不刷新就换成对话", async (device) => {
  const page = await openBoard(device);
  await openAgentConversation(page, agentId(device.lost));
  const empty = page.getByTestId("conversation-empty");
  await expectReadable(page, empty);
  const text = await empty.innerText();
  expect(text).toContain("找不到这段对话的记录");
  expect(text).not.toMatch(/暂无对话内容|还没有对话内容|还没说过话|[a-z]+_[a-z_]+|\.json/u);

  await press(device, page.getByTestId("conversation-view").locator("header").getByRole("button", { name: /用量/u }).first());
  const sheet = page.getByRole("dialog").filter({ hasText: "模型与用量" }).first();
  await expectReadable(page, sheet);
  const sheetText = await sheet.innerText();
  expect(sheetText).toContain("查不到");
  expect(sheetText).not.toContain("不报上下文用量");
  await press(device, sheet.getByRole("button", { name: "关闭" }));
  await sheet.waitFor({ state: "hidden" });

  register(live(), device.lost);
  await page.getByTestId("conversation-view").getByText("已经查完三处日志").waitFor({ state: "visible", timeout: 10_000 });
  expect(await empty.count()).toBe(0);
});

it.each(DEVICES)("[$name] 顶着旧对话时写可能不是最新的；读得到以后这句自己消失", async (device) => {
  const { host, rootDir } = live();
  const page = await openBoard(device);
  const reply = page.getByTestId("conversation-view").getByText("已经查完三处日志");
  await openAgentConversation(page, agentId(device.outdated));
  await reply.waitFor({ state: "visible" });
  await page.goto("about:blank");

  host.removeFile(registrationPath(rootDir, device.outdated));
  host.broken = true;
  try {
    await page.goto(live().server.baseUrl);
    // 同一个标签页重新打开会自动回到原对话，手机上这时看不见列表。
    await page.getByTestId("conversation-view").waitFor({ state: "visible", timeout: 8_000 });
    await openAgentConversation(page, agentId(device.outdated));
    const notice = page.getByTestId("conversation-view").getByText(/可能不是最新/u).first();
    await expectReadable(page, notice);
    await expectReadable(page, reply);
    expect(await notice.innerText()).not.toMatch(/[a-z]+_[a-z_]+|SIGTERM/u);

    host.broken = false;
    register(live(), device.outdated);
    await notice.waitFor({ state: "hidden", timeout: 10_000 });
    await reply.waitFor({ state: "visible" });
  } finally {
    host.broken = false;
  }
});
