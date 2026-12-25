import { appendFileSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { ConversationSessionIdSchema } from "@orca-board/contract";
import type { BrowserContext, Page } from "playwright-core";
import { afterEach, expect, it } from "vitest";
import { z } from "zod";
import type { SessionLocatorPort } from "./adapters/conversation-types.ts";
import {
  bootWithBoardClock,
  expandCollapsedProjects,
  mintBoardPairingCode,
  resolvePrebuiltBoardDist,
  withBoardBrowserContext,
} from "./board-browser-test-fixture.ts";
import { settleFrames } from "./board-composer-test-fixture.ts";
import { startServer, type RunningServer } from "./index.ts";
import { startFakeHerdrServer, type FakeHerdrServerHandle } from "./testing/fake-herdr-server.ts";

// #1158 验收测试（端到端：假 herdr-core 终端 + 真后台 + 预打包看板 + 共用浏览器，手机 390×844 开 hasTouch，发送键用 .tap()）。
// 在对话页加 1 张、2 张图片发出带图消息，假终端收到发送时按各家 AI 程序真实的样子把这条话写进对话记录，
// 然后 AI 回复；断言对话页里每条带图消息只显示 1 个气泡，且排在它的 AI 回复前面。
// - Claude Code：用户记录 content 是 [文字项, 图片项…]，文字里多了 `[Image #N]` 前缀（编号在会话里累加：第二条两张图是 #2、#3）。
// - agy：USER_INPUT 正文是 <USER_REQUEST>文字</USER_REQUEST> 加 <ADDITIONAL_METADATA>「The user has uploaded N image(s)」，
//   图片放在单独的 media 字段；正文里不出现看板暂存图片的路径。
// - 记录在发送调用还没返回时就写下（AI 那边一按回车就落盘），假终端等页面收到这条记录块后才返回发送结果，
//   所以记录块会先于发送结果到达页面——这正是手机上看到的顺序。
// - 只数对话区里含这句话的 <article> 气泡，不认气泡来自哪份数据。
// 真机核对项（这里测不了）：iPhone 上对 Claude Code 发「文字 + 1 张图」「文字 + 2 张图」各一次，AI 回完后只显示一条、没有「已送达」的重复气泡。

const MOBILE_390 = { width: 390, height: 844 } as const;
const TINY_PNG_B64 = "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=";
const CLAUDE_SID = "00000000-0000-4000-8000-000000001158";

type Provider = "claude_code" | "agy";

interface AgentSpec {
  readonly provider: Provider;
  readonly address: string;
  readonly agentId: string;
  readonly name: string;
  readonly bin: string;
  readonly app: string;
  readonly sessionId: string;
  readonly initialReply: string;
}

const CLAUDE: AgentSpec = {
  provider: "claude_code", address: "t1", agentId: "m1:t1", name: "image-claude-1158", bin: "claude", app: "claude-code",
  sessionId: "sess-1158-claude", initialReply: "CLAUDE 初始任务已就绪 READY1158",
};
const AGY: AgentSpec = {
  provider: "agy", address: "t2", agentId: "m1:t2", name: "image-agy-1158", bin: "agy", app: "agy",
  sessionId: "sess-1158-agy", initialReply: "AGY 初始任务已就绪 READY1158",
};
const AGENTS: readonly AgentSpec[] = [CLAUDE, AGY];

const SendParamsSchema = z.object({ terminal: z.string(), text: z.string() });
const PutParamsSchema = z.object({ terminal: z.string(), name: z.string(), data: z.string() });

const tempDirs: string[] = [];
const fakeHerdrHandles: FakeHerdrServerHandle[] = [];

afterEach(async () => {
  while (fakeHerdrHandles.length > 0) await fakeHerdrHandles.pop()?.close();
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop();
    if (dir !== undefined) rmSync(dir, { recursive: true, force: true });
  }
});

