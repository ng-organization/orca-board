// 验收测试（缺陷回归）：真后台上，起角色后半段的各步依次坏掉时，返回、花名册等共享文档、后台日志文件里都找不到命令的原始输出、
// 异常原文、终端屏幕上的字；起失败又没撤干净时，说明里留下的目录写成 ~/…（ADR 0032 §3.7）。
// 说明写得清不清楚、判断变没变由 apps/server/src/service/work-groups/late-spawn-privacy.test.ts 查，这里只查这几条路有没有漏。
//
// 两条共用一个后台，配的是假 tailscale。邮箱、用户名、路径全是编的。
import { chmodSync, existsSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { updateOwnerQuoteCache } from "@orca-board/leak-scan";
import { afterAll, beforeAll, expect, it, vi } from "vitest";
import { fakeHcExecResult, type FakeHcExecOutput } from "../adapters/herdr-exec-test-fixture.ts";
import type { ApiResult } from "../device-pairing-test-fixture.ts";
import type { RunningServer } from "../index.ts";
import { startGroup } from "./work-group-api-test-fixture.ts";
import { REMOTE, REMOTE_ID } from "./work-group-core-test-fixture.ts";
import { ORIGIN_URL } from "./work-group-devices-test-fixture.ts";
import { AGY_MODELS, SETTLE, binding, createIsolatedHome, runCleanups, startIsolatedServer } from "./work-group-server-test-fixture.ts";
import { createSpawnHarness, spawn, workerBody, type SpawnHarness } from "./work-group-spawn-test-fixture.ts";

const RAW = "raw-text raw-owner@example.com /home/raw-owner/private /Users/raw-owner/Library";
const RAW_TRACES = ["raw-text", "raw-owner"];
/** 工作目录在设备上的家目录；花名册要照实登记，所以只在返回和日志里查。 */
const HOME_TRACES = ["path-owner"];

/** 命令的三种坏法；写文件、起终端这类调用没有退出码，坏了就是抛异常。 */
const REPLIES: Readonly<Record<string, FakeHcExecOutput | Error>> = {
  "退非 0": { code: 73, stderr: `${RAW}\n` },
  "抛异常": new Error(`connect failed: ${RAW}`),
  "stdout 是乱文字": { stdout: `${RAW}\n` },
};
const THROWN = new Error(`link lost: ${RAW}`);

type Call = "run" | "send" | "write" | "roster" | "kill";
interface Broken {
  readonly exec?: { readonly part: RegExp; readonly reply: FakeHcExecOutput | Error };
  readonly calls?: readonly Call[];
  /** 终端停在弹框上，屏幕上有邮箱。 */
  readonly blocked?: true;
  /** 终端一起来就结束。 */
  readonly ended?: true;
}

let harness: SpawnHarness;
let server: RunningServer;
let groupId = "";
let broken: Broken = {};
let spawnCount = 0;

/** 假的 tailscale，回「没在运行」：写明了路径，后台就不会去找这台机器上真的 Tailscale。 */
function writeFakeTailscale(root: string): { readonly bin: string; readonly calls: () => string } {
  const bin = join(root, "fake-tailscale");
  const callsFile = join(root, "fake-tailscale-calls.log");
  writeFileSync(bin, `#!/bin/sh\nprintf '%s\\n' "$*" >> '${callsFile}'\nprintf '%s\\n' '{"BackendState":"Stopped"}'\n`, "utf8");
  chmodSync(bin, 0o755);
  return { bin, calls: () => (existsSync(callsFile) ? readFileSync(callsFile, "utf8") : "") };
}

function breakablePorts({ client, dispatch }: SpawnHarness["spawn"]): Pick<SpawnHarness["spawn"], "client" | "dispatch"> {
  const guard = async <T>(call: Call, real: () => Promise<T> | undefined): Promise<T> => {
    if (broken.calls?.includes(call) === true) throw THROWN;
    const result = real();
    if (result === undefined) throw new Error(`fake core has no ${call}`);
    return result;
  };
  return {
    client: {
      ...client,
      execOnMachine: async (params) => {
        const { part, reply } = broken.exec ?? {};
        if (reply === undefined || params.machineName !== REMOTE || part?.test(params.argv.join(" ")) !== true) return client.execOnMachine(params);
        if (reply instanceof Error) throw reply;
        return fakeHcExecResult(reply);
      },
      listTerminals: async (all) => {
        const listed = await client.listTerminals(all);
        if (broken.blocked !== true) return listed;
        return { ...listed, terminals: listed.terminals.map((terminal) => ({ ...terminal, reported: true, status: { state: "blocked", app: "agy" } })) };
      },
      readTerminalScreen: () => Promise.resolve({ text: `Signed in\n${RAW}\nTrust this folder?\n`, complete: true, how: "plain" }),
    },
    dispatch: {
      ...dispatch,
      runTerminal: async (params) => {
        const terminal = await guard("run", () => dispatch.runTerminal(params));
        return broken.ended === true ? { ...terminal, state: "finished" } : terminal;
      },
      sendToTerminal: (params) => guard("send", () => dispatch.sendToTerminal(params)),
      killTerminal: (params) => guard("kill", () => dispatch.killTerminal?.(params)),
      // 同步原话快照也写文件，那一步不在这里查。
      writeFile: (params) => params.path.includes("/orca-role.") ? guard("write", () => dispatch.writeFile?.(params)) : dispatch.writeFile?.(params) ?? Promise.reject(THROWN),
      setDoc: (params) => params.name.startsWith("owg-") ? guard("roster", () => dispatch.setDoc?.(params)) : dispatch.setDoc?.(params) ?? Promise.reject(THROWN),
    },
  };
}

beforeAll(async () => {
  harness = await createSpawnHarness();
  const oneCandidate = ["sonnet_agy", "sonnet_claude_code"].map((id) => `[roles.worker.fallbacks.${id}]\nremove = true`);
  const { home, cacheHome } = createIsolatedHome(harness, `${[AGY_MODELS, ...oneCandidate, binding(REMOTE_ID, "agy-helium", "agy_swap", "1")].join("\n")}\n`);
  updateOwnerQuoteCache({ cacheDir: join(cacheHome, "orca-board", "owner-quote"), roots: [] });
  const tailscale = writeFakeTailscale(harness.root);
  server = await startIsolatedServer(home, breakablePorts(harness.spawn), { ORCA_TAILSCALE_BIN: tailscale.bin });
  await vi.waitFor(() => { expect(tailscale.calls(), "后台找的是假的 tailscale，不是这台机器上真的").toContain("status --json"); }, SETTLE);
  ({ groupId } = await startGroup(server));
});

afterAll(runCleanups);

/** 每次用一个新的工作目录，上一次没撤干净的不挡这一次。 */
async function spawnBroken(how: Broken, extra: Readonly<Record<string, unknown>> = {}): Promise<ApiResult & { readonly shownTree: string }> {
  spawnCount += 1;
  const tag = `wk-${String(spawnCount)}`;
  broken = how;
  const worktree = { originUrl: ORIGIN_URL, repoPath: "/home/path-owner/repos/app", worktreePath: `/home/path-owner/trees/${tag}`, branch: `feat/${tag}`, baseRef: "origin/main" };
  const res = await spawn(server, groupId, workerBody({ name: tag, worktree, ...extra })).finally(() => { broken = {}; });
  return { ...res, shownTree: `~/trees/${tag}` };
}

const tracesIn = (text: string, traces: readonly string[]): readonly string[] => traces.filter((trace) => text.includes(trace));

function backendLogs(): string {
  const dir = server.config.paths.logDir;
  return readdirSync(dir, { recursive: true, encoding: "utf8" })
    .filter((file) => file.endsWith(".jsonl")).map((file) => readFileSync(join(dir, file), "utf8")).join("");
}

/** 共享文档（连同每一次写入）和日志文件里找到的原文；先确认查的确实是这个组、这个后台写下的失败。 */
function storedLeaks(loggedEvents: readonly string[]): { readonly docs: readonly string[]; readonly logs: readonly string[] } {
  const docs = JSON.stringify([[...harness.core.docs], harness.core.docSets]);
  const logs = backendLogs();
  expect(docs).toContain(groupId);
  for (const event of loggedEvents) expect(logs).toContain(event);
  return { docs: tracesIn(docs, RAW_TRACES), logs: tracesIn(logs, [...RAW_TRACES, ...HOME_TRACES]) };
}

it("后半段任何一步坏了：起不来，返回、花名册和后台日志都不带原文", async () => {
  const commit = "a".repeat(40);
  const pretests = { workflowNode: "implement", pretests: { repoPath: "/home/path-owner/repos/app", pretestsCommit: commit, headCommit: commit } };
  const commands: readonly (readonly [step: string, part: RegExp, extra?: Readonly<Record<string, unknown>>])[] = [
    ["核对模型", /^agy models/u], ["核对预写测试", /rev-parse/u, pretests], ["建角色目录", /^mktemp /u], ["改权限", /^chmod .*\/orca-role\./u], ["读 PATH", /^printenv PATH$/u],
  ];
  const attempts: readonly { readonly step: string; readonly how: Broken; readonly extra?: Readonly<Record<string, unknown>> }[] = [
    ...commands.flatMap(([step, part, extra]) => Object.entries(REPLIES).map(([mode, reply]) => ({ step: `${step} ${mode}`, how: { exec: { part, reply } }, ...(extra !== undefined ? { extra } : {}) }))),
    ...(["write", "run", "roster", "send"] as const).map((call) => ({ step: call, how: { calls: [call] } })),
    { step: "停在弹框上", how: { blocked: true } },
  ];
  // 这两条命令只看退出码，或者拿到什么 PATH 就用什么：stdout 乱照旧起得来。
  const stillStarts = ["改权限 stdout 是乱文字", "读 PATH stdout 是乱文字"];
  const started: string[] = [];
  const leaked: string[] = [];
  for (const { step, how, extra } of attempts) {
    const res = await spawnBroken(how, extra);
    if (res.status === 200) started.push(step);
    if (tracesIn(res.text, [...RAW_TRACES, ...HOME_TRACES]).length > 0) leaked.push(step);
  }
  expect(started).toEqual(stillStarts);
  expect({ leaked, ...storedLeaks(["work_group_spawn_rollback_roster_failed"]) }).toEqual({ leaked: [], docs: [], logs: [] });
});

it("起失败又没撤干净：说明里留下的目录写成 ~/…，返回、花名册和后台日志都不带原文", async () => {
  const seen: Record<string, unknown> = {};
  const stuck: Readonly<Record<string, Broken>> = {
    "终端停不掉": { blocked: true, calls: ["kill"] },
    "工作目录删不掉，退非 0": { blocked: true, exec: { part: /worktree remove/u, reply: { code: 73, stderr: `${RAW}\n` } } },
    "工作目录和角色目录都删不掉，抛异常": { blocked: true, exec: { part: /worktree remove|^rm -rf -- \/tmp\/orca-role/u, reply: THROWN } },
  };
  for (const [name, how] of Object.entries(stuck)) {
    const res = await spawnBroken(how);
    seen[name] = { status: res.status, saysWhere: res.text.includes(`worktree ${res.shownTree}`), leaked: tracesIn(res.text, [...RAW_TRACES, ...HOME_TRACES]) };
  }
  // 终端一起来就结束时会顺手清角色目录：清不掉照旧算起成了，只写一条日志。
  const ended = await spawnBroken({ ended: true, exec: { part: /^rm -rf -- \/tmp\/orca-role/u, reply: THROWN } }, { prompt: undefined });
  expect(ended.status, ended.text).toBe(200);
  const clean = { status: 503, saysWhere: true, leaked: [] };
  const events = ["spawn_rollback_terminal", "spawn_rollback_worktree", "spawn_rollback_dir", "role_dir_cleanup"].map((what) => `work_group_${what}_failed`);
  expect({ ...seen, ...storedLeaks(events) }).toEqual({ ...Object.fromEntries(Object.keys(stuck).map((name) => [name, clean])), docs: [], logs: [] });
});
