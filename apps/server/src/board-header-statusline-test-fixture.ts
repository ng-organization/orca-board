// 状态栏桥接整条链的看板：假 Claude Code → 真 installClaudeStatusline 装上的包装脚本 → 真转存与 by-pid 索引 → 真后台 → 真看板页头。
// - 每个终端是一棵真起的「sh → 假 Claude Code」进程树（见 board-header-statusline-claude-test-fixture.ts），会话定位用后台真的那套。
// - 隔离的 ORCA_HOME 下搭托管安装布局 install/current/{bin/node, app}：app 指回本仓库，node 用当前这个。
// - 额度命令吐一份 cswap 清单，里面带着模拟邮箱、没有 runningInstances：带 orca.account 标签的终端认到账号，手工起的 Claude 走对话自报。
// - advance 拨过钟之后，再喂状态栏时桥接进程的钟也跟着拨。
import { mkdirSync, readFileSync, readdirSync, symlinkSync, writeFileSync } from "node:fs";
import { join, relative } from "node:path";
import { fileURLToPath } from "node:url";
import { LOCAL_MACHINE_CODE, parseJson } from "@orca-board/contract";
import {
  CLAUDE_SESSION_QUOTA_BY_PID_DIR_NAME, CLAUDE_SESSION_QUOTA_DIR_NAME, installClaudeStatusline, resolveInstallPaths, resolveRuntimePaths,
} from "@orca-board/host-runtime";
import { z } from "zod";
import {
  initRepo, seatAt, startHeaderServer, useSharedBoard, type HeaderAgent, type HeaderSeat, type HeaderServer,
} from "./board-header-page-test-fixture.ts";
import { startFakeClaude, type FakeClaude } from "./board-header-statusline-claude-test-fixture.ts";
import { apiGet, isolatedConfig, type ApiReply } from "./conversation-header-test-fixture.ts";

const REPO_ROOT = fileURLToPath(new URL("../../../", import.meta.url));

/** 模拟的邮箱与家目录路径：喂进状态栏 stdin，邮箱还写在额度命令的输出里，都不该落盘、出接口或上页面。 */
export const SIM_EMAIL = "sim-owner@example.test";
export const SIM_HOME_PATH = "/Users/sim-owner/work/orca-board";
/** 使用者原来的状态栏：吐一行字，退出码 3。 */
export const OWNER_STATUS = { stdout: "owner-status\n", code: 3 };
export const POOL_ACCOUNT = { shortName: "pool-main", fiveHourPct: 12, sevenDayPct: 34 };

export interface StatuslineAgent {
  readonly address: string;
  readonly name: string;
  /** 假 Claude 起来时的会话号。 */
  readonly sessionId: string;
  readonly labels?: Readonly<Record<string, string>>;
  /** 不写 sessions/<pid>.json，隔开对话定位的兜底，只测 by-pid 索引（默认 false）。 */
  readonly skipSessionFile?: boolean;
}

interface OwnerDirs {
  readonly homeDir: string;
  /** 本机 ~/.claude 的替身。 */
  readonly ownerClaudeDir: string;
  /** ~/.claude 以外的账号目录（CLAUDE_CONFIG_DIR）。 */
  readonly accountDir: string;
}

interface ClaudeSeat extends HeaderSeat {
  readonly claude: FakeClaude;
}

export interface Rates {
  readonly fivePct: number;
  readonly fiveResetSec: number;
  readonly sevenPct: number;
  readonly sevenResetSec: number;
}

/** 两个窗口的已用百分比；5 小时窗口 2 小时后重置，7 天窗口 3 天后重置（取整秒）。 */
export function ratesOf(fivePct: number, sevenPct: number): Rates {
  const nowSec = Math.floor(Date.now() / 1_000);
  return { fivePct, fiveResetSec: nowSec + 2 * 3_600, sevenPct, sevenResetSec: nowSec + 3 * 24 * 3_600 };
}

