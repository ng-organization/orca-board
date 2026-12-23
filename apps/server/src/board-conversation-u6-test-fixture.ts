import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { ConversationSessionIdSchema } from "@orca-board/contract";
import type { BrowserContext, Page } from "playwright-core";
import { z } from "zod";
import type { LocatedSession, SessionLocatorPort } from "./adapters/conversation-types.ts";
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
import { settleFrames } from "./board-composer-test-fixture.ts";
import { expandAllIn } from "./board-conversation-u5-test-fixture.ts";
import type { U6Record } from "./board-conversation-u6-records-test-fixture.ts";
import { startServer, type RunningServer } from "./index.ts";
import {
  startFakeHerdrServer,
  type FakeHerdrServerHandle,
  type FakeHerdrTerminalSpec,
} from "./testing/fake-herdr-server.ts";

type U6HcState = "working" | "done" | "idle";

export interface U6TerminalSpec {
  readonly address: string;
  readonly name: string;
  readonly project: string;
  readonly state: U6HcState;
  readonly statusMs?: number;
  /** 说过几轮话，不写是 1；真没说过话的写 0。 */
  readonly turn?: number;
  readonly activityMsg?: string;
  readonly records?: readonly U6Record[];
}

interface U6Viewport {
  readonly width: number;
  readonly height: number;
}

export const U6_MOBILE: U6Viewport = { width: 390, height: 844 };
export const U6_DESKTOP: U6Viewport = { width: 1280, height: 800 };

const BASE_MS = Date.parse("2026-12-10T09:00:00.000Z");
const ToggleBetweenSchema = z.array(z.object({ idx: z.number(), text: z.string(), expanded: z.string(), height: z.number() }));

function buildU6Status(state: U6HcState, activityMsg: string | undefined): HerdrStatus {
  return activityMsg === undefined
    ? { state, app: "claude-code" }
    : { state, app: "claude-code", msg: activityMsg };
}

function toU6TerminalSpec(spec: U6TerminalSpec, idx: number, rootDir: string): FakeHerdrTerminalSpec {
  const cwd = join(rootDir, spec.project);
  mkdirSync(cwd, { recursive: true });
  const born = BASE_MS + idx * 1_000;
  const pid = 19_000 + idx;
  return {
    address: spec.address,
    name: spec.name,
    cwd,
    argv: ["claude"],
    pid,
    createdMs: born,
    turn: spec.turn ?? 1,
    reported: true,
    status: buildU6Status(spec.state, spec.activityMsg),
    statusMs: spec.statusMs ?? born + 30_000,
    screen: "U6_SCREEN",
    foreground: { pid, name: "claude", argv: ["claude"], cwd },
  };
}

class FakeU6Core {
  private readonly handle: FakeHerdrServerHandle;
  private readonly pids: ReadonlyMap<string, number>;

  private constructor(handle: FakeHerdrServerHandle, pids: ReadonlyMap<string, number>) {
    this.handle = handle;
    this.pids = pids;
  }

  static async start(specs: readonly U6TerminalSpec[], rootDir: string): Promise<FakeU6Core> {
    for (const project of new Set(specs.map((s) => s.project))) {
      const dir = join(rootDir, project);
      mkdirSync(dir, { recursive: true });
      execFileSync("git", ["init", "-q", dir], { stdio: "ignore" });
    }
    const pids = new Map(specs.map((spec, idx) => [spec.address, 19_000 + idx] as const));
    const handle = await startFakeHerdrServer({
      coreInfo: { id: "u6-core", name: "u6-host" },
      terminals: specs.map((spec, idx) => toU6TerminalSpec(spec, idx, rootDir)),
    });
    return new FakeU6Core(handle, pids);
  }

  pidOf(address: string): number {
    const pid = this.pids.get(address);
    if (pid === undefined) throw new Error(`unknown terminal ${address}`);
    return pid;
  }

  relayIn(dir: string): string {
    return this.handle.writeRelayIn(dir, "fake-hc-u6-relay");
  }

  setStatus(address: string, state: U6HcState, activityMsg?: string): void {
    this.pidOf(address);
    const statusMs = Date.now();
    const status = buildU6Status(state, activityMsg);
    this.handle.patchTerminal(address, { status, reported: true, statusMs });
    this.handle.emitEvent({ type: "status", terminal: address, data: { status, reported: true, status_ms: statusMs } });
  }

  close(): Promise<void> {
    return this.handle.close();
  }
}

function buildLocator(specs: readonly U6TerminalSpec[], core: FakeU6Core, rootDir: string): SessionLocatorPort {
  const sessionsByPid = new Map<number, LocatedSession>();
  for (const spec of specs) {
    if (spec.records === undefined) continue;
    const sessionId = ConversationSessionIdSchema.parse(`sess-u6-${spec.address}`);
    const filePath = join(rootDir, `${sessionId}.jsonl`);
    writeFileSync(filePath, `${spec.records.map((r) => JSON.stringify(r)).join("\n")}\n`, "utf8");
    sessionsByPid.set(core.pidOf(spec.address), {
      provider: "claude_code",
      sessionId,
      filePath,
      fullFilePath: null,
      fileExists: true,
    });
  }
  return {
    locate: ({ rootPid }) => {
      const session = rootPid === null ? undefined : sessionsByPid.get(rootPid);
      return Promise.resolve(session === undefined ? { kind: "empty" } : { kind: "located", session });
    },
  };
}

