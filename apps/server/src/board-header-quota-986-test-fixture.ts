// #986 验收测试夹具（#972 对话额度 4/4）第二半：真后台 + 预打包看板 + 进程内假 herdr-core，共享浏览器。
// - 终端一律是没打 orca.account、没配 quota_command 的手工 Claude Code；每个终端 = 一棵真起的「sh → 假 Claude Code」两层进程树，
//   herdr-core 的 machine.exec 里只有 ps 真在本机跑。
// - 后台用真的会话定位；#1193 修好后已能读取 CLAUDE_CONFIG_DIR/sessions/<pid>.json。
//   SeatSpec986.skipSessionFile 默认 false；需要隔离对话服务 fallbackSessionId 兜底、只测 by-pid 索引的座位传 true（不写 sessions/<pid>.json）。
// - 往终端喂状态栏一律走 settings.json 里装好的真包装脚本（<ORCA_HOME>/bin/orca-claude-statusline → 真 bridge.ts）。
// - 后台的钟 = 真实时间 + 可拨偏移；open 时给 clock: true 就在页面装 Playwright 时钟；advance 把后台、这个窗口与之后喂状态栏时的
//   桥接进程（经 NODE_OPTIONS 预加载）三只钟一起往前拨。
import { execFileSync } from "node:child_process";
import { mkdirSync, rmSync } from "node:fs";
import { join } from "node:path";
import { API_PREFIX } from "@orca-board/contract";
import type { BrowserContext, Locator } from "playwright-core";
import type { HerdrTerminal } from "./adapters/herdr-types.ts";
import {
  bootWithBoardClock, bootWithDistCleanup, createScopedBoardContexts, getSharedBoardBrowser, resolvePrebuiltBoardDist, type ScopedBoardContexts,
} from "./board-browser-test-fixture.ts";
import { openAgentConversation } from "./board-conversation-u5-test-fixture.ts";
import {
  createClaudeWorld986, startFakeClaude, statusLineStdin, type ClaudeWorld986, type FakeClaude986, type RateLimits986, type StatusRun986,
} from "./board-header-quota-986-claude-test-fixture.ts";
import type { HeaderLocale, HeaderViewport } from "./board-header-model-context-943-test-fixture.ts";
import { coreOf, pairedPage, type DetailLabels, type QuotaWindow979 } from "./board-header-quota-979-test-fixture.ts";
import { apiGet, type ApiReply } from "./header-telemetry-940-test-fixture.ts";
import { startServer, type RunningServer } from "./index.ts";

export interface SeatSpec986 {
  readonly address: string;
  /** 看板上的 AI 名字（页头标题）。 */
  readonly name: string;
  /** 假 Claude 起来时的会话号。 */
  readonly sessionId: string;
  /** 不向账号目录写入 sessions/<pid>.json，用于隔离对话服务的 fallbackSessionId 兜底（默认 false）。 */
  readonly skipSessionFile?: boolean;
}

interface Seat986 {
  readonly spec: SeatSpec986;
  readonly cwd: string;
  readonly claude: FakeClaude986;
}

/** 同 #979 的窗口（page / trigger / triggerBehindSheet / sheet / press / openAgent / close），外加收起再打开详情。 */
export type Window986 = Omit<QuotaWindow979, "quotaAsks" | "cutQuota"> & {
  /** 收起再打开「模型与用量」详情（打开时看板会重拉一次对话自报额度），等那次请求回来。 */
  readonly reopenDetails: () => Promise<void>;
};

export interface QuotaWorld986 {
  readonly claude: ClaudeWorld986;
  readonly server: RunningServer;
  readonly seat: (address: string) => Seat986;
  readonly open: (vp: HeaderViewport, locale: HeaderLocale, options?: { readonly clock?: boolean }) => Promise<Window986>;
  /** 这个终端的假 Claude 照 Claude Code 的跑法喂一次状态栏（走装好的包装脚本）；command 给了就改跑它（对照原命令）。 */
  readonly feed: (address: string, sessionId: string, rates: RateLimits986, command?: string) => Promise<StatusRun986>;
  readonly stdinOf: (address: string, sessionId: string, rates: RateLimits986) => Buffer;
  readonly quota: (address: string) => Promise<ApiReply>;
  readonly advance: (win: Window986, ms: number) => Promise<void>;
  readonly close: () => Promise<void>;
}

const QUOTA_PATH_RE = new RegExp(`^${API_PREFIX}/quota/agents/[^/]+$`, "u");

function seatTerminal(seat: Seat986, createdMs: number): HerdrTerminal {
  const foreground = { pid: seat.claude.pid, name: "claude", argv: ["claude"], cwd: seat.cwd };
  return {
    address: seat.spec.address, name: seat.spec.name, parent: null, labels: {}, argv: ["claude"], cwd: seat.cwd, state: "live", created_ms: createdMs,
    title: "", turn: 1, reported: true, pid: seat.claude.terminalPid, status: { state: "idle", app: "claude-code" }, status_ms: createdMs, foreground,
  };
}

interface Live {
  readonly labels: DetailLabels;
  readonly server: RunningServer;
  readonly contexts: ScopedBoardContexts<BrowserContext>;
  readonly seats: readonly Seat986[];
}

