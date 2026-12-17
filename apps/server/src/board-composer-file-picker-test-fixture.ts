import { execFileSync } from "node:child_process";
import { mkdirSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import type {
  AgentFilesUnavailableReason,
  ListAgentFilesOutput,
  ListAgentSlashCommandsOutput,
} from "@orca-board/contract";
import type { Browser, BrowserContext, Page, Route } from "playwright-core";
import { z } from "zod";
import { listAgentIds, terminalRecord } from "./agent-slash-commands-test-fixture.ts";
import { expandCollapsedProjects } from "./board-browser-test-fixture.ts";
import {
  closeBoardWindow,
  fakeHcSource,
  freshLoginUrl,
  startBoardServer,
  withServerAndBrowser,
} from "./board-composer-slash-picker-test-fixture.ts";
import type { RunningServer } from "./index.ts";

// #517 验收夹具：发话框打「@」弹出的文件列表。
// - 后台是真的（startServer），herdr-core 是假的（#450 那个，只认列表、读屏和发话），ORCA_HOME、HC_SESSION、XDG 都在临时目录。
// - 临时目录里建一个真的 git 仓库 `work/repo`（有 .gitignore 和被它挡掉的文件，有一个路径带空格的文件），另有一个不在仓库里的目录。
//   四个 AI：Claude 的 file-claude（工作目录是仓库根）、file-sub（工作目录是仓库里的 packages/app）、file-plain（不在仓库里），
//   以及 agy 的 file-agy（仓库根）。不起真 Claude。
// - 列文件接口 `GET /api/agents/<id>/files` 在浏览器里截住，记下每次请求的 AI、query、有没有 refresh=true；
//   默认放行给真后台（真的跑 git），测试也可以按请求回造好的清单、回 AGENT_FILES_UNAVAILABLE，或先压着不回。
// - 「/」的清单接口在浏览器里一律回空清单（这张单不管它，也免得去起 claude）。
// - 发话接口 `POST /api/agents/<id>/messages` 照常发到后台，浏览器里记下每次请求带的文字。
const FILES_PATH_RE = /^\/api\/agents\/([^/]+)\/files$/u;
const SLASH_PATH_RE = /^\/api\/agents\/[^/]+\/slash-commands$/u;
const SEND_PATH_RE = /^\/api\/agents\/[^/]+\/messages$/u;
const FETCHED_AT = "2026-12-11T09:00:00.000Z";
const AI_LINE = "FILE_517_AI_LINE";

/** 仓库里提交了的文件（文件名各不相同，测试靠文件名认条目）。 */
export const REPO_FILES = [
  "README.md",
  "src/components/ComposerBox.tsx",
  "src/components/CompactList.tsx",
  "src/util/compare-utils.ts",
  "docs/guide.md",
  "docs/my notes/plan draft.md",
  "packages/app/src/app-main.ts",
  "packages/app/src/features/deeply/nested/folder/structure/with/many/levels/extremely-long-component-name-for-narrow-screens.tsx",
] as const;
/** .gitignore 挡掉的文件（名字里都有 comp，打 @comp 时若漏过来就会出现）。 */
export const IGNORED_FILES = ["composer-debug.log", "secret/comp-secret.ts"] as const;
const IGNORE_RULES = ["*.log", "secret/"];

type FileAgent = "claude" | "sub" | "plain" | "agy";
const AGENTS: Readonly<Record<FileAgent, { readonly name: string; readonly provider: "claude" | "agy"; readonly cwd: string }>> = {
  claude: { name: "file-claude", provider: "claude", cwd: "repo" },
  sub: { name: "file-sub", provider: "claude", cwd: "repo/packages/app" },
  plain: { name: "file-plain", provider: "claude", cwd: "plain/folder" },
  agy: { name: "file-agy", provider: "agy", cwd: "repo" },
};

export type PickerLocale = "zh-CN" | "en";

interface FilesCall {
  readonly agentId: string;
  readonly query: string;
  readonly refresh: boolean;
}

/** "pass" 放行给真后台；`{ files }` 回 200 和这份清单；`{ unavailable }` 回 502 AGENT_FILES_UNAVAILABLE。 */
export type FilesAnswer =
  | "pass"
  | { readonly files: readonly string[]; readonly root?: string }
  | { readonly unavailable: AgentFilesUnavailableReason };
/** `index` 是这个窗口里第几次请求文件清单（从 0 起）。返回还没兑现的 Promise 就一直压着不回。 */
type FilesAnswerFn = (call: FilesCall & { readonly index: number }) => FilesAnswer | Promise<FilesAnswer>;

export interface FileBoard {
  readonly page: Page;
  /** 仓库根的绝对路径（真路径，和后台用 git 求出来的一样）。 */
  readonly repoRoot: string;
  readonly agentId: (agent: FileAgent) => string;
  readonly filesCalls: () => readonly FilesCall[];
  readonly sentTexts: () => readonly string[];
  /** 截住的文件清单请求里，已经回了（或回的时候请求已被取消）的有几个。 */
  readonly filesAnswered: () => number;
  readonly openAgent: (agent: FileAgent) => Promise<void>;
  /** 关掉窗口重开（同样语言和大小），回到最开始的那个 AI；请求记录从头记。 */
  readonly reopen: () => Promise<void>;
}

interface FileBoardOptions {
  readonly viewport?: { readonly width: number; readonly height: number };
  readonly touch?: boolean;
  readonly locales?: readonly PickerLocale[];
  readonly startAgent?: FileAgent;
  readonly answer?: FilesAnswerFn;
}

const GIT_ENV = {
  GIT_CONFIG_GLOBAL: "/dev/null", GIT_CONFIG_NOSYSTEM: "1",
  GIT_AUTHOR_NAME: "orca-test", GIT_COMMITTER_NAME: "orca-test", GIT_AUTHOR_EMAIL: "", GIT_COMMITTER_EMAIL: "",
};

function buildRepo(dir: string): void {
  const write = (relative: string): void => {
    mkdirSync(dirname(join(dir, relative)), { recursive: true });
    writeFileSync(join(dir, relative), `${relative}\n`, "utf8");
  };
  const git = (args: readonly string[]): void => {
    execFileSync("git", args, { cwd: dir, env: { ...process.env, ...GIT_ENV }, stdio: ["ignore", "pipe", "pipe"] });
  };
  mkdirSync(dir, { recursive: true });
  git(["init", "-q"]);
  writeFileSync(join(dir, ".gitignore"), `${IGNORE_RULES.join("\n")}\n`, "utf8");
  for (const file of REPO_FILES) write(file);
  git(["add", "-A"]);
  git(["commit", "-q", "-m", "fixture"]);
  for (const file of IGNORED_FILES) write(file);
}

async function bootServer(rootDir: string): Promise<RunningServer> {
  const workDir = join(rootDir, "work");
  buildRepo(join(workDir, "repo"));
  const createdMs = Date.parse("2026-12-11T08:59:00.000Z");
  const terminals = Object.values(AGENTS).map((spec, index) => {
    const cwd = join(workDir, spec.cwd);
    mkdirSync(cwd, { recursive: true });
    return terminalRecord({ name: spec.name, provider: spec.provider, dir: spec.cwd }, index, cwd, createdMs);
  });
  const hcBin = join(rootDir, "fake-hc-file-517");
  writeFileSync(hcBin, fakeHcSource(terminals), { encoding: "utf8", mode: 0o755 });
  const convFile = join(rootDir, "sess-file-517.jsonl");
  writeFileSync(convFile, [
    { type: "user", timestamp: "2026-12-11T09:00:01.000Z", message: { content: "FILE_517_OWNER_LINE" } },
    { type: "assistant", timestamp: "2026-12-11T09:00:02.000Z", message: { content: [{ type: "text", text: AI_LINE }] } },
  ].map((line) => `${JSON.stringify(line)}\n`).join(""), "utf8");
  return startBoardServer(rootDir, { hcBin, convFile, sessionId: "sess-file-517", hcSession: "isolated-board-file-picker-e2e-517" });
}

function fulfillFiles(route: Route, answer: FilesAnswer, repoRoot: string): Promise<void> {
  if (answer === "pass") return route.continue();
  if ("unavailable" in answer) {
    return route.fulfill({
      status: 502,
      contentType: "application/json",
      body: JSON.stringify({
        defined: true, status: 502, code: "AGENT_FILES_UNAVAILABLE", message: "AGENT_FILES_UNAVAILABLE",
        data: { params: { reason: answer.unavailable }, retryable: true, aiHint: "retry_with_backoff" },
      }),
    });
  }
  const body: ListAgentFilesOutput = {
    root: answer.root ?? repoRoot, files: answer.files.map((path) => ({ path })), truncated: false, indexTruncated: false, fetchedAt: FETCHED_AT,
  };
  return route.fulfill({ status: 200, contentType: "application/json", body: JSON.stringify(body) });
}

const SendBodySchema = z.object({ text: z.string() });

interface Env {
  readonly browser: Browser;
  readonly server: RunningServer;
  readonly repoRoot: string;
  readonly ids: ReadonlyMap<string, string>;
}

const idOf = (env: Env, agent: FileAgent): string => env.ids.get(AGENTS[agent].name) ?? `missing:${AGENTS[agent].name}`;

async function openAgentConversation(page: Page, env: Env, agent: FileAgent): Promise<void> {
  // 首页是 project-list；已经开着一个对话时左边是 sidebar-project-list。照决定第 83 条项目默认收起，先把收起的项目展开。
  const list = page.getByTestId(/^(sidebar-)?project-list$/u);
  await expandCollapsedProjects(page);
  const opener = list.getByTestId(`agent-open-${idOf(env, agent)}`).filter({ visible: true }).first();
  await opener.click();
  if (AGENTS[agent].provider === "claude") await page.getByText(AI_LINE).first().waitFor({ state: "visible" });
  await page.getByTestId("conversation-view").getByText(AGENTS[agent].name).first().waitFor({ state: "visible" });
  await page.getByTestId("composer-textarea").waitFor({ state: "visible" });
}

interface BoardWindow {
  readonly context: BrowserContext;
  readonly page: Page;
  readonly calls: FilesCall[];
  readonly sent: string[];
  readonly answered: { count: number };
  /** 回不出去的（请求已被页面取消）。 */
  readonly lateFailures: string[];
}

async function routeApis(context: BrowserContext, env: Env, options: FileBoardOptions, win: Omit<BoardWindow, "context" | "page">): Promise<void> {
  const answer: FilesAnswerFn = options.answer ?? (() => "pass");
  await context.route((url) => FILES_PATH_RE.test(decodeURIComponent(url.pathname)), async (route) => {
    const url = new URL(route.request().url());
    const call: FilesCall = {
      agentId: FILES_PATH_RE.exec(decodeURIComponent(url.pathname))?.[1] ?? "",
      query: url.searchParams.get("query") ?? "",
      refresh: url.searchParams.get("refresh") === "true",
    };
    const index = win.calls.push(call) - 1;
    const reply = await answer({ ...call, index });
    // 压着的请求回来时，页面可能已经把它取消了；那时 Playwright 会报「请求已结束」，记一笔就行。
    try {
      await fulfillFiles(route, reply, env.repoRoot);
    } catch (error: unknown) {
      win.lateFailures.push(String(error));
    }
    win.answered.count += 1;
  });
  await context.route((url) => SLASH_PATH_RE.test(decodeURIComponent(url.pathname)), (route) => {
    const body: ListAgentSlashCommandsOutput = { supported: true, commands: [], fetchedAt: FETCHED_AT };
    return route.fulfill({ status: 200, contentType: "application/json", body: JSON.stringify(body) });
  });
  context.on("request", (request) => {
    if (request.method() !== "POST" || !SEND_PATH_RE.test(decodeURIComponent(new URL(request.url()).pathname))) return;
    const parsed = SendBodySchema.safeParse(request.postDataJSON());
    win.sent.push(parsed.success ? parsed.data.text : `<<unreadable body: ${request.postData() ?? ""}>>`);
  });
}

async function openWindow(env: Env, options: FileBoardOptions, locale: PickerLocale): Promise<BoardWindow> {
  const context = await env.browser.newContext({
    viewport: { ...(options.viewport ?? { width: 1440, height: 900 }) }, locale, hasTouch: options.touch ?? false,
  });
  const calls: FilesCall[] = [];
  const sent: string[] = [];
  const lateFailures: string[] = [];
  const records = { calls, sent, answered: { count: 0 }, lateFailures };
  await routeApis(context, env, options, records);
  const page = await context.newPage();
  page.setDefaultTimeout(5_000);
  await page.goto(await freshLoginUrl(env.server));
  await openAgentConversation(page, env, options.startAgent ?? "claude");
  return { context, page, ...records };
}

/** 起一次后台和浏览器，每种语言开一个窗口，打开 file-claude（或 startAgent 指定的）AI 的对话，交给 run。 */
export async function withFileBoard(
  options: FileBoardOptions,
  run: (board: FileBoard, locale: PickerLocale) => Promise<void>,
): Promise<void> {
  await withServerAndBrowser("orca-board-file-517-", bootServer, async (server, browser, rootDir) => {
    const ids = await listAgentIds(server, Object.values(AGENTS).map((a) => a.name));
    const env: Env = { browser, server, repoRoot: join(rootDir, "work", "repo"), ids };
    for (const locale of options.locales ?? ["zh-CN"]) await runLocale(env, options, locale, run);
  });
}

async function runLocale(
  env: Env, options: FileBoardOptions, locale: PickerLocale, run: (board: FileBoard, locale: PickerLocale) => Promise<void>,
): Promise<void> {
  let win = await openWindow(env, options, locale);
  const board: FileBoard = {
    get page() { return win.page; },
    repoRoot: env.repoRoot,
    agentId: (agent) => idOf(env, agent),
    filesCalls: () => [...win.calls],
    sentTexts: () => [...win.sent],
    filesAnswered: () => win.answered.count,
    openAgent: (agent) => openAgentConversation(win.page, env, agent),
    reopen: async () => {
      await closeBoardWindow(win);
      win = await openWindow(env, options, locale);
    },
  };
  try {
    await run(board, locale);
  } finally {
    await closeBoardWindow(win);
  }
}