function appendJsonl(filePath: string, records: readonly Readonly<Record<string, unknown>>[]): void {
  appendFileSync(filePath, `${records.map((r) => JSON.stringify(r)).join("\n")}\n`, "utf8");
}

/** 一个 AI 的对话记录文件：按各家真实格式写「主人发的话」和「AI 回复」。 */
class TranscriptWriter {
  readonly agent: AgentSpec;
  readonly filePath: string;
  private readonly uploadDir: string;
  private nextImageNo = 1;
  private nextStep = 0;

  constructor(agent: AgentSpec, filePath: string, uploadDir: string) {
    this.agent = agent;
    this.filePath = filePath;
    this.uploadDir = uploadDir;
    writeFileSync(filePath, "", "utf8");
    const t0 = new Date(Date.now() - 60_000).toISOString();
    const t1 = new Date(Date.now() - 59_000).toISOString();
    this.writeOwnerText("初始任务说明", t0);
    this.writeReply(agent.initialReply, t1);
  }

  private writeOwnerText(text: string, ts: string): void {
    if (this.agent.provider === "claude_code") {
      appendJsonl(this.filePath, [{ type: "user", timestamp: ts, sessionId: CLAUDE_SID, isSidechain: false, message: { role: "user", content: text } }]);
      return;
    }
    appendJsonl(this.filePath, [{
      step_index: this.nextStep++, type: "USER_INPUT", source: "USER_EXPLICIT", status: "DONE", created_at: ts,
      content: `<USER_REQUEST>\n${text}\n</USER_REQUEST>`,
    }]);
  }

  /** AI 程序收到「文字 + N 张图」后写下的那条用户记录。 */
  writeOwnerWithImages(text: string, imageCount: number): void {
    const ts = new Date().toISOString();
    if (this.agent.provider === "claude_code") {
      const tags = Array.from({ length: imageCount }, () => `[Image #${String(this.nextImageNo++)}]`);
      const images = Array.from({ length: imageCount }, () => ({ type: "image", source: { type: "base64", media_type: "image/png", data: TINY_PNG_B64 } }));
      appendJsonl(this.filePath, [{
        type: "user", timestamp: ts, sessionId: CLAUDE_SID, isSidechain: false,
        message: { role: "user", content: [{ type: "text", text: `${tags.join(" ")} ${text}` }, ...images] },
      }]);
      return;
    }
    const uploads = [...Array(imageCount).keys()].map((i) => join(this.uploadDir, `uploaded_media_${String(this.nextStep)}_${String(i)}`));
    const metadata = `The current local time is: ${ts}.\n\nThe user has uploaded ${String(imageCount)} image(s):\n${uploads.map((u) => `- ${u}`).join("\n")}`;
    appendJsonl(this.filePath, [{
      step_index: this.nextStep++, type: "USER_INPUT", source: "USER_EXPLICIT", status: "DONE", created_at: ts,
      content: `<USER_REQUEST>\n${text}\n</USER_REQUEST>\n<ADDITIONAL_METADATA>\n${metadata}\n</ADDITIONAL_METADATA>`,
      media: uploads.map((uri) => ({ mime_type: "image/png", uri })),
    }]);
  }

  writeReply(text: string, ts = new Date().toISOString()): void {
    if (this.agent.provider === "claude_code") {
      appendJsonl(this.filePath, [{ type: "assistant", timestamp: ts, sessionId: CLAUDE_SID, isSidechain: false, message: { role: "assistant", content: [{ type: "text", text }] } }]);
      return;
    }
    appendJsonl(this.filePath, [{ step_index: this.nextStep++, type: "PLANNER_RESPONSE", source: "MODEL", status: "DONE", created_at: ts, content: text }]);
  }
}

interface SentPayload { readonly agent: AgentSpec; readonly text: string; readonly imagePaths: readonly string[] }

interface Harness {
  readonly server: RunningServer;
  readonly writers: ReadonlyMap<Provider, TranscriptWriter>;
  readonly sent: SentPayload[];
  setActivePage(page: Page | null): void;
}