async function openWindow(live: Live, vp: HeaderViewport, locale: HeaderLocale, clock: boolean): Promise<Window986> {
  const context = await live.contexts.newContext({ viewport: { width: vp.width, height: vp.height }, hasTouch: vp.touch, locale, timezoneId: "Asia/Shanghai" });
  context.setDefaultTimeout(6_000);
  const page = await pairedPage(live.server, context, clock);
  const header = page.getByTestId("conversation-view").locator("header").first();
  const press = (target: Locator): Promise<void> => (vp.touch ? target.tap() : target.click());
  const trigger = header.getByRole("button", { name: live.labels[locale].trigger }).first();
  const sheet = page.getByRole("dialog").filter({ hasText: live.labels[locale].title }).first();
  return {
    page, press, trigger, sheet, triggerBehindSheet: header.getByRole("button", { name: live.labels[locale].trigger, includeHidden: true }),
    openAgent: async (address) => {
      const seat = live.seats.find((s) => s.spec.address === address);
      if (seat === undefined) throw new Error(`no #986 terminal at ${address}`);
      await openAgentConversation(page, `m1:${address}`);
      await header.locator("h2").filter({ hasText: seat.spec.name }).waitFor({ state: "visible" });
      if (!vp.touch) await page.mouse.move(vp.width - 1, vp.height - 1);
    },
    reopenDetails: async () => {
      if (await sheet.isVisible()) {
        await page.keyboard.press("Escape");
        await sheet.waitFor({ state: "hidden" });
      }
      // 看板打开详情后去抖 250ms 才重拉；这里等到那次请求回来再读字，免得连着开关把去抖一直顶掉。
      const asked = page.waitForResponse((res) => QUOTA_PATH_RE.test(new URL(res.url()).pathname), { timeout: 4_000 });
      await press(trigger);
      await sheet.waitFor({ state: "visible" });
      await asked;
    },
    close: () => context.close(),
  };
}

/** 起一次隔离世界：装包装脚本、每个终端起一个假 Claude、起后台与共享浏览器；每条测试用 open 开自己的窗口。 */
export async function startQuotaWorld986(specs: readonly SeatSpec986[], labels: DetailLabels, configToml = ""): Promise<QuotaWorld986> {
  const claude = await createClaudeWorld986(configToml);
  const repo = join(claude.root, "repo-986");
  mkdirSync(repo, { recursive: true });
  execFileSync("git", ["init", "-q", repo], { stdio: "ignore" });
  const seats: Seat986[] = [];
  let skewMs = 0;
  let server: RunningServer | null = null;
  const teardown = async (): Promise<void> => {
    await server?.stop();
    for (const seat of seats) seat.claude.kill();
    rmSync(claude.root, { recursive: true, force: true });
  };
  try {
    for (const spec of specs) {
      const cwd = join(repo, spec.address);
      mkdirSync(cwd, { recursive: true });
      seats.push({ spec, cwd, claude: await startFakeClaude(claude, cwd, spec.sessionId, { skipSessionFile: spec.skipSessionFile === true }) });
    }
    const createdMs = Date.now() - 10 * 60_000;
    const env = { ORCA_HOME: claude.orcaHome, ORCA_PORT: "0" };
    server = await bootWithDistCleanup(await resolvePrebuiltBoardDist(), (boardDistDir) => bootWithBoardClock((now) => startServer({
      boardDistDir, now, herdrClient: coreOf(seats.map((seat) => seatTerminal(seat, createdMs))),
      claudeHomeDir: claude.ownerClaudeDir, configOptions: { env, homeDir: claude.home },
    }), () => new Date(Date.now() + skewMs)));
    const live: Live = { labels, server, contexts: createScopedBoardContexts(await getSharedBoardBrowser()), seats };
    return worldOf(claude, live, { skew: () => skewMs, addSkew: (ms) => { skewMs += ms; }, teardown: async () => { await live.contexts.closeAll(); await teardown(); } });
  } catch (err: unknown) {
    await teardown();
    throw err;
  }
}

interface WorldHooks {
  readonly skew: () => number;
  readonly addSkew: (ms: number) => void;
  readonly teardown: () => Promise<void>;
}

function worldOf(claude: ClaudeWorld986, live: Live, hooks: WorldHooks): QuotaWorld986 {
  const seatAt = (address: string): Seat986 => {
    const seat = live.seats.find((s) => s.spec.address === address);
    if (seat === undefined) throw new Error(`no #986 terminal at ${address}`);
    return seat;
  };
  const stdinOf = (address: string, sessionId: string, rates: RateLimits986): Buffer => statusLineStdin(claude, seatAt(address).cwd, sessionId, rates);
  return {
    claude, server: live.server, seat: seatAt, stdinOf,
    open: (vp, locale, options) => openWindow(live, vp, locale, options?.clock === true),
    feed: (address, sessionId, rates, command) => {
      const offset = hooks.skew();
      return seatAt(address).claude.status(stdinOf(address, sessionId, rates), {
        ...(command !== undefined ? { command } : {}), ...(offset !== 0 ? { clockOffsetMs: offset } : {}),
      });
    },
    quota: (address) => apiGet(live.server, `/quota/agents/${encodeURIComponent(`m1:${address}`)}`),
    advance: async (win, ms) => {
      hooks.addSkew(ms);
      await win.page.clock.fastForward(ms);
    },
    close: hooks.teardown,
  };
}
