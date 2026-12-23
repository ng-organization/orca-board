// 验收：打开对话时「真没说过话」和「没查到」分得开，没查到的带固定原因词。逐行对应小单留言第 2 条那张表。
// 真的定位器和对话服务，假的进程表；只看对外输出。
import { rmSync } from "node:fs";
import { join } from "node:path";
import { afterEach, expect, it } from "vitest";
import { createReasonHarness, type ConversationReasonView, type ReasonHarness } from "./conversation-unknown-reason-test-fixture.ts";
import { FakeHost } from "./session-locate-cache-host-test-fixture.ts";
import { createTempRoot, type HarnessSpec } from "./session-locate-cache-test-fixture.ts";
import { AgyWorld, ClaudeWorld, NEVER_ALIVE_PID, agyTurn, claudeTurn } from "./session-locate-cache-world-test-fixture.ts";

const cleanups: (() => void)[] = [];
afterEach(() => { for (const cleanup of cleanups.splice(0)) cleanup(); });

function tempRoot(): string {
  const root = createTempRoot();
  cleanups.push(() => { rmSync(root, { recursive: true, force: true }); });
  return root;
}

function start(spec: HarnessSpec, remoteReply?: Readonly<Record<string, unknown>>): ReasonHarness {
  const harness = createReasonHarness(spec, remoteReply);
  cleanups.push(() => { harness.close(); });
  return harness;
}

function claude() {
  const host = new FakeHost();
  const world = new ClaudeWorld(host, tempRoot(), { shell: process.ppid, claude: process.pid });
  return { host, world, h: start(world.harnessSpec()) };
}

function agy() {
  const host = new FakeHost();
  const world = new AgyWorld(host, tempRoot(), { wrapper: process.ppid, agy: process.pid, subagent: NEVER_ALIVE_PID });
  return { host, world, h: start(world.harnessSpec()) };
}

interface Outcome { readonly mode: string; readonly emptyReason: string | undefined; readonly unknownReason: string | undefined }

/** 空对话算哪一种；emptyReason 不写等于 no_messages。 */
function outcomeOf(view: ConversationReasonView): Outcome {
  return { mode: view.mode, emptyReason: view.emptyReason ?? "no_messages", unknownReason: view.unknownReason };
}
const notFound = (reason: string): Outcome => ({ mode: "empty", emptyReason: "session_not_found", unknownReason: reason });
const NEVER_SPOKE: Outcome = { mode: "empty", emptyReason: "no_messages", unknownReason: undefined };

it("[照旧][表第 1 行] Claude 找到会话、对话文件还没生成：真没说过话", async () => {
  const { world, h } = claude();
  world.useSession("sess-fresh");
  expect(outcomeOf(await h.read())).toEqual(NEVER_SPOKE);
});

it("[照旧][表第 1 行] /clear 以后新会话还没有文件、终端轮数不是 0：真没说过话", async () => {
  const { world, h } = claude();
  world.useSession("sess-before", claudeTurn("问题", "答复"));
  expect((await h.read()).sessionId).toBe("sess-before");
  world.useSession("sess-after-clear");
  expect(outcomeOf(await h.read())).toEqual(NEVER_SPOKE);
});

it("[表第 2 行] 这一段读到过内容、后来对话文件没了：没查到 transcript_missing", async () => {
  const { host, world, h } = claude();
  world.useSession("sess-read", claudeTurn("问题", "答复"));
  expect((await h.read()).mode).toBe("conversation");
  host.removeFile(world.transcriptPath("sess-read"));
  expect(outcomeOf(await h.read())).toEqual(notFound("transcript_missing"));
});

it("[表第 2 行] agy 这一段读到过内容、后来对话文件没了：没查到 transcript_missing", async () => {
  const { host, world, h } = agy();
  world.openSession("conv-read", agyTurn("问题", "答复"));
  expect((await h.read()).mode).toBe("conversation");
  host.removeFile(world.transcriptPath("conv-read"));
  expect(outcomeOf(await h.read())).toEqual(notFound("transcript_missing"));
});

it("[表第 3 行] Claude 在跑、没有任何登记：没查到 registration_not_found", async () => {
  expect(outcomeOf(await claude().h.read())).toEqual(notFound("registration_not_found"));
});

it("[表第 3 行] Claude 在跑、登记文件坏了：没查到 registration_corrupt", async () => {
  const { host, world, h } = claude();
  host.writeFile(world.sessionFilePath(), "{broken");
  expect(outcomeOf(await h.read())).toEqual(notFound("registration_corrupt"));
});

it("[表第 3 行] Claude 在跑、登记写的是别的进程：没查到 proc_start_mismatch", async () => {
  const { host, world, h } = claude();
  host.writeFile(world.sessionFilePath(), JSON.stringify({ sessionId: "sess-other", pid: NEVER_ALIVE_PID, cwd: world.cwd }));
  expect(outcomeOf(await h.read())).toEqual(notFound("proc_start_mismatch"));
});