/** 发送内容 = 文字 + 空行 + 每行一个暂存图片路径；拆回文字和路径。 */
function splitPayload(payload: string, stageDir: string): { readonly text: string; readonly imagePaths: readonly string[] } {
  const lines = payload.split("\n");
  const imagePaths = lines.filter((l) => l.startsWith(stageDir));
  const text = lines.filter((l) => !l.startsWith(stageDir)).join("\n").trim();
  return { text, imagePaths };
}

function agentForTerminal(terminal: string): AgentSpec {
  const found = AGENTS.find((a) => terminal === a.address || terminal.endsWith(`:${a.address}`) || terminal.endsWith(`/${a.address}`));
  if (found === undefined) throw new Error(`unexpected terminal ${terminal}`);
  return found;
}

const conversationArticles = (page: Page, needle: string) =>
  page.locator('[data-testid="conversation-blocks"] article').filter({ hasText: needle });

/** 发送调用里等页面收到这条记录块（最多 8 秒）；等不到也照常返回发送结果，由后面的断言报错。 */
async function waitRecordOnPage(page: Page, text: string): Promise<void> {
  const record = page.locator('[data-testid="conversation-blocks"] [data-block-id]').filter({ hasText: text });
  try {
    await record.first().waitFor({ state: "attached", timeout: 8_000 });
  } catch (err: unknown) {
    if (!(err instanceof Error && err.name === "TimeoutError")) throw err;
  }
}

interface FakeTerminalDeps {
  readonly workDir: string;
  readonly stageDir: string;
  readonly writers: ReadonlyMap<Provider, TranscriptWriter>;
  readonly sent: SentPayload[];
  readonly activePage: () => Page | null;
}

async function startImageFakeHerdr(deps: FakeTerminalDeps): Promise<FakeHerdrServerHandle> {
  const { workDir, stageDir, writers, sent } = deps;
  let turn = 1;
  const now = Date.now();
  const fakeHerdr = await startFakeHerdrServer({
    coreInfo: { id: "local-core", name: "local-host" },
    terminals: AGENTS.map((a, i) => ({
      address: a.address, name: a.name, labels: {}, parent: null, argv: [a.bin], cwd: workDir, state: "live",
      createdMs: now - 120_000 + i, statusMs: now - 60_000 + i, turn: 1, reported: true, pid: process.pid, screen: "IMAGE_1158_SCREEN",
      status: { state: "idle", app: a.app },
      foreground: { pid: process.pid, name: a.bin, argv: [a.bin], cwd: workDir },
    })),
    handlers: {
      "terminal.put": (params) => {
        const p = PutParamsSchema.parse(params);
        const bytes = Buffer.from(p.data, "base64");
        const path = join(stageDir, p.name);
        writeFileSync(path, bytes);
        return { path, bytes: bytes.length };
      },
      "terminal.send": async (params) => {
        const p = SendParamsSchema.parse(params);
        const agent = agentForTerminal(p.terminal);
        const { text, imagePaths } = splitPayload(p.text, stageDir);
        sent.push({ agent, text, imagePaths });
        writers.get(agent.provider)?.writeOwnerWithImages(text, imagePaths.length);
        // 记录先落盘、先推到页面，发送结果后返回。
        const page = deps.activePage();
        if (page !== null) await waitRecordOnPage(page, text);
        turn += 1;
        return { started: true, status: "working", turn };
      },
      "terminal.interrupt": () => ({ outcome: "stopped", key: "ctrl-c" }),
    },
  });
  fakeHerdrHandles.push(fakeHerdr);
  return fakeHerdr;
}