/** 照 Claude Code 状态栏 stdin 的真实字段拼一份 JSON，外加模拟邮箱、模拟与临时的家目录路径。 */
function statusLineStdin(seat: ClaudeSeat, dirs: OwnerDirs, sessionId: string, rates: Rates): string {
  return JSON.stringify({
    hook_event_name: "Status", session_id: sessionId, cwd: seat.cwd, transcript_path: join(dirs.accountDir, "projects", `${sessionId}.jsonl`),
    model: { id: "claude-opus-5-5", display_name: "Opus 5.5" }, workspace: { current_dir: seat.cwd, project_dir: SIM_HOME_PATH, added_dirs: [join(dirs.homeDir, "notes")] },
    version: "2.1.326", cost: { total_cost_usd: 1.234 }, account: { email_address: SIM_EMAIL, organization: "Sim Org" },
    rate_limits: {
      five_hour: { used_percentage: rates.fivePct, resets_at: rates.fiveResetSec },
      seven_day: { used_percentage: rates.sevenPct, resets_at: rates.sevenResetSec },
    },
  });
}

const JsonObjectSchema = z.record(z.string(), z.unknown());
type JsonObject = z.infer<typeof JsonObjectSchema>;

export interface StatuslineBoard extends Pick<HeaderServer, "open" | "advance" | "close"> {
  /** 这份测试的临时根目录，家目录、账号目录都在里面。 */
  readonly root: string;
  readonly stateDir: string;
  readonly dirs: OwnerDirs;
  readonly claude: (address: string) => FakeClaude;
  /** 这个终端的假 Claude 照 Claude Code 的跑法喂一次状态栏（走装好的包装脚本）。 */
  readonly feed: (address: string, sessionId: string, rates: Rates) => ReturnType<FakeClaude["status"]>;
  readonly quota: (address: string) => Promise<ApiReply>;
  /** 这个会话的额度转存。 */
  readonly record: (sessionId: string) => JsonObject;
  readonly pidIndexFile: (pid: number) => string;
  /** 转存目录下全部文件（相对路径 → 原文）。 */
  readonly dumps: () => ReadonlyMap<string, string>;
}

/** 装包装脚本之前的样子：托管安装布局、使用者的状态栏脚本与账号目录里的 settings.json。 */
function layOutOwner(root: string, orcaHome: string, homeDir: string): OwnerDirs {
  const current = join(orcaHome, "install", "current");
  const [ownerClaudeDir, accountDir] = [join(homeDir, ".claude"), join(homeDir, ".claude-accounts", "slot-2")];
  for (const dir of [join(current, "bin"), ownerClaudeDir, accountDir]) mkdirSync(dir, { recursive: true, mode: 0o700 });
  symlinkSync(process.execPath, join(current, "bin", "node"));
  symlinkSync(REPO_ROOT, join(current, "app"));
  const script = join(root, "owner-status.sh");
  writeFileSync(script, `#!/bin/sh\ncat > /dev/null\nprintf '${OWNER_STATUS.stdout.trim()}\\n'\nexit ${String(OWNER_STATUS.code)}\n`, { encoding: "utf8", mode: 0o755 });
  writeFileSync(join(accountDir, "settings.json"), JSON.stringify({ statusLine: { type: "command", command: script, refreshInterval: 5 } }), "utf8");
  return { homeDir, ownerClaudeDir, accountDir };
}

