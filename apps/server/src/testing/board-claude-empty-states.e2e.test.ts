import { mkdtempSync, realpathSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { BrowserContext, Page } from "playwright-core";
import { afterAll, beforeAll, expect, it, vi } from "vitest";
import type { HerdrClientPort } from "../adapters/herdr-types.ts";
import type { LocalProcessProbe } from "../adapters/process-tree.ts";
import { PerMachineSerialQueue } from "../adapters/remote-file-slice-reader.ts";
import { createSessionLocator } from "../adapters/session-locator.ts";
import {
  bootWithBoardClock,
  bootWithDistCleanup,
  createScopedBoardContexts,
  getSharedBoardBrowser,
  mintBoardPairingCode,
  resolvePrebuiltBoardDist,
  type ScopedBoardContexts,
} from "../board-browser-test-fixture.ts";
import { FakeU5Core, U5_DESKTOP, openAgentConversation } from "../board-conversation-u5-test-fixture.ts";
import { startServer, type RunningServer } from "../index.ts";
import { FakeHost } from "./session-locate-cache-host-test-fixture.ts";

const AGENT_FRESH = "m1:t1";
const AGENT_UNLOCATED = "m1:t2";
const PID_FRESH = 18_000;
const PID_UNLOCATED = 18_001;
const MISSING_CONVERSATION_NOTICE_RE =
  /找不到.*对话|找不到.*记录|无法找到.*对话|对话记录.*找不到|Could not find.*conversation/iu;

interface EmptyStateBoardSuite {
  readonly rootDir: string;
  readonly core: FakeU5Core;
  readonly server: RunningServer;
  readonly contexts: ScopedBoardContexts<BrowserContext>;
}

let suite: EmptyStateBoardSuite | null = null;
let cachedFreshText: string | null = null;

function makeUnusedHerdrClient(): HerdrClientPort {
  return {
    start: vi.fn(),
    listTerminals: vi.fn(),
    listMachines: vi.fn(),
    execOnMachine: vi.fn(),
    isConnected: () => true,
    close: vi.fn(),
  };
}

async function bootEmptyStateSuite(): Promise<EmptyStateBoardSuite> {
  const rootDir = realpathSync(mkdtempSync(join(tmpdir(), "orca-claude-empty-states-")));
  const claudeHomeDir = join(rootDir, "claude-home");
  const projectDir = join(rootDir, "demo");
  const core = await FakeU5Core.start(
    [
      { address: "t1", name: "claude-fresh", project: "demo", state: "idle" },
      { address: "t2", name: "claude-unlocated", project: "demo", state: "idle" },
    ],
    rootDir,
  );

  const host = new FakeHost();
  host.addProcess({ pid: PID_FRESH, ppid: 1, comm: "claude", argv: ["claude"] });
  host.addProcess({ pid: PID_UNLOCATED, ppid: 1, comm: "claude", argv: ["claude"] });
  host.writeFile(
    join(claudeHomeDir, "sessions", `${String(PID_FRESH)}.json`),
    JSON.stringify({ sessionId: "sess-fresh-no-turns", pid: PID_FRESH, cwd: projectDir }),
  );

  const localProbe: LocalProcessProbe = {
    ...host.createProbe(),
    inspectLocalProcess: (pid) => host.inspectProcess(pid),
  };
  const sessionLocator = createSessionLocator({
    herdrClient: makeUnusedHerdrClient(),
    remoteQueue: new PerMachineSerialQueue(),
    remoteExecTimeoutSeconds: 5,
    claudeHomeDir,
    localProbe,
  });

  const env = {
    ORCA_HOME: join(rootDir, "orca-home"),
    ORCA_PORT: "0",
    ORCA_HC_BIN: core.relayIn(rootDir),
    HC_SESSION: "isolated-claude-empty-states-e2e",
    XDG_RUNTIME_DIR: join(rootDir, "xdg-rt"),
    XDG_DATA_HOME: join(rootDir, "xdg-data"),
  };
  const server = await bootWithDistCleanup(await resolvePrebuiltBoardDist(), (boardDistDir) =>
    bootWithBoardClock((now) => startServer({ boardDistDir, configOptions: { env }, sessionLocator, claudeHomeDir, now })),
  );
  const contexts = createScopedBoardContexts(await getSharedBoardBrowser());
  return { rootDir, core, server, contexts };
}

async function readSettledEmptyStateText(page: Page): Promise<string> {
  const view = page.getByTestId("conversation-view");
  await expect
    .poll(
      async () => {
        if ((await view.getByTestId("conversation-loading").count()) > 0) return "";
        const emptyNode = view.getByTestId("conversation-empty");
        if ((await emptyNode.count()) > 0) return (await emptyNode.first().innerText()).trim();
        const scrollNode = view.getByTestId("conversation-scroll");
        if ((await scrollNode.count()) > 0) return (await scrollNode.first().innerText()).trim();
        return "";
      },
      { timeout: 8_000 },
    )
    .not.toBe("");
  const emptyNode = view.getByTestId("conversation-empty");
  if ((await emptyNode.count()) > 0) return (await emptyNode.first().innerText()).trim();
  return (await view.getByTestId("conversation-scroll").first().innerText()).trim();
}

async function openAndReadAgentEmptyState(activeSuite: EmptyStateBoardSuite, agentId: string): Promise<string> {
  const context = await activeSuite.contexts.newContext({ viewport: { ...U5_DESKTOP }, locale: "zh-CN" });
  try {
    const page = await context.newPage();
    const code = await mintBoardPairingCode(activeSuite.server);
    await page.goto(`${activeSuite.server.baseUrl}/#code=${encodeURIComponent(code)}`);
    await page
      .locator('[data-testid="project-list"], [data-testid="sidebar-project-list"]')
      .filter({ visible: true })
      .first()
      .waitFor({ state: "visible", timeout: 8_000 });
    await openAgentConversation(page, agentId);
    return await readSettledEmptyStateText(page);
  } finally {
    await context.close();
  }
}

function requireSuite(): EmptyStateBoardSuite {
  if (suite === null) throw new Error("EmptyStateBoardSuite was not initialized");
  return suite;
}

beforeAll(async () => {
  suite = await bootEmptyStateSuite();
});

afterAll(async () => {
  const current = suite;
  suite = null;
  if (current === null) return;
  await current.contexts.closeAll();
  await current.server.stop();
  await current.core.close();
  rmSync(current.rootDir, { recursive: true, force: true });
});

it("终端 A（会话登记存在但对话文件尚未生成）：显示刚启动还没说过话的空状态提示", async () => {
  const textA = await openAndReadAgentEmptyState(requireSuite(), AGENT_FRESH);
  cachedFreshText = textA;
  expect(textA).toContain("暂无对话内容");
  expect(textA).not.toContain("刚启动还没说过话");
});

it("终端 B（活着的 Claude 进程在跑但找不到会话登记）：与刚启动未发话明显区分且照实提示找不到对话", async () => {
  const activeSuite = requireSuite();
  const textA = cachedFreshText ?? (await openAndReadAgentEmptyState(activeSuite, AGENT_FRESH));
  const textB = await openAndReadAgentEmptyState(activeSuite, AGENT_UNLOCATED);

  expect(textB).not.toBe(textA);
  expect(textB).not.toContain("刚启动还没说过话");
  expect(textB).toMatch(MISSING_CONVERSATION_NOTICE_RE);
});
