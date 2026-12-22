import { appendFileSync, mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  ConversationSessionIdSchema,
  type ListAgentSlashCommandsOutput,
  type SlashCommand,
} from "@orca-board/contract";
import type { BrowserContextOptions, Page } from "playwright-core";
import { z } from "zod";
import type { SessionLocatorPort } from "../adapters/conversation-types.ts";
import {
  bootWithBoardClock,
  bootWithDistCleanup,
  expandCollapsedProjects,
  mintBoardPairingCode,
  resolvePrebuiltBoardDist,
  withBoardBrowserContext,
} from "../board-browser-test-fixture.ts";
import { startServer, type RunningServer } from "../index.ts";
import { attachFakeHerdrCleanup, startFakeHerdrServer, type FakeHerdrServerHandle } from "./fake-herdr-server.ts";

// #1173 验收夹具（电脑与手机界面）：真后台（startServer）、假 herdr-core（共用 startFakeHerdrServer）、真浏览器。
// - 只有一个 agy 的 AI `agy-1173`（终端 m1:t2，空闲），它的对话记录是照 agy 真实格式写的 transcript.jsonl。
// - 清单接口 `GET /api/agents/<id>/slash-commands` 在浏览器里截住，回测试给的清单（builtin: false 的算自定义技能）。
// - 发话照常走后台；假 herdr-core 的 terminal.send 记下终端收到的整句，并像 agy 一样往对话记录里追加：
//   清单里的自定义技能写成带 <ADDITIONAL_METADATA>「/<名字> is a [Slash Command]」展开信息的用户消息，再追加一句 AI 回复。
// - HOME、ORCA_HOME、HC_SESSION、XDG 路径都在临时目录里，不碰本机真实目录。

export const AGY_AGENT_ID = "m1:t2";
const AGY_NAME = "agy-1173";
const READY_MARK = "AGY_1173_READY";
export const DONE_MARK = "AGY_1173_DONE";

const SLASH_PATH_RE = /^\/api\/agents\/([^/]+)\/slash-commands$/u;
const SendParamsSchema = z.looseObject({ terminal: z.string(), text: z.string() });
const PREAMBLE = "The user has mentioned some items in the form @[ITEM]. Here is extra information about the items that were mentioned by the user, in the order that they appear:";

function slashMetadata(name: string): string {
  return [
    "<ADDITIONAL_METADATA>", "The current local time is: 2026-12-22T02:00:03-08:00.", "", PREAMBLE, "",
    `/${name} is a [Slash Command]:`,
    `<SKILL>The user has explicitly invoked the (${name}) skill. You must strictly follow the instructions in this skill to process their request. The path to the skill file is:`,
    `/home/example/.agents/skills/${name}/SKILL.md`, "Here are its contents:", `# ${name}`, "", "SKILL_BODY_1173 keep going.", "</SKILL>",
    "</ADDITIONAL_METADATA>",
  ].join("\n");
}

function step(index: number, type: string, content: string): string {
  const source = type === "USER_INPUT" ? "USER_EXPLICIT" : "MODEL";
  return `${JSON.stringify({ step_index: index, source, type, status: "DONE", created_at: new Date(Date.parse("2026-12-22T10:00:00Z") + index * 1000).toISOString(), content })}\n`;
}

interface AgyTranscript {
  readonly file: string;
  readonly commands: readonly SlashCommand[];
  nextIndex: number;
}

function appendTurn(transcript: AgyTranscript, ownerText: string): void {
  const match = /^\/(\S+)/u.exec(ownerText);
  const skill = match === null ? undefined : transcript.commands.find((c) => !c.builtin && c.name === match[1]);
  const metadata = skill === undefined ? "<ADDITIONAL_METADATA>\nThe current local time is: 2026-12-22T02:00:03-08:00.\n</ADDITIONAL_METADATA>" : slashMetadata(skill.name);
  const owner = step(transcript.nextIndex, "USER_INPUT", `<USER_REQUEST>\n${ownerText}\n</USER_REQUEST>\n${metadata}`);
  const reply = step(transcript.nextIndex + 1, "PLANNER_RESPONSE", `${DONE_MARK} ${String(transcript.nextIndex)}`);
  transcript.nextIndex += 2;
  appendFileSync(transcript.file, owner + reply, "utf8");
}

export interface AgyBoard {
  readonly page: Page;
  /** 假 herdr-core 收到的每一次 terminal.send（哪个终端、整句文字），按先后。 */
  readonly terminalSends: () => readonly { readonly terminal: string; readonly text: string }[];
  /** 假 herdr-core 收到的全部方法名（看有没有走逐键模拟这类别的发送方法）。 */
  readonly rpcMethods: () => readonly string[];
  /** 浏览器里清单接口被要了几次、给了哪个 AI。 */
  readonly listRequests: () => readonly string[];
}