async function startHarness(rootDir: string, boardDistDir: string): Promise<Harness> {
  const workDir = join(rootDir, "demo-repo");
  const stageDir = join(rootDir, "staged-images");
  const agyUploadDir = join(rootDir, "agy-brain", ".user_uploaded");
  for (const dir of [workDir, stageDir, agyUploadDir]) mkdirSync(dir, { recursive: true });
  const writers = new Map<Provider, TranscriptWriter>(AGENTS.map((a) => [a.provider, new TranscriptWriter(a, join(rootDir, `${a.sessionId}.jsonl`), agyUploadDir)]));
  const sent: SentPayload[] = [];
  let activePage: Page | null = null;
  const sessionLocator: SessionLocatorPort = {
    locate: (target) => {
      const agent = AGENTS.find((a) => a.provider === target.provider);
      const writer = agent !== undefined ? writers.get(agent.provider) : undefined;
      if (agent === undefined || writer === undefined) return Promise.resolve({ kind: "empty" as const });
      return Promise.resolve({
        kind: "located" as const,
        session: { provider: agent.provider, sessionId: ConversationSessionIdSchema.parse(agent.sessionId), filePath: writer.filePath, fullFilePath: null, fileExists: true },
      });
    },
  };
  const fakeHerdr = await startImageFakeHerdr({ workDir, stageDir, writers, sent, activePage: () => activePage });
  const server = await bootWithBoardClock((clockNow) => startServer({
    boardDistDir, now: clockNow, sessionLocator,
    configOptions: {
      env: {
        ORCA_HOME: join(rootDir, "orca-home"), ORCA_PORT: "0", ORCA_HC_BIN: fakeHerdr.hcBin,
        HC_SESSION: "isolated-board-image-once-1158-e2e", XDG_RUNTIME_DIR: join(rootDir, "xdg-rt"), XDG_DATA_HOME: join(rootDir, "xdg-data"),
      },
    },
  }));
  return { server, writers, sent, setActivePage: (page) => { activePage = page; } };
}

async function openConversation(context: BrowserContext, server: RunningServer, agent: AgentSpec): Promise<Page> {
  const page = await context.newPage();
  page.setDefaultTimeout(10_000);
  const code = await mintBoardPairingCode(server);
  await page.goto(`${server.baseUrl}/#code=${encodeURIComponent(code)}`);
  await expandCollapsedProjects(page);
  await page.getByTestId("project-list").getByTestId(`agent-open-${agent.agentId}`).click();
  await page.getByText(agent.initialReply).waitFor({ state: "visible" });
  await page.getByTestId("composer-textarea").waitFor({ state: "visible" });
  return page;
}

const pngFile = (name: string) => ({ name, mimeType: "image/png", buffer: Buffer.from(TINY_PNG_B64, "base64") });

interface ImageMessage { readonly text: string; readonly images: number; readonly reply: string }

/** 在对话页加 N 张图、打字、手指点发送；等发送返回后让 AI 回复，再等回复出现。 */
async function sendImageMessage(page: Page, harness: Harness, agent: AgentSpec, msg: ImageMessage): Promise<void> {
  let uploads = 0;
  const onResponse = (res: { url(): string; ok(): boolean }): void => {
    if (decodeURIComponent(new URL(res.url()).pathname) === `/api/agents/${agent.agentId}/images` && res.ok()) uploads += 1;
  };
  page.on("response", onResponse);
  try {
    const files = [...Array(msg.images).keys()].map((i) => pngFile(`shot-1158-${String(i + 1)}.png`));
    await page.getByTestId("composer-image-input").setInputFiles(files);
    await expect.poll(() => uploads, { message: `${agent.provider}: ${String(msg.images)} 张图片暂存完成`, timeout: 10_000 }).toBe(msg.images);
  } finally {
    page.off("response", onResponse);
  }
  await page.getByTestId("composer-textarea").fill(msg.text);
  const sentBefore = harness.sent.length;
  await Promise.all([
    page.waitForResponse((res) => decodeURIComponent(new URL(res.url()).pathname) === `/api/agents/${agent.agentId}/messages` && res.ok(), { timeout: 15_000 }),
    page.getByTestId("composer-send-button").tap(),
  ]);
  const payload = harness.sent[sentBefore];
  expect(payload?.agent.provider, `${agent.provider}: 发给了对的终端`).toBe(agent.provider);
  expect(payload?.text, `${agent.provider}: 终端收到的文字`).toBe(msg.text);
  expect(payload?.imagePaths.length, `${agent.provider}: 终端收到 ${String(msg.images)} 个图片路径`).toBe(msg.images);
  harness.writers.get(agent.provider)?.writeReply(msg.reply);
  await page.getByText(msg.reply).waitFor({ state: "visible" });
}

