// 验收：真后台 + 真浏览器，电脑 1280×800（鼠标）和手机 390×844（触屏）各一遍，中文。
// 手工起的 Claude，自报文件用不了：「账号额度」写「查不到」加原因，挑的是最长的两个；看得清、不横向溢出。文件修好以后，不刷新页面，再打开就变回来。
// 后台问的 tailscale 是一份只答「没在运行」的假命令。
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { ConversationSessionIdSchema } from "@orca-board/contract";
import { CLAUDE_SESSION_QUOTA_DIR_NAME } from "@orca-board/host-runtime";
import type { BrowserContext, Locator, Page } from "playwright-core";
import { afterAll, beforeAll, expect, it } from "vitest";
import { z } from "zod";
import {
  bootWithBoardClock, bootWithDistCleanup, createScopedBoardContexts, getSharedBoardBrowser, mintBoardPairingCode, resolvePrebuiltBoardDist,
  type ScopedBoardContexts,
} from "../board-browser-test-fixture.ts";
import { FakeU5Core, U5_DESKTOP, U5_MOBILE, openAgentConversation } from "../board-conversation-u5-test-fixture.ts";
import { startServer, type RunningServer } from "../index.ts";
import { selfReportText } from "../service/quota-agent-unknown-reason-test-fixture.ts";
import { claudeTurn } from "./session-locate-cache-world-test-fixture.ts";

const REPLY = "正在查这个账号的额度，查完告诉你还能跑几张单。";
const TROUBLES = [
  { what: "没通过防泄露检查", content: JSON.stringify({ account: "someone@example.test" }), said: /查不到[^—]*防泄露/u },
  { what: "格式不对", content: "{ not json", said: /查不到[^—]*格式/u },
] as const;
const DEVICES = [
  { device: "电脑 1280×800 鼠标", viewport: U5_DESKTOP, touch: false },
  { device: "手机 390×844 触屏", viewport: U5_MOBILE, touch: true },
] as const;
/** 每台设备、每种毛病各用一个 AI，互不影响；每个 AI 一个项目目录，按目录认它的对话。 */
const CASES = DEVICES.flatMap((device) => TROUBLES.map((trouble) => ({ ...device, ...trouble })))
  .map((one, index) => ({ ...one, address: `t${String(index + 1)}`, project: `demo-${String(index + 1)}` }));

interface Suite {
  readonly rootDir: string;
  readonly core: FakeU5Core;
  readonly server: RunningServer;
  readonly contexts: ScopedBoardContexts<BrowserContext>;
}
let suite: Suite | null = null;

function live(): Suite {
  if (suite === null) throw new Error("board was not started");
  return suite;
}

const sessionOf = (project: string): string => `sess-quota-${project}`;

function writeSelfReport(server: RunningServer, project: string, content: string): void {
  const dir = join(server.config.paths.stateDir, CLAUDE_SESSION_QUOTA_DIR_NAME);
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  writeFileSync(join(dir, `${sessionOf(project)}.json`), content, { encoding: "utf8", mode: 0o600 });
}

beforeAll(async () => {
  const rootDir = realpathSync(mkdtempSync(join(tmpdir(), "orca-quota-unknown-e2e-")));
  const core = await FakeU5Core.start(CASES.map(({ address, project }) => ({ address, name: `额度排查-${address}`, project, state: "idle" as const })), rootDir);
  const records = join(rootDir, "conversation.jsonl");
  writeFileSync(records, claudeTurn("这个账号还剩多少额度？", REPLY), "utf8");
  const homeDir = join(rootDir, "home");
  mkdirSync(homeDir, { mode: 0o700 });
  const tailscaleBin = join(rootDir, "fake-tailscale");
  writeFileSync(tailscaleBin, `#!/bin/sh\necho '{"BackendState":"Stopped"}'\n`, { encoding: "utf8", mode: 0o755 });
  const env = {
    HOME: homeDir, ORCA_HOME: join(rootDir, "orca-home"), ORCA_PORT: "0", ORCA_HC_BIN: core.relayIn(rootDir), ORCA_TAILSCALE_BIN: tailscaleBin,
    HC_SESSION: "isolated-quota-unknown-e2e", XDG_DATA_HOME: join(rootDir, "xdg-data"), XDG_RUNTIME_DIR: join(rootDir, "xdg-rt"),
  };
  const server = await bootWithDistCleanup(await resolvePrebuiltBoardDist(), (boardDistDir) => bootWithBoardClock((now) => startServer({
    now, boardDistDir, claudeHomeDir: join(rootDir, "claude-home"), configOptions: { env, homeDir },
    sessionLocator: {
      locate: ({ cwd, provider }) => {
        const project = CASES.find((one) => cwd === join(rootDir, one.project))?.project ?? "unplaced";
        const session = { provider, sessionId: ConversationSessionIdSchema.parse(sessionOf(project)), filePath: records, fullFilePath: null, fileExists: true };
        return Promise.resolve({ kind: "located", session });
      },
    },
  })));
  suite = { rootDir, core, server, contexts: createScopedBoardContexts(await getSharedBoardBrowser()) };
  for (const { project, content } of CASES) writeSelfReport(server, project, content);
});

