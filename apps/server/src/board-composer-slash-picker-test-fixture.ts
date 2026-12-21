import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { basename, dirname, join } from "node:path";
import {
  ConversationSessionIdSchema,
  parseJson,
  type ListAgentSlashCommandsOutput,
  type SlashCommand,
} from "@orca-board/contract";
import type { Browser, BrowserContext, Page, Route } from "playwright-core";
import { z } from "zod";
import type { SessionLocatorPort } from "./adapters/conversation-types.ts";
import {
  bootWithBoardClock,
  bootWithDistCleanup,
  expandCollapsedProjects,
  getSharedBoardBrowser,
  mintBoardPairingCode,
  resolvePrebuiltBoardDist,
  withTrackedBrowserContexts,
} from "./board-browser-test-fixture.ts";
import { startServer, type RunningServer } from "./index.ts";
import {
  attachFakeHerdrCleanup,
  startFakeHerdrServer,
  wireTerminalToSpec,
  type FakeHerdrServerHandle,
} from "./testing/fake-herdr-server.ts";

// #450 验收夹具：发话框打「/」弹出的命令列表。
// - 后台是真的（startServer），herdr-core 是假的、用单独的会话（HC_SESSION 和 XDG 路径都在临时目录），ORCA_HOME 也在临时目录；
//   两个 AI：Claude 的 `slash-claude`（终端 m1:t1，有一段对话）和 agy 的 `slash-agy`（终端 m1:t2）。不起真 Claude。
// - 清单接口 `GET /api/agents/<id>/slash-commands` 在浏览器里截住（照 board-composer.send-error.e2e.test.ts 的造法），
//   每一次请求都记下 AI 和有没有带 refresh=true，再按测试给的 `answer` 回：造好的清单、SLASH_COMMANDS_UNAVAILABLE，
//   或者先压着不回（answer 返回一个还没兑现的 Promise）。
// - 发话接口 `POST /api/agents/<id>/messages` 照常发到后台，浏览器里记下每次请求带的文字。
// - 页面上的东西只用看得到的文字、role 和读屏属性找；发话框沿用已有的 `composer-textarea`，消息列表沿用已有的 `conversation-scroll`。
const SLASH_PATH_RE = /^\/api\/agents\/([^/]+)\/slash-commands$/u;
const SEND_PATH_RE = /^\/api\/agents\/[^/]+\/messages$/u;
const FETCHED_AT = "2026-12-10T09:00:00.000Z";

export const CLAUDE_AGENT_ID = "m1:t1";
export const AGY_AGENT_ID = "m1:t2";
type AgentKey = "claude" | "agy";
const AGENTS: Readonly<Record<AgentKey, { readonly id: string; readonly name: string; readonly bin: string; readonly app: string }>> = {
  claude: { id: CLAUDE_AGENT_ID, name: "slash-claude", bin: "claude", app: "claude-code" },
  agy: { id: AGY_AGENT_ID, name: "slash-agy", bin: "agy", app: "agy" },
};
const AI_LINE = "SLASH_450_AI_LINE";

export type PickerLocale = "zh-CN" | "en";

const command = (name: string, description: string, argumentHint: string | null, builtin = false): SlashCommand => ({
  name, description, argumentHint, aliases: [], builtin,
});

/**
 * 7 条（不超过 8 条，列表里一屏放得下）：一条内置（compact）、一条插件的 `插件:技能`、grilling、code-review；
 * 另有 audit（名字对不上「review」、描述里有 Reviewer）、review-pr 和 review（整名相同），按这个顺序从接口回。
 */
export const PICKER_COMMANDS: readonly SlashCommand[] = [
  command("audit", "Reviewer checklist before merging", null),
  command("superpowers:brainstorming", "Explore an idea before building it", "[idea]"),
  command("review-pr", "Open a pull request page", "<number>"),
  command("code-review", "Look over the changes since a fixed point", "[base]"),
  command("compact", "Clear history but keep a summary in context", "<instructions>", true),
  command("grilling", "Grill the user about a plan, one question at a time", "[topic]"),
  command("review", "Walk through a pull request with notes", "[pr]"),
];

