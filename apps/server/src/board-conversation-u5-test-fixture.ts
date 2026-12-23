import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { ConversationSessionIdSchema } from "@orca-board/contract";
import type { BrowserContext, Locator, Page } from "playwright-core";
import type { SessionLocatorPort } from "./adapters/conversation-types.ts";
import type { HerdrStatus } from "./adapters/herdr-types.ts";
import {
  bootWithBoardClock,
  bootWithDistCleanup,
  createScopedBoardContexts,
  getSharedBoardBrowser,
  mintBoardPairingCode,
  resolvePrebuiltBoardDist,
  type ScopedBoardContexts,
} from "./board-browser-test-fixture.ts";
import { startServer, type RunningServer } from "./index.ts";
import {
  startFakeHerdrServer,
  type FakeHerdrServerHandle,
  type FakeHerdrTerminalSpec,
} from "./testing/fake-herdr-server.ts";

export type U5Locale = "zh-CN" | "en";
export type U5HcState = "working" | "done" | "idle" | "unreported" | "permission" | "question" | "auth" | "error";

export interface U5TerminalSpec {
  readonly address: string;
  readonly name: string | null;
  readonly project: string;
  readonly state: U5HcState;
  readonly provider?: "claude-code" | "agy";
  readonly labels?: Readonly<Record<string, string>>;
}

export interface U5Viewport {
  readonly width: number;
  readonly height: number;
}

export const U5_MOBILE: U5Viewport = { width: 390, height: 844 };
export const U5_DESKTOP: U5Viewport = { width: 1280, height: 800 };
export const U5_SCREEN_TEXT = "U5_TERMINAL_SCREEN_READY";
export const U5_LAST_REPLY_MARK = "U5_CONVERSATION_LAST_REPLY";
export const U5_PIN_LABEL_KEY = "orca.pinned";
export const U5_NAME_LABEL_KEY = "orca.name";

const BORN_MS = Date.now() - 150_000;
const SESSION_ID = "sess-u5-642";

function buildU5Status(
  state: U5HcState,
  app: string,
): { readonly turn: number; readonly reported: boolean; readonly status: HerdrStatus | null } {
  if (state === "unreported") return { turn: 0, reported: false, status: null };
  if (state === "permission" || state === "question" || state === "auth") {
    return { turn: 1, reported: true, status: { state: "blocked", kind: state, app } };
  }
  return { turn: 1, reported: true, status: { state, app } };
}

function toU5TerminalSpec(spec: U5TerminalSpec, idx: number, rootDir: string): FakeHerdrTerminalSpec {
  const provider = spec.provider ?? "claude-code";
  const bin = provider === "agy" ? "agy" : "claude";
  const cwd = join(rootDir, spec.project);
  mkdirSync(cwd, { recursive: true });
  const pid = 18_000 + idx;
  const born = BORN_MS + idx * 1_000;
  return {
    ...buildU5Status(spec.state, provider),
    address: spec.address,
    name: spec.name,
    cwd,
    argv: [bin],
    pid,
    createdMs: born,
    statusMs: born + 60_000,
    labels: { ...(spec.labels ?? {}) },
    screen: U5_SCREEN_TEXT,
    foreground: { pid, name: bin, argv: [bin], cwd },
  };
}

export class FakeU5Core {
  private readonly handle: FakeHerdrServerHandle;

  private constructor(handle: FakeHerdrServerHandle) {
    this.handle = handle;
  }

  static async start(specs: readonly U5TerminalSpec[], rootDir: string): Promise<FakeU5Core> {
    for (const project of new Set(specs.map((s) => s.project))) {
      const dir = join(rootDir, project);
      mkdirSync(dir, { recursive: true });
      execFileSync("git", ["init", "-q", dir], { stdio: "ignore" });
    }
    const handle = await startFakeHerdrServer({
      framed: true,
      coreInfo: { id: "u5-core", name: "u5-host" },
      emitLabelsOnWrite: true,
      terminals: specs.map((spec, idx) => toU5TerminalSpec(spec, idx, rootDir)),
      initialAttachOutput: () => `${U5_SCREEN_TEXT}\r\n`,
    });
    return new FakeU5Core(handle);
  }

  labelsOf(address: string): Readonly<Record<string, string>> {
    return this.handle.readTerminalLabels(address);
  }

  async close(): Promise<void> {
    await this.handle.close();
  }

  relayIn(dir: string): string {
    return this.handle.writeRelayIn(dir, "fake-hc-u5-relay");
  }
}

function buildConversationLines(): string {
  const lines: string[] = [];
  for (let i = 1; i <= 14; i += 1) {
    lines.push(JSON.stringify({ type: "user", timestamp: new Date(BORN_MS + i * 2_000).toISOString(), message: { content: `Owner turn ${String(i)} checking header.` } }));
    lines.push(JSON.stringify({ type: "assistant", timestamp: new Date(BORN_MS + i * 2_000 + 1_000).toISOString(), message: { content: [{ type: "text", text: `Reply ${String(i)} body text for scroll check.` }] } }));
  }
  lines.push(JSON.stringify({ type: "assistant", timestamp: new Date(BORN_MS + 60_000).toISOString(), message: { content: [{ type: "text", text: `${U5_LAST_REPLY_MARK} ready.` }] } }));
  return `${lines.join("\n")}\n`;
}

