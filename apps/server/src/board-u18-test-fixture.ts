import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import {
  ListQuestionsOutputSchema,
  parseJson,
  type ListQuestionsOutput,
} from "@orca-board/contract";
import type { Browser, Page } from "playwright-core";
import { z } from "zod";
import type { HerdrStatus } from "./adapters/herdr-types.ts";
import { expandCollapsedProjects } from "./board-browser-test-fixture.ts";
import {
  freshLoginUrl,
  startBoardServer,
  withServerAndBrowser,
} from "./board-composer-slash-picker-test-fixture.ts";
import { startOfflineProxy, type OfflineProxy } from "./board-offline-proxy-test-fixture.ts";
import type { RunningServer } from "./index.ts";
import {
  startFakeHerdrServer,
  type FakeHerdrMachineSpec,
  type FakeHerdrServerHandle,
  type FakeHerdrTerminalSpec,
} from "./testing/fake-herdr-server.ts";

export interface U18Viewport {
  readonly width: number;
  readonly height: number;
}

export interface U18AgentSpec {
  readonly id: string;
  readonly address: string;
  readonly name: string;
  readonly machineCode: "m1" | "m2" | "m3";
  readonly reason?: string;
}

export const U18_MOBILE: U18Viewport = { width: 390, height: 844 };
export const U18_DESKTOP: U18Viewport = { width: 1280, height: 800 };
export const U18_SAFE_TOP_PX = 59;
export const U18_SAFE_BOTTOM_PX = 34;
export const U18_KEYBOARD_HEIGHT = 520;
const U18_CURRENT_REPLY = "U18_CURRENT_REPLY_READY";
export const U18_OLD_SESSION_REPLY = "U18_OLD_SESSION_1_REPLY";
export const U18_MACHINE_LOGIN_REASON = "Machine SSO session expired on box2";

export const U18_AGENTS = {
  idle: { id: "m1:t1", address: "t1", name: "u18-idle", machineCode: "m1" },
  loginQuestion: {
    id: "m1:t2", address: "t2", name: "u18-login-q", machineCode: "m1",
    reason: "Token expired on office-mac",
  },
  loginSelf: {
    id: "m1:t3", address: "t3", name: "u18-login-self", machineCode: "m1",
    reason: "OAuth refresh failed in CLI",
  },
  errored: { id: "m1:t4", address: "t4", name: "u18-error", machineCode: "m1" },
  unreported: { id: "m1:t5", address: "t5", name: "u18-unreported", machineCode: "m1" },
  remoteIdle: { id: "m2:t1", address: "box2/t1", name: "u18-remote-idle", machineCode: "m2" },
  remoteWorking: { id: "m2:t2", address: "box2/t2", name: "u18-remote-work", machineCode: "m2" },
  offlinePlain: { id: "m3:t1", address: "box3/t1", name: "u18-offline-plain", machineCode: "m3" },
  offlineApproval: { id: "m3:t2", address: "box3/t2", name: "u18-offline-approval", machineCode: "m3" },
  offlineAsk: { id: "m3:t3", address: "box3/t3", name: "u18-offline-ask", machineCode: "m3" },
} as const satisfies Record<string, U18AgentSpec>;

const SESSION_ID = "sess-u18-654";
const OLD_SESSION_ID = "sess-u18-old-1";
const BORN_MS = Date.parse("2026-12-18T08:00:00.000Z");

const U18_MACHINES: readonly FakeHerdrMachineSpec[] = [
  { name: "box2", id: "box2-core-id", session: "box2-sess", state: "connected" },
  { name: "box3", id: "box3-core-id", session: "box3-sess", state: "unreachable" },
];

interface OpenPageOptions {
  readonly viewport: U18Viewport;
  readonly locale?: "zh-CN" | "en";
  readonly useClock?: boolean;
  readonly mockPreviousSessions?: boolean;
}

export interface U18BoardEnv {
  readonly proxy: OfflineProxy;
  readonly openPage: (options: OpenPageOptions) => Promise<Page>;
  readonly agentMachineDisplayName: (agentId: string) => string;
}

function makeU18Spec(
  workDir: string,
  spec: U18AgentSpec,
  idx: number,
  status: HerdrStatus | null,
): FakeHerdrTerminalSpec {
  const reported = status !== null;
  return {
    address: spec.address,
    name: spec.name,
    argv: ["claude"],
    cwd: workDir,
    pid: process.pid,
    createdMs: BORN_MS + idx * 1_000,
    statusMs: reported ? BORN_MS + idx * 1_000 + 2_000 : null,
    turn: reported ? 1 : 0,
    reported,
    status,
    foreground: { pid: process.pid, name: "claude", argv: ["claude"], cwd: workDir },
    screen: "U18_TERMINAL_READY_SCREEN",
  };
}