afterAll(async () => {
  if (suite === null) return;
  await suite.contexts.closeAll();
  await suite.server.stop();
  await suite.core.close();
  rmSync(suite.rootDir, { recursive: true, force: true });
});

const press = (touch: boolean, target: Locator): Promise<void> => (touch ? target.tap() : target.click());

/** 打开这个 AI 的「模型与用量」。 */
async function openSheet(page: Page, touch: boolean): Promise<Locator> {
  await press(touch, page.getByTestId("conversation-view").locator("header").getByRole("button", { name: /用量/u }).first());
  const sheet = page.getByRole("dialog").filter({ hasText: "模型与用量" }).first();
  await sheet.waitFor({ state: "visible" });
  return sheet;
}

/** 弹层里「账号额度」后面的字。 */
const quotaPart = async (sheet: Locator): Promise<string> => /账号额度([\s\S]*)/u.exec(await sheet.innerText())?.[1] ?? "";

interface Sized { readonly scrollWidth: number; readonly clientWidth: number; readonly textContent: string | null }

/** 弹层里被截掉一截的字（带省略号的也算）。 */
const cutTexts = (sheet: Locator): Promise<readonly (string | null)[]> =>
  sheet.locator("span, p").evaluateAll((all: readonly Sized[]) => all.filter((el) => el.clientWidth > 0 && el.scrollWidth > el.clientWidth + 1).map((el) => el.textContent));

it.each(CASES)("[$device] 自报的额度$what：写查不到和原因，看得清不溢出；修好以后再打开就变回来", async ({ viewport, touch, address, project, said }) => {
  const { server, contexts } = live();
  const context = await contexts.newContext({ viewport: { ...viewport }, hasTouch: touch, locale: "zh-CN" });
  // 比整条测试的时限短：等不到的时候，报错里写得出在等什么。
  context.setDefaultTimeout(6_000);
  const page = await context.newPage();
  await page.goto(`${server.baseUrl}/#code=${encodeURIComponent(await mintBoardPairingCode(server))}`);
  await page.locator("[data-testid=project-list], [data-testid=sidebar-project-list]").filter({ visible: true }).first().waitFor({ state: "visible" });
  await openAgentConversation(page, `m1:${address}`);
  await page.getByTestId("conversation-view").getByText(REPLY).waitFor({ state: "visible" });

  const sheet = await openSheet(page, touch);
  await expect.poll(() => quotaPart(sheet), { message: "账号额度写查不到和原因", timeout: 6_000 }).toMatch(said);
  expect(await sheet.innerText()).not.toMatch(/[a-z]+_[a-z_]+|\.json|@/u);
  const overflow = z.number().parse(await page.evaluate("document.documentElement.scrollWidth - document.documentElement.clientWidth"));
  expect(overflow, "整页横向溢出的像素").toBeLessThanOrEqual(0);
  expect(await cutTexts(sheet), "没有字被截掉").toEqual([]);
  const box = await sheet.boundingBox();
  expect(box?.x ?? -1, "左边没有出屏幕").toBeGreaterThanOrEqual(0);
  expect((box?.x ?? 0) + (box?.width ?? Infinity), "右边没有出屏幕").toBeLessThanOrEqual(viewport.width + 0.5);

  await press(touch, sheet.getByRole("button", { name: "关闭" }));
  await sheet.waitFor({ state: "hidden" });
  writeSelfReport(server, project, selfReportText(sessionOf(project), { fiveHour: 37, sevenDay: 52 }, Date.now()));
  const reopened = await openSheet(page, touch);
  await expect.poll(() => quotaPart(reopened), { message: "修好以后变回来", timeout: 6_000 }).toMatch(/对话自报[\s\S]*37%[\s\S]*52%/u);
});