it("[表第 3 行] Claude 用的是别的配置目录、哪里都没登记：没查到 registration_in_other_dir", async () => {
  const { host, world, h } = claude();
  host.addProcess({ pid: world.pids.claude, ppid: world.pids.shell, comm: "claude", argv: ["claude"], claudeConfigDir: join(world.cwd, "other-config") });
  expect(outcomeOf(await h.read())).toEqual(notFound("registration_in_other_dir"));
});

it.each(["registration_in_other_dir", "registration_corrupt", "proc_start_mismatch"])("[表第 3 行] 另一台电脑上的 Claude 没查到，原因 %s 照样带出来", async (reason) => {
  const { world } = claude();
  expect(outcomeOf(await start(world.harnessSpec(), { kind: "empty", foregroundAlive: true, reason }).read())).toEqual(notFound(reason));
});

it("[表第 3 行] 另一台电脑上的 Claude 在跑、没说原因：没查到 registration_not_found", async () => {
  const { world } = claude();
  expect(outcomeOf(await start(world.harnessSpec(), { kind: "empty", foregroundAlive: true }).read())).toEqual(notFound("registration_not_found"));
});

it("[表第 4 行] agy 说过话、找不到锁文件：没查到 session_lock_not_found", async () => {
  expect(outcomeOf(await agy().h.read())).toEqual(notFound("session_lock_not_found"));
});

it("[表第 4 行] agy 轮数是 0、但以前存过对话、找不到锁文件：没查到 session_lock_not_found", async () => {
  const { world, h } = agy();
  h.terminal.turn = 0;
  h.saveSession("conv-saved", world.transcriptPath("conv-saved"));
  expect(outcomeOf(await h.read())).toEqual(notFound("session_lock_not_found"));
});

it("[表第 4 行] 另一台电脑上的 agy 说过话、找不到锁文件：没查到 session_lock_not_found", async () => {
  const { world } = agy();
  expect(outcomeOf(await start(world.harnessSpec(), { kind: "empty", foregroundAlive: true }).read())).toEqual(notFound("session_lock_not_found"));
});

it("[照旧][表第 4 行] 刚起的 agy（轮数 0、没存过对话）实测没有锁文件：真没说过话", async () => {
  const { h } = agy();
  h.terminal.turn = 0;
  expect(outcomeOf(await h.read())).toEqual(NEVER_SPOKE);
});

it("[表第 5 行] 说过话、终端没报进程号：没查到 missing_pid", async () => {
  const { h } = claude();
  h.terminal.hasPid = false;
  expect(outcomeOf(await h.read())).toEqual(notFound("missing_pid"));
});

it("[表第 5 行] agy 说过话、终端里的进程都不在了：没查到 missing_pid", async () => {
  const { host, world, h } = agy();
  host.removeProcess(world.pids.agy);
  host.removeProcess(world.pids.wrapper);
  expect(outcomeOf(await h.read())).toEqual(notFound("missing_pid"));
});

it("[表第 5 行] Claude 说过话、已退回命令行：没查到 missing_pid", async () => {
  const { world, h } = claude();
  world.exitToShell();
  expect(outcomeOf(await h.read())).toEqual(notFound("missing_pid"));
});

it("[表第 5 行] 轮数是 0、但以前存过对话、没有进程号：没查到 missing_pid", async () => {
  const { world, h } = claude();
  Object.assign(h.terminal, { turn: 0, hasPid: false });
  h.saveSession("sess-saved", world.transcriptPath("sess-saved"));
  expect(outcomeOf(await h.read())).toEqual(notFound("missing_pid"));
});

it("[照旧][表第 5 行] 没有进程号、轮数 0、没存过对话：真没说过话", async () => {
  const { h } = claude();
  Object.assign(h.terminal, { turn: 0, hasPid: false });
  expect(outcomeOf(await h.read())).toEqual(NEVER_SPOKE);
});

it("[表第 6 行] 终端已退出、没存过对话：没查到 agent_exited", async () => {
  const { h } = claude();
  h.terminal.finished = true;
  expect(outcomeOf(await h.read())).toEqual(notFound("agent_exited"));
});

it("[照旧][表第 6 行] 终端已退出、存过对话：照样显示那段对话", async () => {
  const { world, h } = claude();
  world.useSession("sess-kept", claudeTurn("问题", "答复"));
  h.saveSession("sess-kept", world.transcriptPath("sess-kept"));
  h.terminal.finished = true;
  const view = await h.read();
  expect(view).toMatchObject({ mode: "conversation", sessionId: "sess-kept" });
  expect(view.possiblyOutdated).toBeUndefined();
});
