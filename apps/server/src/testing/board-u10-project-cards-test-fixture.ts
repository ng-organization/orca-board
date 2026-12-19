import { mkdtempSync, realpathSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { Page } from "playwright-core";
import { z } from "zod";
import type { HerdrStatus } from "../adapters/herdr-types.ts";
import { bootWithBoardClock } from "../board-browser-test-fixture.ts";
import { settleFrames } from "../board-composer-test-fixture.ts";
import { startServer, type RunningServer, type SessionLocatorPort } from "../index.ts";
import { folderIn } from "./board-rename-test-fixture.ts";
import {
  startFakeHerdrServer,
  type FakeHerdrServerHandle,
  type FakeHerdrServerOptions,
  type FakeHerdrTerminalSpec,
} from "./fake-herdr-server.ts";
import { withBoardTools } from "./project-other-group-board-test-fixture.ts";
import { makeRepo } from "./project-other-group-test-fixture.ts";

// Browser e2e fixture for #647 (U10 home project cards, pin ordering, default collapse,
// typography/styling, activity line, work-group indentation, plain terminals, empty state, and viewports).

export const PIN_LABEL_KEY = "orca.pinned";
export const DESKTOP_VIEWPORT = { width: 1280, height: 800 } as const;
const MOBILE_VIEWPORT = { width: 390, height: 844 } as const;

type U10AiStatus = "idle" | "working" | "blocked" | "done" | "error" | "unreported";
type U10BlockedKind = "permission" | "question" | "login";

export interface U10TerminalSpec {
  readonly address: string;
  readonly name: string;
  readonly project: string;
  readonly program?: "claude" | "shell";
  readonly status?: U10AiStatus;
  readonly blockedKind?: U10BlockedKind;
  readonly activity?: string;
  readonly parent?: string | null;
  readonly labels?: Readonly<Record<string, string>>;
}

interface HeldStatus {
  blockedKind: U10BlockedKind;
  activity: string | undefined;
}

const BORN_BASE_MS = Date.parse("2026-12-16T08:00:00.000Z");
const FAST_TOML = "[herdr]\nreconnect_initial_ms = 50\nreconnect_max_ms = 200\nmachine_poll_interval_ms = 200\n";
const NO_SESSION: SessionLocatorPort = { locate: () => Promise.resolve({ kind: "empty" }) };

function buildHerdrStatus(
  status: U10AiStatus,
  blockedKind: U10BlockedKind,
  activity: string | undefined,
): HerdrStatus | null {
  if (status === "unreported") return null;
  return {
    state: status,
    app: "claude-code",
    ...(status === "blocked" ? { kind: blockedKind } : {}),
    ...(activity !== undefined ? { msg: activity } : {}),
  };
}

function toU10Spec(
  spec: U10TerminalSpec,
  index: number,
  projectDirs: ReadonlyMap<string, string>,
): FakeHerdrTerminalSpec {
  const cwd = projectDirs.get(spec.project);
  if (cwd === undefined) throw new Error(`missing repo dir for project ${spec.project}`);
  const bornMs = BORN_BASE_MS + index * 1_000;
  const isShell = spec.program === "shell";
  const command = isShell ? "zsh" : "claude";
  const aiStatus = spec.status ?? "idle";
  const herdrStatus = isShell ? null : buildHerdrStatus(aiStatus, spec.blockedKind ?? "permission", spec.activity);
  const reported = !isShell && aiStatus !== "unreported";
  return {
    address: spec.address,
    name: spec.name,
    parent: spec.parent ?? null,
    cwd,
    argv: [command],
    createdMs: bornMs,
    pid: 7_100 + index,
    turn: isShell ? 0 : 1,
    reported,
    status: herdrStatus,
    statusMs: reported ? bornMs + 30_000 : null,
    foreground: { pid: 7_500 + index, name: command, argv: [command], cwd },
    screen: "U10_SCREEN",
    ...(spec.labels !== undefined ? { labels: spec.labels } : {}),
  };
}

class FakeU10Core {
  private readonly handle: FakeHerdrServerHandle;
  private readonly held = new Map<string, HeldStatus>();

  private constructor(handle: FakeHerdrServerHandle, specs: readonly U10TerminalSpec[]) {
    this.handle = handle;
    for (const spec of specs) {
      this.held.set(spec.address, {
        blockedKind: spec.blockedKind ?? "permission",
        activity: spec.activity,
      });
    }
  }

  static async start(specs: readonly U10TerminalSpec[], projectDirs: ReadonlyMap<string, string>): Promise<FakeU10Core> {
    const serverOptions: FakeHerdrServerOptions = {
      coreInfo: { id: "u10-core-id", name: "u10-core" },
      defaultExecExitCode: 128,
      terminals: specs.map((spec, index) => toU10Spec(spec, index, projectDirs)),
    };
    const handle = await startFakeHerdrServer(serverOptions);
    return new FakeU10Core(handle, specs);
  }

  relayIn(dir: string): string {
    return this.handle.writeRelayIn(dir, "hc-u10-relay");
  }

  setStatus(
    address: string,
    status: U10AiStatus,
    options?: { readonly blockedKind?: U10BlockedKind; readonly activity?: string },
  ): void {
    const meta = this.held.get(address);
    if (meta === undefined) throw new Error(`unknown terminal ${address}`);
    if (options?.blockedKind !== undefined) meta.blockedKind = options.blockedKind;
    if (options?.activity !== undefined) meta.activity = options.activity;
    const statusMs = Date.now();
    const herdrStatus = buildHerdrStatus(status, meta.blockedKind, meta.activity);
    const reported = status !== "unreported";
    this.handle.patchTerminal(address, {
      reported,
      status: herdrStatus,
      statusMs: reported ? statusMs : null,
    });
    this.handle.emitEvent({
      type: "status",
      terminal: address,
      data: reported
        ? { reported: true, status: herdrStatus, status_ms: statusMs }
        : { reported: false, status: null, status_ms: null },
    });
  }

  close(): Promise<void> {
    return this.handle.close();
  }
}

export interface U10BoardEnv {
  readonly core: FakeU10Core;
  readonly server: RunningServer;
  readonly openDesktop: (locale?: string) => Promise<Page>;
  readonly openMobile: (locale?: string) => Promise<Page>;
}

export async function withU10Board(specs: readonly U10TerminalSpec[], body: (env: U10BoardEnv) => Promise<void>): Promise<void> {
  await withBoardTools(async (tools) => {
    const root = realpathSync(mkdtempSync(join(tmpdir(), "orca-u10-cards-")));
    const projectDirs = new Map<string, string>();
    for (const project of new Set(specs.map((spec) => spec.project))) {
      projectDirs.set(project, makeRepo(join(root, project), null));
    }
    const core = await FakeU10Core.start(specs, projectDirs);
    let server: RunningServer | null = null;
    try {
      const env = {
        ORCA_HOME: join(root, "orca-home"), ORCA_PORT: "0", ORCA_HC_BIN: core.relayIn(root), HC_SESSION: "orca-u10-test",
        XDG_RUNTIME_DIR: join(root, "xdg-run"), XDG_DATA_HOME: join(root, "xdg-data"), XDG_CONFIG_HOME: join(root, "xdg-config"),
      };
      server = await bootWithBoardClock((now) =>
        startServer({
          boardDistDir: tools.distDir, sessionLocator: NO_SESSION, now,
          configOptions: { env, homeDir: folderIn(root, "home"), readFileText: () => FAST_TOML },
        }),
      );
      const liveServer = server;
      await body({
        core, server: liveServer,
        openDesktop: (locale = "zh-CN") => tools.openBoard(liveServer, locale, { viewport: DESKTOP_VIEWPORT, waitForProjectList: false }),
        openMobile: (locale = "zh-CN") => tools.openBoard(liveServer, locale, { viewport: MOBILE_VIEWPORT, hasTouch: true, waitForProjectList: false }),
      });
    } finally {
      if (server !== null) await server.stop();
      await core.close();
      rmSync(root, { recursive: true, force: true });
    }
  });
}

export async function waitForBoardReady(page: Page): Promise<void> {
  await page
    .locator('[data-testid="project-list"], [data-testid="sidebar-project-list"], [data-testid="board-empty"]')
    .filter({ visible: true }).first().waitFor({ state: "visible", timeout: 8_000 });
}

export async function parkMouse(page: Page, viewport: { readonly width: number; readonly height: number }): Promise<void> {
  await page.mouse.move(viewport.width - 1, viewport.height - 1);
  await settleFrames(page);
}

export { setSafeAreaInsets } from "../board-u15-test-fixture.ts";

const ViewportMetricsSchema = z.object({ innerHeight: z.number(), scrollHeight: z.number(), scrollWidth: z.number(), clientWidth: z.number() });

export async function readViewportMetrics(page: Page): Promise<z.infer<typeof ViewportMetricsSchema>> {
  await settleFrames(page);
  return ViewportMetricsSchema.parse(
    await page.evaluate(`(() => { const d = document.documentElement; return { innerHeight: window.innerHeight, scrollHeight: d.scrollHeight, scrollWidth: d.scrollWidth, clientWidth: d.clientWidth }; })()`),
  );
}