async function articleOrder(page: Page, first: string, second: string): Promise<boolean> {
  await settleFrames(page);
  const a = conversationArticles(page, first).first();
  const b = conversationArticles(page, second).first();
  const [aBox, bBox] = await Promise.all([a.boundingBox(), b.boundingBox()]);
  if (aBox === null || bBox === null) return false;
  return aBox.y + aBox.height <= bBox.y + 1;
}

async function expectEachImageMessageOnce(page: Page, agent: AgentSpec, messages: readonly ImageMessage[]): Promise<void> {
  for (const msg of messages) {
    await expect.poll(() => conversationArticles(page, msg.text).count(), {
      message: `${agent.provider}: 「文字 + ${String(msg.images)} 张图」在对话里只显示 1 个气泡`, timeout: 6_000,
    }).toBe(1);
    expect(await articleOrder(page, msg.text, msg.reply), `${agent.provider}: 「文字 + ${String(msg.images)} 张图」排在它的 AI 回复前面`).toBe(true);
  }
  const blocksText = (await page.getByTestId("conversation-blocks").textContent()) ?? "";
  expect(blocksText, `${agent.provider}: AI 回复后不留「已送达」的本地气泡`).not.toContain("已送达");
}

/** 跑完一个 AI 的场景，返回终端每次收到的图片路径数。 */
async function runImageOnceScenario(agent: AgentSpec, tag: string): Promise<readonly number[]> {
  const rootDir = mkdtempSync(join(tmpdir(), "orca-board-1158-e2e-"));
  tempDirs.push(rootDir);
  const dist = await resolvePrebuiltBoardDist();
  let harness: Harness | null = null;
  try {
    harness = await startHarness(rootDir, dist.distDir);
    const h = harness;
    await withBoardBrowserContext({ viewport: { ...MOBILE_390 }, hasTouch: true, isMobile: true, locale: "zh-CN" }, async (ctx) => {
      const page = await openConversation(ctx, h.server, agent);
      h.setActivePage(page);
      const messages: readonly ImageMessage[] = [
        { text: `请看这张截图 ${tag}_ONE_IMAGE`, images: 1, reply: `收到一张图 ${tag}_REPLY_ONE` },
        { text: `两张图对比一下 ${tag}_TWO_IMAGES`, images: 2, reply: `收到两张图 ${tag}_REPLY_TWO` },
      ];
      for (const msg of messages) await sendImageMessage(page, h, agent, msg);
      await expectEachImageMessageOnce(page, agent, messages);
      h.setActivePage(null);
    });
    return h.sent.map((p) => p.imagePaths.length);
  } finally {
    harness?.setActivePage(null);
    if (harness !== null) await harness.server.stop();
    await dist.cleanup();
  }
}

it("[标准1] Claude Code：手机上发「文字 + 1 张图」「文字 + 2 张图」，记录带 [Image #N] 前缀，AI 回复后每条只显示 1 个气泡", async () => {
  expect(await runImageOnceScenario(CLAUDE, "CLAUDE1158"), "Claude 终端依次收到 1 张、2 张图").toEqual([1, 2]);
});

it("[标准1] agy：手机上发「文字 + 1 张图」「文字 + 2 张图」，记录里图片单独存放，AI 回复后每条只显示 1 个气泡", async () => {
  expect(await runImageOnceScenario(AGY, "AGY1158"), "agy 终端依次收到 1 张、2 张图").toEqual([1, 2]);
});