function buildTerminals(workDir: string): readonly FakeHerdrTerminalSpec[] {
  return [
    makeU18Spec(workDir, U18_AGENTS.idle, 0, { state: "idle", app: "claude-code" }),
    makeU18Spec(workDir, U18_AGENTS.loginQuestion, 1, { state: "blocked", kind: "auth", app: "claude-code", msg: U18_AGENTS.loginQuestion.reason }),
    makeU18Spec(workDir, U18_AGENTS.loginSelf, 2, { state: "blocked", kind: "auth", app: "claude-code", msg: U18_AGENTS.loginSelf.reason }),
    makeU18Spec(workDir, U18_AGENTS.errored, 3, { state: "error", app: "claude-code" }),
    makeU18Spec(workDir, U18_AGENTS.unreported, 4, null),
    makeU18Spec(workDir, U18_AGENTS.remoteIdle, 5, { state: "idle", app: "claude-code" }),
    makeU18Spec(workDir, U18_AGENTS.remoteWorking, 6, { state: "working", app: "claude-code" }),
    makeU18Spec(workDir, U18_AGENTS.offlinePlain, 7, { state: "working", app: "claude-code" }),
    makeU18Spec(workDir, U18_AGENTS.offlineApproval, 8, { state: "working", app: "claude-code" }),
    makeU18Spec(workDir, U18_AGENTS.offlineAsk, 9, { state: "working", app: "claude-code" }),
  ];
}

async function installPreviousSessionsMock(page: Page): Promise<void> {
  const SnapSchema = z.record(z.string(), z.unknown());
  let latest: z.infer<typeof SnapSchema> | null = null;
  const agentPath = `/api/agents/${U18_AGENTS.idle.id}/conversation`;
  await page.route((url) => decodeURIComponent(url.pathname) === agentPath, async (route) => {
    const sid = new URL(route.request().url()).searchParams.get("sessionId");
    if (sid === OLD_SESSION_ID && latest !== null) {
      await route.fulfill({
        status: 200,
        contentType: "application/json",
        body: JSON.stringify({
          ...latest,
          sessionId: OLD_SESSION_ID,
          isCurrentSession: false,
          hasPreviousSessions: true,
          olderCursor: null,
          hasMoreOlder: false,
          blocks: [{
            kind: "assistant_reply", id: "blk-u18-old-1", sessionId: OLD_SESSION_ID,
            timestamp: "2026-12-17T09:16:00.000Z", text: U18_OLD_SESSION_REPLY,
            isError: false, truncated: false, outputId: null,
          }],
        }),
      });
      return;
    }
    const resp = await route.fetch();
    const json = parseJson(await resp.text(), SnapSchema);
    latest = json;
    await route.fulfill({ status: resp.status(), headers: resp.headers(), body: JSON.stringify(json) });
  });
  await page.route((url) => decodeURIComponent(url.pathname) === `${agentPath}/sessions`, (route) => route.fulfill({
    status: 200,
    contentType: "application/json",
    body: JSON.stringify({
      agentId: U18_AGENTS.idle.id,
      serverTime: "2026-12-18T10:00:00.000Z",
      currentSessionId: SESSION_ID,
      sessions: [
        {
          sessionId: OLD_SESSION_ID, order: 1, startedAt: "2026-12-17T09:15:00.000Z",
          lastActivityAt: "2026-12-17T09:30:00.000Z", title: "Previous audit session", isCurrent: false,
        },
        {
          sessionId: SESSION_ID, order: 2, startedAt: "2026-12-18T08:00:00.000Z",
          lastActivityAt: "2026-12-18T08:15:00.000Z", title: "Current active session", isCurrent: true,
        },
      ],
    }),
  }));
}

async function openU18PairedPage(
  browser: Browser,
  server: RunningServer,
  proxy: OfflineProxy,
  options: OpenPageOptions,
): Promise<Page> {
  const ctx = await browser.newContext({
    viewport: { ...options.viewport },
    locale: options.locale ?? "zh-CN",
    timezoneId: "UTC",
  });
  const page = await ctx.newPage();
  page.setDefaultTimeout(7_000);
  if (options.useClock === true) await page.clock.install();
  if (options.mockPreviousSessions === true) await installPreviousSessionsMock(page);
  const login = new URL(await freshLoginUrl(server));
  await page.goto(`${proxy.baseUrl}/${login.hash}`);
  await page.locator('[data-testid="project-list"], [data-testid="sidebar-project-list"]')
    .filter({ visible: true }).first().waitFor({ state: "visible", timeout: 8_000 });
  await expandCollapsedProjects(page);
  return page;
}