async function openPairedU6Page(
  contexts: ScopedBoardContexts<BrowserContext>,
  server: RunningServer,
  viewport: U6Viewport,
): Promise<Page> {
  const context = await contexts.newContext({ viewport: { ...viewport }, locale: "zh-CN" });
  const page = await context.newPage();
  const code = await mintBoardPairingCode(server);
  await page.goto(`${server.baseUrl}/#code=${encodeURIComponent(code)}`);
  await page.locator('[data-testid="project-list"], [data-testid="sidebar-project-list"]').filter({ visible: true }).first().waitFor({ state: "visible", timeout: 8_000 });
  await page.mouse.move(viewport.width - 1, viewport.height - 1);
  return page;
}

export async function withU6Board(
  options: { readonly terminals: readonly U6TerminalSpec[] },
  run: (env: { readonly core: FakeU6Core; readonly openPage: (viewport: U6Viewport) => Promise<Page> }) => Promise<void>,
): Promise<void> {
  const rootDir = realpathSync(mkdtempSync(join(tmpdir(), "orca-u6-643-")));
  const core = await FakeU6Core.start(options.terminals, rootDir);
  const sessionLocator = buildLocator(options.terminals, core, rootDir);
  let server: RunningServer | null = null;
  let contexts: ScopedBoardContexts<BrowserContext> | null = null;
  try {
    const env = { ORCA_HOME: join(rootDir, "orca-home"), ORCA_PORT: "0", ORCA_HC_BIN: core.relayIn(rootDir), HC_SESSION: "isolated-u6-643-e2e", XDG_RUNTIME_DIR: join(rootDir, "xdg-rt"), XDG_DATA_HOME: join(rootDir, "xdg-data") };
    server = await bootWithDistCleanup(await resolvePrebuiltBoardDist(), (boardDistDir) =>
      bootWithBoardClock((now) => startServer({ boardDistDir, configOptions: { env }, sessionLocator, now })));
    contexts = createScopedBoardContexts(await getSharedBoardBrowser());
    const [liveServer, liveContexts] = [server, contexts];
    await run({ core, openPage: (viewport) => openPairedU6Page(liveContexts, liveServer, viewport) });
  } finally {
    await contexts?.closeAll();
    await server?.stop();
    await core.close();
    rmSync(rootDir, { recursive: true, force: true });
  }
}

export async function openU6Conversation(page: Page, agentId: string): Promise<void> {
  const list = page.locator('[data-testid="sidebar-project-list"], [data-testid="project-list"]').filter({ visible: true }).first();
  if ((await list.count()) === 0) {
    await page.getByTestId("mobile-drawer-trigger").filter({ visible: true }).click({ timeout: 4_000 });
    const dialog = page.locator('[role="dialog"]').filter({ visible: true }).first();
    await dialog.waitFor({ state: "visible", timeout: 4_000 });
    await expandAllIn(dialog);
    await dialog.getByTestId(`agent-open-${agentId}`).first().click({ timeout: 4_000 });
    await dialog.waitFor({ state: "hidden", timeout: 4_000 });
  } else {
    await expandAllIn(list);
    await list.getByTestId(`agent-open-${agentId}`).first().click({ timeout: 4_000 });
  }
  await page.getByTestId("conversation-view").waitFor({ state: "visible", timeout: 5_000 });
}

export async function listTogglesBetween(page: Page, startMarker: string, endMarker: string): Promise<z.infer<typeof ToggleBetweenSchema>> {
  await settleFrames(page);
  const raw: unknown = await page.evaluate(`((a, b) => {
    const view = document.querySelector('[data-testid="conversation-view"]');
    if (view === null) throw new Error("missing conversation-view");
    const visible = (el) => { const r = el.getBoundingClientRect(); return r.width > 0 && r.height > 0 && getComputedStyle(el).visibility !== "hidden"; };
    const findNode = (needle) => {
      const w = document.createTreeWalker(view, NodeFilter.SHOW_TEXT);
      for (let n = w.nextNode(); n !== null; n = w.nextNode()) if (n.data.includes(needle) && n.parentElement !== null) return n.parentElement;
      throw new Error("missing marker: " + needle);
    };
    const [elA, elB] = [findNode(a), findNode(b)];
    const all = [...view.querySelectorAll('button[aria-expanded], [role="button"][aria-expanded]')];
    const out = [];
    all.forEach((btn, idx) => {
      if (!visible(btn) || btn.closest("header") !== null) return;
      const afterA = (elA.compareDocumentPosition(btn) & Node.DOCUMENT_POSITION_FOLLOWING) !== 0;
      const beforeB = (btn.compareDocumentPosition(elB) & Node.DOCUMENT_POSITION_FOLLOWING) !== 0;
      if (afterA && beforeB) out.push({ idx, text: (btn.textContent ?? "").replace(/\\s+/g, " ").trim(), expanded: btn.getAttribute("aria-expanded") ?? "", height: btn.getBoundingClientRect().height });
    });
    return out;
  })(${JSON.stringify(startMarker)}, ${JSON.stringify(endMarker)})`);
  return ToggleBetweenSchema.parse(raw);
}