/** 多于 8 条的清单（第 8 条要的）：skill-01 … skill-NN。 */
export function manyCommands(count: number): readonly SlashCommand[] {
  return [...Array(count).keys()].map((i) => {
    const n = String(i + 1).padStart(2, "0");
    return command(`skill-${n}`, `Fixture skill number ${n}`, "[arg]");
  });
}

interface SlashListCall {
  readonly agentId: string;
  readonly refresh: boolean;
}

/** `{ commands }` 回 200 和这份清单；"unavailable" 回 502 SLASH_COMMANDS_UNAVAILABLE。 */
export type SlashAnswer = { readonly commands: readonly SlashCommand[] } | "unavailable";
/** `index` 是这一个浏览器窗口里第几次请求清单（从 0 起）。返回还没兑现的 Promise 就一直压着不回。 */
type SlashAnswerFn = (request: SlashListCall & { readonly index: number }) => SlashAnswer | Promise<SlashAnswer>;

export interface PickerBoard {
  readonly page: Page;
  /** 这个浏览器窗口里清单接口收到的每一次请求，按顺序。 */
  readonly listCalls: () => readonly SlashListCall[];
  /** 这个浏览器窗口里发话接口收到的每一次请求带的文字，按顺序。 */
  readonly sentTexts: () => readonly string[];
  /** 在左边的列表里点开另一个 AI 的对话。 */
  readonly openAgent: (agent: AgentKey) => Promise<void>;
  /** 关掉这个窗口，重新登录开一个新窗口（同样的语言和窗口大小），回到最开始打开的那个 AI 的对话；请求记录从头记。 */
  readonly reopen: () => Promise<void>;
}

interface PickerBoardOptions {
  readonly viewport?: { readonly width: number; readonly height: number };
  readonly locales?: readonly PickerLocale[];
  /** 先打开哪个 AI 的对话，默认 Claude 的。 */
  readonly startAgent?: AgentKey;
  readonly answer?: SlashAnswerFn;
}

const FakeHcSpecFileSchema = z.object({ fakeHerdr450Terminals: z.array(z.unknown()) });

function terminalRecords(workDir: string): readonly Record<string, unknown>[] {
  const createdMs = Date.parse("2026-12-10T08:59:00.000Z");
  return (["claude", "agy"] as const).map((key, i) => {
    const agent = AGENTS[key];
    return {
      address: agent.id.slice(agent.id.indexOf(":") + 1), name: agent.name, labels: {}, parent: null, argv: [agent.bin],
      cwd: workDir, state: "live", created_ms: createdMs + i, status_ms: createdMs + 1_000 + i, title: "", turn: 1,
      reported: true, pid: process.pid, status: { state: key === "claude" ? "working" : "idle", app: agent.app },
      foreground: { pid: process.pid, name: agent.bin, argv: [agent.bin], cwd: workDir },
    };
  });
}

export function fakeHcSource(terminals: readonly Record<string, unknown>[]): string {
  return JSON.stringify({ fakeHerdr450Terminals: terminals });
}

async function materializeFakeHcIfNeeded(hcBin: string): Promise<{ readonly bin: string; readonly handle: FakeHerdrServerHandle | null }> {
  if (!existsSync(hcBin)) return { bin: hcBin, handle: null };
  const raw = readFileSync(hcBin, "utf8").trim();
  if (!raw.startsWith("{\"fakeHerdr450Terminals\":")) return { bin: hcBin, handle: null };
  const parsed = parseJson(raw, FakeHcSpecFileSchema);
  const handle = await startFakeHerdrServer({
    coreInfo: { id: "slash-450-core", name: "slash-450-host" },
    terminals: parsed.fakeHerdr450Terminals.map((item) => wireTerminalToSpec(item, "SLASH_450_SCREEN")),
    handlers: {
      "terminal.send": () => ({ started: true, status: "working", turn: 2 }),
      "terminal.interrupt": () => ({ outcome: "stopped", key: "ctrl-c" }),
      "terminal.put": () => ({ path: "/tmp/fake-staged.png", bytes: 68 }),
    },
  });
  const bin = handle.writeRelayIn(dirname(hcBin), `${basename(hcBin)}-relay-${String(handle.port)}`);
  return { bin, handle };
}

