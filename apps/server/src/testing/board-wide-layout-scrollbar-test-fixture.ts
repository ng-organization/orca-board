import { execFileSync } from "node:child_process";
import { appendFileSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { BrowserContextOptions, Locator, Page } from "playwright-core";
import { ConversationSessionIdSchema } from "@orca-board/contract";
import type { SessionLocatorPort } from "../adapters/conversation-types.ts";
import {
  bootWithBoardClock, bootWithDistCleanup, mintBoardPairingCode, resolvePrebuiltBoardDist, withBoardBrowserContext,
} from "../board-browser-test-fixture.ts";
import { startServer, type RunningServer } from "../index.ts";
import { startFakeHerdrServer, type FakeHerdrServerHandle, type FakeHerdrTerminalSpec } from "./fake-herdr-server.ts";

// #1122 browser fixture: a board with enough AIs that the left list overflows, and one Claude Code AI
// (`claude-wide`) whose conversation is the caller's records (the layout test passes real-looking Chinese work
// talk) or, by default, long English work talk with a fenced code block and a Markdown table; either way it is
// followed by one last reply holding LAST_REPLY_MARK. The board is opened in a real browser at a given device
// (window size, touch or mouse) with that AI's conversation showing. All test data is made up.
const WIDE_AGENT = "claude-wide";
const WIDE_ADDRESS = "t1";
const SESSION_ID = "sess-wide-1122";
const LAST_REPLY_MARK = "WIDE_1122_LAST";
const PROJECTS = ["nightly-build", "billing-api", "docs-site", "mobile-shell", "data-sync"] as const;
const AGENTS_PER_PROJECT = 6;

export interface BoardDevice {
  readonly label: string;
  readonly touch: boolean;
  readonly context: BrowserContextOptions;
}

const desktop = (width: number, height: number): BoardDevice => ({
  label: `${String(width)}×${String(height)} mouse`, touch: false,
  context: { viewport: { width, height }, deviceScaleFactor: 1, locale: "zh-CN" },
});
const tablet = (width: number, height: number): BoardDevice => ({
  label: `iPad landscape ${String(width)}×${String(height)}`, touch: true,
  context: { viewport: { width, height }, deviceScaleFactor: 2, hasTouch: true, locale: "zh-CN" },
});
export const DESKTOP_1260 = desktop(1260, 740);
export const DESKTOP_1920 = desktop(1920, 1080);
export const IPHONE = {
  label: "iPhone portrait 390×844", touch: true,
  context: { viewport: { width: 390, height: 844 }, deviceScaleFactor: 3, hasTouch: true, isMobile: true, locale: "zh-CN" },
} satisfies BoardDevice;
export const IPAD_1024 = tablet(1024, 768);
export const IPAD_1180 = tablet(1180, 820);

export type ClaudeRecord = Readonly<Record<string, unknown>>;
const at = (second: number): string => new Date(Date.parse("2026-12-20T09:00:00.000Z") + second * 1_000).toISOString();
/** One owner message at `second` seconds into the conversation. */
export const ownerSays = (second: number, text: string): ClaudeRecord => ({ type: "user", timestamp: at(second), message: { content: text } });
/** One AI text reply (Markdown) at `second` seconds into the conversation. */
export const aiSays = (second: number, text: string): ClaudeRecord => ({ type: "assistant", timestamp: at(second), message: { content: [{ type: "text", text }] } });

function fillerConversation(): readonly ClaudeRecord[] {
  const paragraph = "The nightly job read a stale cache directory, so the installed versions no longer matched the lock file and the install step fell back to old packages. ".repeat(6);
  const code = "```bash\npnpm --filter @demo/build run build:nightly -- --cache-dir /var/cache/demo-build/nightly --report json --verbose\n```";
  const table = "| step | command | result |\n| --- | --- | --- |\n| clean | `rm -rf /var/cache/demo-build/nightly` | passed |\n| install | `pnpm install --frozen-lockfile` | failed |";
  const records = [ownerSays(1, "The nightly build failed again; read the log first."), aiSays(2, paragraph), aiSays(3, code), aiSays(4, table)];
  for (let step = 1; step <= 12; step += 1) records.push(aiSays(10 + step, `Step ${String(step)}: check the lock file versions, confirm the install step reads the new directory, then note the result for the morning review.`));
  return records;
}

function terminalSpecs(rootDir: string): readonly FakeHerdrTerminalSpec[] {
  const born = Date.parse("2026-12-20T08:00:00.000Z");
  return PROJECTS.flatMap((project, p) => [...Array(AGENTS_PER_PROJECT).keys()].map((a): FakeHerdrTerminalSpec => {
    const index = p * AGENTS_PER_PROJECT + a;
    const isWide = index === 0;
    const cwd = join(rootDir, project);
    const pid = isWide ? process.pid : 7_000 + index;
    return {
      address: isWide ? WIDE_ADDRESS : `t${String(index + 1)}`, name: isWide ? WIDE_AGENT : `${project}-ai-${String(a + 1)}`,
      cwd, argv: ["claude"], pid, foreground: { pid, name: "claude", argv: ["claude"], cwd },
      createdMs: born + index * 60_000, statusMs: born + index * 60_000 + 30_000, turn: 1, reported: true,
      status: { state: a % 3 === 0 ? "working" : "done", app: "claude-code" }, screen: "WIDE_1122_SCREEN\r\n",
    };
  }));
}

function locatorFor(convFile: string): SessionLocatorPort {
  const session = { provider: "claude_code" as const, sessionId: ConversationSessionIdSchema.parse(SESSION_ID), filePath: convFile, fullFilePath: null, fileExists: true };
  return { locate: (target) => Promise.resolve(target.rootPid === process.pid ? { kind: "located", session } : { kind: "empty" }) };
}

async function startWideServer(rootDir: string, hcBin: string, sessionLocator: SessionLocatorPort): Promise<RunningServer> {
  const under = (name: string): string => join(rootDir, name);
  const env = {
    HC_SESSION: "isolated-board-wide-layout-e2e-1122", ORCA_HC_BIN: hcBin, ORCA_HOME: under("orca-home"), ORCA_PORT: "0",
    XDG_DATA_HOME: under("xdg-data"), XDG_RUNTIME_DIR: under("xdg-rt"),
  };
  const dist = await resolvePrebuiltBoardDist();
  return bootWithDistCleanup(dist, (boardDistDir) => bootWithBoardClock((now) => startServer({ now, sessionLocator, boardDistDir, configOptions: { env } })));
}

/** A finger tap on a touch device, a mouse click otherwise (pitfall #7: no click() pretending to be a finger). */
export async function press(device: BoardDevice, target: Locator): Promise<void> {
  if (device.touch) await target.tap();
  else await target.click();
}

async function expandAllProjects(device: BoardDevice, page: Page): Promise<void> {
  const collapsed = page.locator('[data-testid^="project-row-"] [aria-expanded="false"]').filter({ visible: true });
  for (let round = 0; round < PROJECTS.length * 2; round += 1) {
    if ((await collapsed.count()) === 0) return;
    await press(device, collapsed.first());
  }
}

async function openWideConversation(device: BoardDevice, server: RunningServer, page: Page): Promise<void> {
  await page.goto(`${server.baseUrl}/#code=${encodeURIComponent(await mintBoardPairingCode(server))}`);
  await page.locator('[data-testid^="project-row-"]').filter({ visible: true }).first().waitFor({ state: "visible", timeout: 8_000 });
  await expandAllProjects(device, page);
  await press(device, page.getByText(WIDE_AGENT, { exact: true }).filter({ visible: true }).first());
  await page.getByTestId("conversation-view").getByText(LAST_REPLY_MARK).waitFor({ state: "visible", timeout: 8_000 });
  if (!device.touch) await page.mouse.move(0, 0);
}

export interface WideBoard {
  readonly page: Page;
  /** The AI writes one more reply into its conversation file (it shows up while the conversation is open). */
  readonly appendReply: (text: string) => void;
}

/**
 * Starts an isolated backend on the fake herdr-core (5 projects × 6 AIs, `claude-wide` talking `conversation`),
 * opens the board in a fresh context of the shared browser for each device, opens `claude-wide`'s conversation
 * (waits for its last reply) and hands the board over. Only the contexts opened here are closed; everything else
 * is removed afterwards.
 */
export async function withWideBoard(
  options: { readonly devices: readonly BoardDevice[]; readonly conversation?: readonly ClaudeRecord[] },
  run: (board: WideBoard, device: BoardDevice) => Promise<void>,
): Promise<void> {
  const { devices, conversation = fillerConversation() } = options;
  const rootDir = mkdtempSync(join(tmpdir(), "orca-board-wide-1122-"));
  const convFile = join(rootDir, `${SESSION_ID}.jsonl`);
  const records = [...conversation, aiSays(90, `${LAST_REPLY_MARK} every step is checked; the nightly build is back to normal.`)];
  writeFileSync(convFile, `${records.map((r) => JSON.stringify(r)).join("\n")}\n`, "utf8");
  for (const project of PROJECTS) {
    mkdirSync(join(rootDir, project), { recursive: true });
    execFileSync("git", ["init", "-q", join(rootDir, project)], { stdio: "ignore" });
  }
  let fakeHerdr: FakeHerdrServerHandle | null = null;
  let server: RunningServer | null = null;
  try {
    fakeHerdr = await startFakeHerdrServer({ framed: true, terminals: terminalSpecs(rootDir) });
    const running = await startWideServer(rootDir, fakeHerdr.hcBin, locatorFor(convFile));
    server = running;
    let extra = 0;
    const appendReply = (text: string): void => {
      extra += 1;
      appendFileSync(convFile, `${JSON.stringify(aiSays(100 + extra, text))}\n`, "utf8");
    };
    for (const device of devices) {
      await withBoardBrowserContext(device.context, async (context) => {
        const page = await context.newPage();
        await openWideConversation(device, running, page);
        await run({ page, appendReply }, device);
      });
    }
  } finally {
    if (server !== null) await server.stop();
    await fakeHerdr?.close();
    rmSync(rootDir, { recursive: true, force: true });
  }
}
