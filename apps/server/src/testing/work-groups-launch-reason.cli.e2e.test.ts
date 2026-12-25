// 验收测试：起负责人、起调度、起成员的结果经完整命令行 `orca work-groups start / dispatch / spawn` 打给人看时，真正的原因还在，不再是「后台服务当前不可达」。
// 真后台（假 herdr-core）+ 以子进程跑 apps/cli 的 orca 入口；命令行的主目录、会话全部指到临时目录。一次冷启动要两三秒，放 e2e 档。
import { execFile } from "node:child_process";
import { mkdirSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { enMessages, zhCnMessages } from "@orca-board/i18n";
import { afterEach, expect, it, vi } from "vitest";
import type { RunningServer } from "../index.ts";
import { trustDialog } from "./claude-startup-dialogs-test-fixture.ts";
import { PROJECT_ID, runCleanups, startGroup } from "./work-groups-805-test-fixture.ts";
import { ORIGIN_URL } from "./work-groups-855-device-test-fixture.ts";
import { REMOTE } from "./work-groups-855-test-fixture.ts";
import {
  ALIAS, LEAD_ROUTE, MEMBER_ROUTE, PROMPT, REPO, bootClaude, createTrustHarness, launchedRole, readLogs, type TrustHarness,
} from "./work-groups-first-trust-test-fixture.ts";

afterEach(runCleanups);

const ORCA_BIN = resolve(import.meta.dirname, "../../../cli/src/bin.ts");
const CWD = "/srv/orca/worktrees/wk-cli";
const UNREACHABLE = [enMessages, zhCnMessages].map((messages) => messages["errors.message.backend_unavailable"]);

const START_LEAD = ["start", "--input-json", JSON.stringify({ projectId: PROJECT_ID }), "--issue-number", "1127", "--cwd", CWD];
const START_DISPATCHER = ["dispatch", "--input-json", JSON.stringify({ projectId: PROJECT_ID, event: "Issue approved." }), "--cwd", CWD];

async function startByCli(h: TrustHarness, server: RunningServer, args: readonly string[] = START_LEAD): Promise<{ readonly code: number; readonly output: string }> {
  const home = join(h.root, "cli-home");
  mkdirSync(join(home, "config"), { recursive: true, mode: 0o700 });
  writeFileSync(join(home, "config", "owner-credential.json"), `${JSON.stringify({ token: server.ownerToken })}\n`, { mode: 0o600 });
  const xdg = Object.fromEntries(["CONFIG", "DATA", "STATE", "CACHE", "RUNTIME"].map((name) => {
    const dir = join(home, "xdg", name.toLowerCase());
    mkdirSync(dir, { recursive: true, mode: 0o700 });
    return [name === "RUNTIME" ? "XDG_RUNTIME_DIR" : `XDG_${name}_HOME`, dir];
  }));
  const env = { PATH: process.env["PATH"] ?? "/usr/bin:/bin", HOME: home, ORCA_HOME: home, ORCA_URL: server.baseUrl, HC_SESSION: "orca-launch-reason-isolated", ...xdg };
  const state = { finished: false };
  const running = new Promise<{ readonly code: number; readonly output: string }>((done) => {
    execFile(process.execPath, [ORCA_BIN, "work-groups", ...args], { env, cwd: home, timeout: 15_000 }, (err, stdout, stderr) => {
      done({ code: err === null ? 0 : typeof err.code === "number" ? err.code : 1, output: `${stdout}\n${stderr}` });
    });
  }).finally(() => { state.finished = true; });
  // 命令跑着的时候假核心的时间也要往前走，正在等终端的才醒得过来。
  await vi.waitUntil(async () => {
    await h.delivery.tick();
    return state.finished;
  }, { interval: 100, timeout: 16_000 });
  return running;
}

it("停在信任框上、目录对不上：命令行写明是信任框、哪个终端、下一步怎么办，不说后台连不上，不带屏幕上的字和本机路径", async () => {
  const h = await createTrustHarness();
  const server = await bootClaude(h);
  h.dialogs.dialog = trustDialog({ directory: `${CWD}-2`, above: ["OLD-OUTPUT-MARK"] });
  const { code, output } = await startByCli(h, server);
  expect(code, output).not.toBe(0);
  for (const sentence of UNREACHABLE) expect(output).not.toContain(sentence);
  expect(output).toMatch(/trust|信任/iu);
  expect(output).toMatch(new RegExp(String.raw`\b${launchedRole(h, LEAD_ROUTE).address}\b`, "u"));
  expect(output).toMatch(/retry|again|重试|再起/iu);
  for (const mark of ["OLD-OUTPUT-MARK", "No, exit", "/srv/orca"]) expect(output).not.toContain(mark);
});

it("账号绑定真没配：命令行写明是哪个账号短名、哪台电脑没配", async () => {
  const h = await createTrustHarness();
  const { code, output } = await startByCli(h, await bootClaude(h, ["box2-core-id"]));
  expect(code, output).not.toBe(0);
  expect(output).toContain(ALIAS);
  expect(output).toMatch(/\bm1\b/u);
});

it("起调度时替人确认过信任框、起成了：命令行打出来的结果里写明确认过", async () => {
  const h = await createTrustHarness();
  const server = await bootClaude(h);
  h.dialogs.dialog = trustDialog({ directory: CWD });
  const { code, output } = await startByCli(h, server, START_DISPATCHER);
  expect(code, output).toBe(0);
  expect(output).toMatch(/trust|信任/iu);
});

it("起负责人时替人确认过信任框、起成了：日志里写明在哪个终端上确认过", async () => {
  const h = await createTrustHarness();
  const server = await bootClaude(h);
  h.dialogs.dialog = trustDialog({ directory: CWD });
  const { code, output } = await startByCli(h, server);
  expect(code, output).toBe(0);
  const terminal = new RegExp(String.raw`\b${launchedRole(h, LEAD_ROUTE).address}\b`, "u");
  expect(readLogs(h).split("\n").filter((line) => terminal.test(line) && /trust/iu.test(line))).not.toEqual([]);
});

async function spawnMemberByCli(h: TrustHarness, server: RunningServer) {
  const { groupId } = await startGroup(server);
  const worktree = { originUrl: ORIGIN_URL, repoPath: REPO, worktreePath: CWD, branch: "feat/wk-cli", baseRef: "origin/main" };
  const input = { groupId, role: "worker", machine: REMOTE, name: "wk-cli", ticket: 855, prompt: PROMPT, worktree };
  return () => startByCli(h, server, ["spawn", "--input-json", JSON.stringify(input)]);
}

it("起成员停在信任框上、目录对不上：命令行写明是信任框、哪个终端、下一步怎么办，不说后台连不上，不带屏幕上的字和本机路径", async () => {
  const h = await createTrustHarness();
  const start = await spawnMemberByCli(h, await bootClaude(h));
  h.dialogs.dialog = trustDialog({ directory: `${CWD}-2`, above: ["OLD-OUTPUT-MARK"] });
  const { code, output } = await start();
  expect(launchedRole(h, MEMBER_ROUTE).params.cwd, "真起到停在框上那一步了").toBe(CWD);
  expect(code, output).not.toBe(0);
  expect(output).toMatch(/trust|信任/iu);
  expect(output, "哪个终端（机器名对外换成编号，只比终端号）").toMatch(new RegExp(String.raw`\b${launchedRole(h, MEMBER_ROUTE).address.split("/").at(-1) ?? ""}\b`, "u"));
  expect(output).toMatch(/retry|again|重试|再起/iu);
  expect([...UNREACHABLE, "OLD-OUTPUT-MARK", "No, exit", "/srv/orca"].filter((mark) => output.includes(mark))).toEqual([]);
});

it("在 git 分出来的目录里起成员、替人确认过信任框：命令行打出来的结果里写明信任的是整个仓库", async () => {
  const h = await createTrustHarness();
  const start = await spawnMemberByCli(h, await bootClaude(h));
  h.dialogs.dialog = trustDialog({ directory: REPO, openedFrom: CWD, scope: "repository" });
  const { code, output } = await start();
  expect(code, output).toBe(0);
  expect(output).toMatch(/"trustConfirmed"\s*:\s*"repository"/u);
});