/** 额度命令（cat 一个文件）与账号短名表；过期阈值配成允许的最小值 60 秒。 */
function quotaConfig(root: string): string {
  const resetsAt = new Date(Date.now() + 2 * 3_600_000).toISOString();
  const usage = { fiveHour: { pct: POOL_ACCOUNT.fiveHourPct, resetsAt }, sevenDay: { pct: POOL_ACCOUNT.sevenDayPct, resetsAt } };
  const account = { number: 2, email: SIM_EMAIL, organizationName: "Sim Org", active: true, usageStatus: "ok", usage, usageFetchedAt: new Date().toISOString() };
  const file = join(root, "cswap.json");
  writeFileSync(file, JSON.stringify({ schemaVersion: 1, activeAccountNumber: 2, accounts: [account] }), "utf8");
  return [
    "[quota]", "session_self_reported_stale_seconds = 60", "[providers.claude_code]", `quota_command = ${JSON.stringify(["/bin/cat", file])}`,
    `[accounts.${LOCAL_MACHINE_CODE}.claude_code]`, `${POOL_ACCOUNT.shortName} = "2"`, "",
  ].join("\n");
}

function readDumps(quotaDir: string): ReadonlyMap<string, string> {
  const files = readdirSync(quotaDir, { recursive: true, withFileTypes: true }).filter((entry) => entry.isFile()).map((entry) => join(entry.parentPath, entry.name));
  return new Map(files.map((file) => [relative(quotaDir, file), readFileSync(file, "utf8")]));
}

async function startStatuslineBoard(root: string, agents: readonly StatuslineAgent[]): Promise<StatuslineBoard> {
  const configOptions = isolatedConfig(root, quotaConfig(root));
  const { env: serverEnv, homeDir } = configOptions;
  const dirs = layOutOwner(root, join(root, "orca-home"), homeDir);
  const { ownerClaudeDir, accountDir } = dirs;
  const env = { ...serverEnv, HOME: homeDir, PATH: process.env["PATH"] ?? "/usr/bin:/bin" };
  const runtimePaths = resolveRuntimePaths({ env, homeDir });
  const installed = await installClaudeStatusline({
    installPaths: resolveInstallPaths({ env, homeDir }), runtimePaths, env, homeDir, claudeConfigDirOverride: accountDir,
  });
  if (installed.status !== "pass") throw new Error(`statusline was not installed: ${JSON.stringify(installed)}`);
  const repo = initRepo(root);
  const seats = await Promise.all(agents.map(async ({ address, name, labels, sessionId, skipSessionFile = false }): Promise<ClaudeSeat> => {
    const spec: HeaderAgent = { address, name, app: "claude-code", ...(labels !== undefined ? { labels } : {}) };
    const cwd = join(repo, address);
    mkdirSync(cwd);
    const claude = await startFakeClaude({ root, home: homeDir, accountDir, cwd, sessionId, skipSessionFile });
    return { spec, cwd, terminalPid: claude.terminalPid, aiPid: claude.pid, claude };
  }));
  const started = await startHeaderServer({ seats, configOptions, claudeHomeDir: ownerClaudeDir });
  const quotaDir = join(runtimePaths.stateDir, CLAUDE_SESSION_QUOTA_DIR_NAME);
  return {
    open: started.open, advance: started.advance, close: started.close, root, dirs, stateDir: runtimePaths.stateDir,
    claude: (address) => seatAt(seats, address).claude,
    feed: (address, sessionId, rates) => {
      const seat = seatAt(seats, address);
      return seat.claude.status(statusLineStdin(seat, dirs, sessionId, rates), started.skewMs());
    },
    quota: (address) => apiGet(started.server, `/quota/agents/${encodeURIComponent(`${LOCAL_MACHINE_CODE}:${address}`)}`),
    record: (sessionId) => parseJson(readFileSync(join(quotaDir, `${sessionId}.json`), "utf8"), JsonObjectSchema),
    pidIndexFile: (pid) => join(quotaDir, CLAUDE_SESSION_QUOTA_BY_PID_DIR_NAME, `${String(pid)}.json`),
    dumps: () => readDumps(quotaDir),
  };
}

export function useStatuslineBoard(agents: readonly StatuslineAgent[]): () => StatuslineBoard {
  return useSharedBoard((root) => startStatuslineBoard(root, agents));
}