export interface U5BoardEnv {
  readonly core: FakeU5Core;
  readonly openPage: (options: { readonly viewport: U5Viewport; readonly locale: U5Locale; readonly blockMarkRead?: boolean }) => Promise<Page>;
}

export async function withU5Board(
  options: { readonly terminals: readonly U5TerminalSpec[]; readonly withSession?: boolean },
  run: (env: U5BoardEnv) => Promise<void>,
): Promise<void> {
  const rootDir = realpathSync(mkdtempSync(join(tmpdir(), "orca-u5-642-")));
  const core = await FakeU5Core.start(options.terminals, rootDir);
  const convFile = join(rootDir, `${SESSION_ID}.jsonl`);
  writeFileSync(convFile, buildConversationLines(), "utf8");
  const sessionLocator: SessionLocatorPort = options.withSession === true
    ? { locate: () => Promise.resolve({ kind: "located", session: { provider: "claude_code", sessionId: ConversationSessionIdSchema.parse(SESSION_ID), filePath: convFile, fullFilePath: null, fileExists: true } }) }
    : { locate: () => Promise.resolve({ kind: "empty" }) };
  let server: RunningServer | null = null;
  let contexts: ScopedBoardContexts<BrowserContext> | null = null;
  try {
    const env = { ORCA_HOME: join(rootDir, "orca-home"), ORCA_PORT: "0", ORCA_HC_BIN: core.relayIn(rootDir), HC_SESSION: "isolated-u5-642-e2e", XDG_RUNTIME_DIR: join(rootDir, "xdg-rt"), XDG_DATA_HOME: join(rootDir, "xdg-data") };
    server = await bootWithDistCleanup(await resolvePrebuiltBoardDist(), (boardDistDir) =>
      bootWithBoardClock((now) => startServer({ boardDistDir, configOptions: { env }, sessionLocator, now })));
    contexts = createScopedBoardContexts(await getSharedBoardBrowser());
    const [liveServer, liveContexts] = [server, contexts];
    await run({
      core,
      openPage: async ({ viewport, locale, blockMarkRead = false }) => {
        const page = await (await liveContexts.newContext({ viewport: { ...viewport }, locale })).newPage();
        if (blockMarkRead) await page.route(/\/agents\/[^/]+\/read(?:\?|$)/u, (r) => (r.request().method() === "POST" ? r.abort() : r.continue()));
        await page.goto(`${liveServer.baseUrl}/#code=${encodeURIComponent(await mintBoardPairingCode(liveServer))}`);
        await page.locator('[data-testid="project-list"], [data-testid="sidebar-project-list"]').filter({ visible: true }).first().waitFor({ state: "visible", timeout: 8_000 });
        await page.mouse.move(viewport.width - 1, viewport.height - 1);
        return page;
      },
    });
  } finally {
    await contexts?.closeAll();
    if (server !== null) await server.stop();
    await core.close();
    rmSync(rootDir, { recursive: true, force: true });
  }
}

// 只认列表里的：底栏的「更多」也带 aria-expanded，点了会盖住列表。
const COLLAPSED_SELECTOR = ':is([data-testid="sidebar-project-list"], [data-testid="project-list"]) :is(button, [role="button"], [role="treeitem"])[aria-expanded="false"]';

export async function expandAllIn(scope: Locator): Promise<void> {
  for (let i = 0; i < 20; i += 1) {
    const toggle = scope.locator(COLLAPSED_SELECTOR).filter({ visible: true }).first();
    if ((await toggle.count()) === 0) return;
    await toggle.click();
  }
}

export async function openAgentConversation(page: Page, agentId: string): Promise<void> {
  const list = page.locator('[data-testid="sidebar-project-list"], [data-testid="project-list"]').filter({ visible: true }).first();
  if ((await list.count()) === 0) {
    await page.getByTestId("mobile-drawer-trigger").filter({ visible: true }).click();
    const dialog = page.locator('[role="dialog"]').filter({ visible: true }).first();
    await dialog.waitFor({ state: "visible", timeout: 5_000 });
    await expandAllIn(dialog);
    await dialog.getByTestId(`agent-open-${agentId}`).first().click();
    await dialog.waitFor({ state: "hidden", timeout: 4_000 });
  } else {
    await expandAllIn(list);
    await list.getByTestId(`agent-open-${agentId}`).first().click();
  }
  await page.getByTestId("conversation-view").waitFor({ state: "visible", timeout: 5_000 });
}

export function conversationHeaderMenuTrigger(page: Page): Locator {
  return page.getByTestId("conversation-view").locator('header button[aria-haspopup="menu"]').filter({ visible: true }).first();
}