async function bootServer(rootDir: string): Promise<RunningServer> {
  const workDir = join(rootDir, "work");
  mkdirSync(workDir, { recursive: true });
  const hcBin = join(rootDir, "fake-hc-slash-450");
  writeFileSync(hcBin, fakeHcSource(terminalRecords(workDir)), "utf8");
  const convFile = join(rootDir, "sess-slash-450.jsonl");
  writeFileSync(convFile, [
    { type: "user", timestamp: "2026-12-10T09:00:01.000Z", message: { content: "SLASH_450_OWNER_LINE" } },
    { type: "assistant", timestamp: "2026-12-10T09:00:02.000Z", message: { content: [{ type: "text", text: AI_LINE }] } },
  ].map((line) => `${JSON.stringify(line)}\n`).join(""), "utf8");
  return startBoardServer(rootDir, { hcBin, convFile, sessionId: "sess-slash-450", hcSession: "isolated-board-slash-picker-e2e-450" });
}

export interface BoardServerSpec {
  /** The fake herdr-core client. */
  readonly hcBin: string;
  /** Conversation file every Claude AI is located at; other AIs have no conversation. */
  readonly convFile: string;
  readonly sessionId: string;
  readonly hcSession: string;
  /** Replaces the default locator (every Claude AI at `convFile`), e.g. to drive the real locator with a fake process probe. */
  readonly sessionLocator?: SessionLocatorPort;
}

/** Builds the board into `rootDir/board-dist` and starts a real backend whose home, session and XDG paths are all in `rootDir`. */
export async function startBoardServer(rootDir: string, spec: BoardServerSpec): Promise<RunningServer> {
  const sessionLocator: SessionLocatorPort = spec.sessionLocator ?? {
    locate: (target) => Promise.resolve(target.provider === "claude_code"
      ? {
        kind: "located" as const,
        session: {
          provider: "claude_code" as const, sessionId: ConversationSessionIdSchema.parse(spec.sessionId),
          filePath: spec.convFile, fullFilePath: null, fileExists: true,
        },
      }
      : { kind: "empty" as const }),
  };
  const { bin, handle } = await materializeFakeHcIfNeeded(spec.hcBin);
  try {
    const server = await bootWithDistCleanup(await resolvePrebuiltBoardDist(), (boardDistDir) => bootWithBoardClock((now) => startServer({
      boardDistDir, now,
      sessionLocator,
      configOptions: {
        env: {
          ORCA_HOME: join(rootDir, "orca-home"), ORCA_PORT: "0", ORCA_HC_BIN: bin, HC_SESSION: spec.hcSession,
          XDG_RUNTIME_DIR: join(rootDir, "xdg-runtime"), XDG_DATA_HOME: join(rootDir, "xdg-data"),
        },
      },
    })));
    return attachFakeHerdrCleanup(server, handle);
  } catch (err: unknown) {
    if (handle !== null) await handle.close();
    throw err;
  }
}

function fulfillSlash(route: Route, answer: SlashAnswer): Promise<void> {
  if (answer === "unavailable") {
    return route.fulfill({
      status: 502,
      contentType: "application/json",
      body: JSON.stringify({
        defined: true, status: 502, code: "SLASH_COMMANDS_UNAVAILABLE", message: "SLASH_COMMANDS_UNAVAILABLE",
        data: { params: { reason: "probe_exited_nonzero" }, retryable: true, aiHint: "retry_with_backoff" },
      }),
    });
  }
  const body: ListAgentSlashCommandsOutput = { supported: true, commands: [...answer.commands], fetchedAt: FETCHED_AT };
  return route.fulfill({ status: 200, contentType: "application/json", body: JSON.stringify(body) });
}

const SendBodySchema = z.object({ text: z.string() });

export async function freshLoginUrl(server: RunningServer): Promise<string> {
  const code = await mintBoardPairingCode(server);
  return `${server.baseUrl}/#code=${encodeURIComponent(code)}`;
}