export async function withU18Board(run: (env: U18BoardEnv) => Promise<void>): Promise<void> {
  const holder: { handle: FakeHerdrServerHandle | null } = { handle: null };
  const boot = async (rootDir: string): Promise<RunningServer> => {
    const workDir = join(rootDir, "u18-repo");
    mkdirSync(workDir, { recursive: true });
    const fakeHerdr = await startFakeHerdrServer({
      coreInfo: { id: "u18-core", name: "office-mac" },
      machines: U18_MACHINES,
      terminals: buildTerminals(workDir),
    });
    holder.handle = fakeHerdr;
    const convFile = join(rootDir, `${SESSION_ID}.jsonl`);
    writeFileSync(convFile, [
      { type: "user", timestamp: "2026-12-18T08:05:01.000Z", message: { content: "U18_OWNER_PROMPT_LINE" } },
      { type: "assistant", timestamp: "2026-12-18T08:05:02.000Z", message: { content: [{ type: "text", text: U18_CURRENT_REPLY }] } },
    ].map((line) => `${JSON.stringify(line)}\n`).join(""), "utf8");
    return startBoardServer(rootDir, { hcBin: fakeHerdr.hcBin, convFile, sessionId: SESSION_ID, hcSession: "isolated-u18-654" });
  };
  try {
    await withServerAndBrowser("orca-board-u18-654-", boot, async (server, browser) => {
      const proxy = await startOfflineProxy(server.baseUrl);
      try {
        const agentMachineDisplayName = (agentId: string): string => {
          const snapshot = server.boardService.listAgents({ kind: "owner" });
          for (const project of snapshot.projects) {
            const found = project.agents.find((a) => a.id === agentId);
            if (found !== undefined) return found.machineLabel ?? found.machineCode;
          }
          throw new Error(`agent not found in boardService: ${agentId}`);
        };
        await run({
          proxy,
          openPage: (opts) => openU18PairedPage(browser, server, proxy, opts),
          agentMachineDisplayName,
        });
      } finally {
        await proxy.close();
      }
    });
  } finally {
    if (holder.handle !== null) await holder.handle.close();
  }
}

export async function openU18Agent(page: Page, agent: U18AgentSpec): Promise<void> {
  const list = page.locator('[data-testid="project-list"], [data-testid="sidebar-project-list"]').filter({ visible: true }).first();
  if ((await list.count()) === 0) {
    await page.getByTestId("mobile-drawer-trigger").filter({ visible: true }).first().click();
    const drawer = page.locator('[role="dialog"]').filter({ visible: true }).first();
    await drawer.waitFor({ state: "visible", timeout: 5_000 });
    await expandCollapsedProjects(drawer);
    await drawer.getByTestId(`agent-open-${agent.id}`).first().click();
    await drawer.waitFor({ state: "hidden", timeout: 5_000 });
  } else {
    await expandCollapsedProjects(list);
    await list.getByTestId(`agent-open-${agent.id}`).first().click();
  }
  const view = page.getByTestId("conversation-view");
  await view.getByRole("heading", { name: agent.name, exact: true }).waitFor({ state: "visible", timeout: 7_000 });
}

export async function routeU18QuestionsAndReload(
  page: Page,
  transform: (base: ListQuestionsOutput) => ListQuestionsOutput,
): Promise<void> {
  await page.unroute((url) => url.pathname === "/api/questions");
  await page.route((url) => url.pathname === "/api/questions", async (route) => {
    if (route.request().method() !== "GET") {
      await route.continue();
      return;
    }
    const upstream = await route.fetch();
    const parsed = ListQuestionsOutputSchema.parse(await upstream.json());
    await route.fulfill({
      status: 200,
      contentType: "application/json",
      body: JSON.stringify(transform(parsed)),
    });
  });
  await Promise.all([
    page.waitForResponse((res) => new URL(res.url()).pathname === "/api/questions" && res.ok()),
    page.reload(),
  ]);
  await page.locator('[data-testid="project-list"], [data-testid="sidebar-project-list"]')
    .filter({ visible: true }).first().waitFor({ state: "visible", timeout: 8_000 });
  await expandCollapsedProjects(page);
}
