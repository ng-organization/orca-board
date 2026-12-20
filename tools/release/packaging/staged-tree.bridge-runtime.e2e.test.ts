// #986 验收测试（#972 对话额度 4/4）第 3 条：打包产物里的 Claude Code 状态栏桥接脚本真能动态导入 @orca-board/contract/session-quota-leaf，
// 并真写下合法的转存与 by-pid 索引——不是导入失败后静默跳过（桥接只在导入失败时悄悄不落盘，原状态栏照样输出，肉眼看不出来）。
// - 用发版打包同一套步骤（prepareStagedReleaseApp）搭出 app/，摆成托管安装布局 <installRoot>/versions/v986/{bin/node, app} + current 软链（staged）；
//   再照发版打包的收法把 app/ 收成严格 tar.gz、解开到另一个安装根（unpacked），看软链与文件经过打包解包后照样能用。
// - 每种布局跑两遍：直接用 current/bin/node 起 current/app/.../bridge.ts（环境变量照包装脚本约定），以及经真实 renderClaudeStatuslineWrapper
//   渲染的包装脚本、按 Claude Code 的跑法 /bin/bash -c '<包装脚本>'。stdin 是带 session_id、两个额度窗口、模拟邮箱与家目录路径的状态栏 JSON。
// - 断言：原状态栏输出不变、转存与 by-pid 真写下且过契约校验、内容只剩白名单字段、零邮箱零家目录路径。数据全放临时目录。
import { spawn } from "node:child_process";
import { generateKeyPairSync } from "node:crypto";
import { existsSync, realpathSync } from "node:fs";
import { chmod, mkdir, mkdtemp, readFile, rename, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { findQuotaLeakViolations, parseJson, validateSessionQuotaPidIndex, validateSessionQuotaRecord } from "@orca-board/contract";
import {
  CLAUDE_SESSION_QUOTA_BY_PID_DIR_NAME, CLAUDE_SESSION_QUOTA_DIR_NAME, CLAUDE_STATUSLINE_BRIDGE_REL_PATH,
  formatManagedStatuslineCommand, renderClaudeStatuslineWrapper,
} from "@orca-board/host-runtime";
import { afterAll, expect, it } from "vitest";
import { z } from "zod";
import { prepareStagedReleaseApp } from "./staging.ts";
import { collectDirectoryTarEntries, extractStrictTarGz, packEntriesToStrictTarGz } from "./tar-fs.ts";

const REPO_ROOT = resolve(import.meta.dirname, "../../..");
const LEAF_REL = "packages/contract/src/quota/session-quota-record.ts";
const SIM_EMAIL = "sim-owner-986@example.test";
const SIM_HOME_PATH = "/Users/sim-owner-986/work/orca-board";
const PREV_CMD = "input=$(cat); printf 'pkg-status bytes=%s cols=%s\\n' \"${#input}\" \"$COLUMNS\"";
const roots: string[] = [];
afterAll(async () => {
  for (const root of roots.splice(0)) await rm(root, { recursive: true, force: true });
});

interface Layout { readonly name: "staged" | "unpacked"; readonly installRoot: string }
const layouts = new Map<Layout["name"], Layout>();
let work: string | null = null;

async function mkWork(): Promise<string> {
  if (work !== null) return work;
  work = realpathSync(await mkdtemp(join(tmpdir(), "orca-bridge-runtime-986-")));
  roots.push(work);
  return work;
}

/** <installRoot>/versions/v986/bin/node 指向当前 Node，<installRoot>/current → versions/v986（app/ 由调用方先摆好）。 */
async function finishInstallRoot(installRoot: string): Promise<void> {
  await mkdir(join(installRoot, "versions", "v986", "bin"), { recursive: true });
  await symlink(process.execPath, join(installRoot, "versions", "v986", "bin", "node"));
  await symlink(join("versions", "v986"), join(installRoot, "current"));
}

function requireLayout(name: Layout["name"]): Layout {
  const layout = layouts.get(name);
  if (layout === undefined) throw new Error(`#986 ${name} layout was not built (its build step failed or was skipped)`);
  return layout;
}

it("#986 第 3 条 打包：发版同一套步骤搭出 app/ 并摆成托管安装布局，桥接入口与零 zod 叶子都在包里，叶子经包内 node_modules 解析到包内的 contract", async () => {
  const root = await mkWork();
  const installRoot = join(root, "staged", "install");
  const publicKeyPath = join(root, "release-signing.pub.pem");
  await writeFile(publicKeyPath, generateKeyPairSync("ed25519").publicKey.export({ type: "spki", format: "pem" }));
  await prepareStagedReleaseApp({ repoRoot: REPO_ROOT, stagingAppDir: join(installRoot, "versions", "v986", "app"), publicKeyPath });
  await finishInstallRoot(installRoot);
  const app = join(installRoot, "current", "app");
  expect.soft(existsSync(join(app, CLAUDE_STATUSLINE_BRIDGE_REL_PATH)), "包里有 bridge.ts").toBe(true);
  expect.soft(existsSync(join(app, LEAF_REL)), "包里有 session-quota-leaf 指向的叶子文件").toBe(true);
  const linked = realpathSync(join(app, "packages", "host-runtime", "node_modules", "@orca-board", "contract"));
  expect(linked, "host-runtime 的 @orca-board/contract 解析到包内的 packages/contract（不绕回仓库）").toBe(realpathSync(join(app, "packages", "contract")));
  layouts.set("staged", { name: "staged", installRoot });
});

it("#986 第 3 条 解包：照发版打包的收法把 app/ 收成严格 tar.gz 再解开，解包后的安装布局同样齐全", async () => {
  const staged = requireLayout("staged");
  const root = await mkWork();
  const archive = join(root, "app-986.tar.gz");
  await packEntriesToStrictTarGz(await collectDirectoryTarEntries(join(staged.installRoot, "versions", "v986", "app"), "app"), archive);
  const installRoot = join(root, "unpacked", "install");
  await extractStrictTarGz(archive, join(installRoot, "versions", "v986"));
  await finishInstallRoot(installRoot);
  expect(existsSync(join(installRoot, "current", "app", CLAUDE_STATUSLINE_BRIDGE_REL_PATH)), "解包后有 bridge.ts").toBe(true);
  layouts.set("unpacked", { name: "unpacked", installRoot });
});

interface Run { readonly code: number | null; readonly stdout: string; readonly stderr: string }

function runWithStdin(argv: readonly [string, ...string[]], env: Readonly<Record<string, string>>, stdin: string): Promise<Run> {
  const child = spawn(argv[0], argv.slice(1), { env, stdio: ["pipe", "pipe", "pipe"] });
  const [out, err]: [Buffer[], Buffer[]] = [[], []];
  child.stdout.on("data", (chunk: Buffer) => out.push(chunk));
  child.stderr.on("data", (chunk: Buffer) => err.push(chunk));
  child.stdin.end(stdin);
  return new Promise((done, fail) => {
    child.on("error", fail);
    child.on("close", (code) => { done({ code, stdout: Buffer.concat(out).toString("utf8"), stderr: Buffer.concat(err).toString("utf8") }); });
  });
}

function statusLineJson(sessionId: string, home: string): string {
  return JSON.stringify({
    hook_event_name: "Status", session_id: sessionId, cwd: join(home, "work"), transcript_path: join(home, ".claude", "projects", "x", `${sessionId}.jsonl`),
    model: { id: "claude-opus-5-5", display_name: "Opus 5.5" }, workspace: { current_dir: SIM_HOME_PATH, project_dir: SIM_HOME_PATH },
    account: { email_address: SIM_EMAIL }, cost: { total_cost_usd: 0.42 },
    rate_limits: { five_hour: { used_percentage: 27, resets_at: 1_797_000_000 }, seven_day: { used_percentage: 64, resets_at: 1_797_400_000 } },
  });
}

const CASES = [
  { layout: "staged", via: "bridge" }, { layout: "staged", via: "wrapper" },
  { layout: "unpacked", via: "bridge" }, { layout: "unpacked", via: "wrapper" },
] as const;

for (const [index, c] of CASES.entries()) {
  it(`#986 第 3 条 ${c.layout} 布局下经${c.via === "bridge" ? "包内 bin/node 直接起 bridge.ts" : "真包装脚本（/bin/bash -c）"}喂状态栏：原输出不变，动态导入叶子成功、真写下合法转存与 by-pid，零邮箱零家目录`, async () => {
    const { installRoot } = requireLayout(c.layout);
    const root = await mkWork();
    const caseDir = join(root, `case-${String(index)}`);
    const [home, stateDir, wrapper] = [join(caseDir, "home"), join(caseDir, "state"), join(caseDir, "bin", "orca-claude-statusline")];
    await mkdir(home, { recursive: true });
    await mkdir(join(caseDir, "bin"), { recursive: true });
    await writeFile(wrapper, renderClaudeStatuslineWrapper({ installRoot, stateDir, wrapperPath: wrapper, prevCmd: PREV_CMD }), { mode: 0o700 });
    await chmod(wrapper, 0o700);
    const sessionId = `0195c8b4-0986-7000-8000-00000000${String(index).padStart(4, "0")}`;
    const stdin = statusLineJson(sessionId, home);
    const env = { PATH: process.env["PATH"] ?? "/usr/bin:/bin", HOME: home, COLUMNS: "88", LANG: "en_US.UTF-8" };
    const bridgeEnv = { ...env, ORCA_CLAUDE_STATUSLINE_PREV_CMD: PREV_CMD, ORCA_CLAUDE_STATUSLINE_STATE_DIR: stateDir, ORCA_CLAUDE_STATUSLINE_WRAPPER: wrapper, ORCA_STATUSLINE_SHELL: "/bin/bash" };
    const run = c.via === "bridge"
      ? await runWithStdin([join(installRoot, "current", "bin", "node"), join(installRoot, "current", "app", CLAUDE_STATUSLINE_BRIDGE_REL_PATH)], bridgeEnv, stdin)
      : await runWithStdin(["/bin/bash", "-c", formatManagedStatuslineCommand(wrapper)], env, stdin);
    const direct = await runWithStdin(["/bin/bash", "-c", PREV_CMD], env, stdin);
    expect(run, "原状态栏输出、stderr 与退出码不变").toEqual(direct);
    await expectDumped(stateDir, sessionId, home);
  });
}

it("#986 第 3 条 反向对照：把包里的叶子文件挪走后再喂一次，原状态栏照样输出但一个转存都不写（这就是静默跳过）——上面几条断言「真写下了」正是把它当红灯", async () => {
  const { installRoot } = requireLayout("staged");
  const leaf = join(installRoot, "current", "app", LEAF_REL);
  const stateDir = join(await mkWork(), "case-no-leaf", "state");
  const env = { PATH: process.env["PATH"] ?? "/usr/bin:/bin", HOME: join(await mkWork(), "case-no-leaf"), COLUMNS: "88", LANG: "en_US.UTF-8" };
  const bridgeEnv = { ...env, ORCA_CLAUDE_STATUSLINE_PREV_CMD: PREV_CMD, ORCA_CLAUDE_STATUSLINE_STATE_DIR: stateDir, ORCA_CLAUDE_STATUSLINE_WRAPPER: "", ORCA_STATUSLINE_SHELL: "/bin/bash" };
  const stdin = statusLineJson("0195c8b4-0986-7000-8000-00000000ffff", env.HOME);
  await rename(leaf, `${leaf}.moved`);
  try {
    const run = await runWithStdin([join(installRoot, "current", "bin", "node"), join(installRoot, "current", "app", CLAUDE_STATUSLINE_BRIDGE_REL_PATH)], bridgeEnv, stdin);
    expect.soft(run, "叶子导入失败时原状态栏照样逐字节输出").toEqual(await runWithStdin(["/bin/bash", "-c", PREV_CMD], env, stdin));
    expect(existsSync(join(stateDir, CLAUDE_SESSION_QUOTA_DIR_NAME)), "叶子导入失败：转存目录都没建（静默跳过）").toBe(false);
  } finally {
    await rename(`${leaf}.moved`, leaf);
  }
});

const JsonSchema = z.unknown();

async function expectDumped(stateDir: string, sessionId: string, home: string): Promise<void> {
  const quotaDir = join(stateDir, CLAUDE_SESSION_QUOTA_DIR_NAME);
  const recordFile = join(quotaDir, `${sessionId}.json`);
  const pidFile = join(quotaDir, CLAUDE_SESSION_QUOTA_BY_PID_DIR_NAME, `${String(process.pid)}.json`);
  expect.soft(existsSync(recordFile), "叶子导入成功：真写下了 <sessionId>.json（没有静默跳过）").toBe(true);
  expect(existsSync(pidFile), "叶子导入成功：真写下了 by-pid/<Claude 进程号>.json（父进程是本测试进程）").toBe(true);
  const [recordText, pidText] = [await readFile(recordFile, "utf8"), await readFile(pidFile, "utf8")];
  const record = validateSessionQuotaRecord(parseJson(recordText, JsonSchema));
  expect.soft(record, "转存过契约校验").toMatchObject({ sessionId, fiveHour: { status: "measured", usedPct: 27 }, sevenDay: { status: "measured", usedPct: 64 } });
  expect.soft(validateSessionQuotaPidIndex(parseJson(pidText, JsonSchema)), "by-pid 过契约校验").toMatchObject({ pid: process.pid, sessionId });
  for (const [name, text] of [["转存", recordText], ["by-pid", pidText]] as const) {
    expect.soft(findQuotaLeakViolations(text, [home, SIM_HOME_PATH]), `${name}：零邮箱零家目录`).toEqual([]);
    expect.soft([SIM_EMAIL, "sim-owner-986", home, "Opus 5.5", "total_cost_usd"].filter((s) => text.includes(s)), `${name}：白名单外的字段一个没落盘`).toEqual([]);
  }
}