async function openAgentConversation(page: Page, agent: AgentKey): Promise<void> {
  const { id, name } = AGENTS[agent];
  await expandCollapsedProjects(page);
  // 首页是 project-list；已经开着一个对话时左边是 sidebar-project-list。
  await page.getByTestId(/^(sidebar-)?project-list$/u).getByTestId(`agent-open-${id}`).filter({ visible: true }).first().click();
  if (agent === "claude") await page.getByText(AI_LINE).waitFor({ state: "visible" });
  await page.getByTestId("conversation-view").getByText(name).first().waitFor({ state: "visible" });
  await page.getByTestId("composer-textarea").waitFor({ state: "visible" });
}

interface BoardWindow {
  readonly context: BrowserContext;
  readonly page: Page;
  readonly calls: SlashListCall[];
  readonly sent: string[];
}

async function openWindow(
  browser: Browser, server: RunningServer, options: PickerBoardOptions, locale: PickerLocale,
): Promise<BoardWindow> {
  const context = await browser.newContext({ viewport: { ...(options.viewport ?? { width: 1440, height: 900 }) }, locale });
  const calls: SlashListCall[] = [];
  const sent: string[] = [];
  const answer: SlashAnswerFn = options.answer ?? (() => ({ commands: PICKER_COMMANDS }));
  await context.route((url) => SLASH_PATH_RE.test(decodeURIComponent(url.pathname)), async (route) => {
    const url = new URL(route.request().url());
    const agentId = SLASH_PATH_RE.exec(decodeURIComponent(url.pathname))?.[1] ?? "";
    const call = { agentId, refresh: url.searchParams.get("refresh") === "true" };
    const index = calls.push(call) - 1;
    await fulfillSlash(route, await answer({ ...call, index }));
  });
  context.on("request", (request) => {
    if (request.method() !== "POST" || !SEND_PATH_RE.test(decodeURIComponent(new URL(request.url()).pathname))) return;
    const parsed = SendBodySchema.safeParse(request.postDataJSON());
    sent.push(parsed.success ? parsed.data.text : `<<unreadable body: ${request.postData() ?? ""}>>`);
  });
  const page = await context.newPage();
  page.setDefaultTimeout(5_000);
  await page.goto(await freshLoginUrl(server));
  await openAgentConversation(page, options.startAgent ?? "claude");
  return { context, page, calls, sent };
}

/** Removes the window's routes and closes it. */
export async function closeBoardWindow(win: { readonly context: BrowserContext }): Promise<void> {
  await win.context.unrouteAll({ behavior: "ignoreErrors" });
  await win.context.close();
}

/** Makes a temporary folder (real path), boots the backend there, launches the browser, hands both to body, then cleans up. */
export async function withServerAndBrowser(
  prefix: string,
  boot: (rootDir: string) => Promise<RunningServer>,
  body: (server: RunningServer, browser: Browser, rootDir: string) => Promise<void>,
): Promise<void> {
  const rootDir = realpathSync(mkdtempSync(join(tmpdir(), prefix)));
  let server: RunningServer | null = null;
  try {
    server = await boot(rootDir);
    const running = server;
    await withTrackedBrowserContexts(await getSharedBoardBrowser(), async (browser) => {
      await body(running, browser, rootDir);
    });
  } finally {
    if (server !== null) await server.stop();
    rmSync(rootDir, { recursive: true, force: true });
  }
}

/** 起一次后台和浏览器，然后每种语言开一个窗口，打开 Claude（或 startAgent 指定的）AI 的对话，交给 run。 */
export async function withPickerBoard(
  options: PickerBoardOptions,
  run: (board: PickerBoard, locale: PickerLocale) => Promise<void>,
): Promise<void> {
  await withServerAndBrowser("orca-board-slash-450-", bootServer, async (server, browser) => {
    for (const locale of options.locales ?? ["zh-CN"]) {
      let win = await openWindow(browser, server, options, locale);
      const board: PickerBoard = {
        get page() { return win.page; },
        listCalls: () => [...win.calls],
        sentTexts: () => [...win.sent],
        openAgent: (agent) => openAgentConversation(win.page, agent),
        reopen: async () => {
          await closeBoardWindow(win);
          win = await openWindow(browser, server, options, locale);
        },
      };
      try {
        await run(board, locale);
      } finally {
        await closeBoardWindow(win);
      }
    }
  });
}