function startAgyFakeHerdr(workDir: string, transcript: AgyTranscript): Promise<FakeHerdrServerHandle> {
  const created = Date.parse("2026-12-22T09:59:00.000Z");
  return startFakeHerdrServer({
    coreInfo: { id: "agy-1173-core", name: "agy-1173-host" },
    terminals: [{
      address: "t2", name: AGY_NAME, argv: ["agy"], cwd: workDir, createdMs: created, statusMs: created + 500, turn: 1, reported: true,
      pid: process.pid, status: { state: "idle", app: "agy" }, foreground: { pid: process.pid, name: "agy", argv: ["agy"], cwd: workDir },
      screen: "AGY_1173_SCREEN",
    }],
    handlers: {
      "terminal.send": (raw) => {
        appendTurn(transcript, SendParamsSchema.parse(raw).text);
        return { started: true, status: "working", turn: 2 };
      },
    },
  });
}

function agyLocator(workDir: string, transcriptFile: string): SessionLocatorPort {
  return {
    locate: (target) => Promise.resolve(target.provider === "agy" && target.cwd === workDir
      ? { kind: "located" as const, session: { provider: "agy" as const, sessionId: ConversationSessionIdSchema.parse("agy-sess-1173"), filePath: transcriptFile, fullFilePath: null, fileExists: true } }
      : { kind: "empty" as const }),
  };
}

async function bootAgyServer(rootDir: string, commands: readonly SlashCommand[]): Promise<{ readonly server: RunningServer; readonly herdr: FakeHerdrServerHandle }> {
  const workDir = join(rootDir, "work", "agy");
  mkdirSync(workDir, { recursive: true });
  const transcript: AgyTranscript = { file: join(rootDir, "agy-transcript.jsonl"), commands, nextIndex: 3 };
  writeFileSync(transcript.file, step(1, "USER_INPUT", "<USER_REQUEST>\nhello agy\n</USER_REQUEST>") + step(2, "PLANNER_RESPONSE", READY_MARK), "utf8");
  const herdr = await startAgyFakeHerdr(workDir, transcript);
  const env = {
    HOME: join(rootDir, "home"), ORCA_HOME: join(rootDir, "orca-home"), ORCA_PORT: "0", ORCA_HC_BIN: herdr.hcBin, HC_SESSION: "isolated-agy-slash-1173",
    XDG_RUNTIME_DIR: join(rootDir, "xdg-rt"), XDG_DATA_HOME: join(rootDir, "xdg-data"),
  };
  try {
    const server = await bootWithDistCleanup(await resolvePrebuiltBoardDist(), (boardDistDir) =>
      bootWithBoardClock((now) => startServer({ configOptions: { env }, sessionLocator: agyLocator(workDir, transcript.file), now, boardDistDir })));
    return { server: attachFakeHerdrCleanup(server, herdr), herdr };
  } catch (err: unknown) {
    await herdr.close();
    throw err;
  }
}

async function openAgyConversation(page: Page, server: RunningServer): Promise<void> {
  const code = await mintBoardPairingCode(server);
  await page.goto(`${server.baseUrl}/#code=${encodeURIComponent(code)}`);
  await expandCollapsedProjects(page);
  await page.getByTestId(/^(sidebar-)?project-list$/u).getByTestId(`agent-open-${AGY_AGENT_ID}`).filter({ visible: true }).first().click();
  await page.getByText(READY_MARK).waitFor({ state: "visible" });
  await page.getByTestId("composer-textarea").waitFor({ state: "visible" });
}

/** 起后台和假 herdr-core，开一个窗口（按 contextOptions），清单接口回 commands，打开 agy 的对话交给 run，最后全部收掉。 */
export async function withAgyBoard(
  contextOptions: BrowserContextOptions, commands: readonly SlashCommand[], run: (board: AgyBoard) => Promise<void>,
): Promise<void> {
  const rootDir = realpathSync(mkdtempSync(join(tmpdir(), "orca-board-agy-slash-1173-")));
  let server: RunningServer | null = null;
  try {
    const booted = await bootAgyServer(rootDir, commands);
    server = booted.server;
    const running = booted.server;
    await withBoardBrowserContext(contextOptions, async (context) => {
      const listed: string[] = [];
      await context.route((url) => SLASH_PATH_RE.test(decodeURIComponent(url.pathname)), async (route) => {
        listed.push(SLASH_PATH_RE.exec(decodeURIComponent(new URL(route.request().url()).pathname))?.[1] ?? "");
        const body: ListAgentSlashCommandsOutput = { supported: true, commands: [...commands], fetchedAt: "2026-12-22T10:00:00.000Z" };
        await route.fulfill({ status: 200, contentType: "application/json", body: JSON.stringify(body) });
      });
      try {
        const page = await context.newPage();
        page.setDefaultTimeout(5_000);
        await openAgyConversation(page, running);
        const calls = () => booted.herdr.getCalls();
        await run({
          page,
          terminalSends: () => calls().filter((c) => c.method === "terminal.send").map((c) => SendParamsSchema.parse(c.params)),
          rpcMethods: () => calls().map((c) => c.method),
          listRequests: () => [...listed],
        });
      } finally {
        await context.unrouteAll({ behavior: "ignoreErrors" });
      }
    });
  } finally {
    if (server !== null) await server.stop();
    rmSync(rootDir, { recursive: true, force: true });
  }
}
