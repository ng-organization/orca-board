// 验收测试（标准 1、2、4、5）：预写测试核对按文件分两种——严格文件一字不许改，共享夹具放行向后兼容的扩展。
// 这里只证明「接上了」：临时目录里的真仓库真跑 git，走 checkPretestsUnchanged 与 workGroups.spawn 两条路；
// 哪些改动算兼容、哪些不算，全在纯函数的单测里（../service/pretests-fixture-compat.*.test.ts）。
//
// 仓库：base → pretests（预写提交）→ compatible（夹具只做兼容扩展，另加实现代码和新测试）→ tampered（动严格文件，并对夹具删、改名、换模式、换链接）；
// 另有 broken：从 pretests 分出去，夹具改了断言期望值。
import { execFileSync, spawnSync } from "node:child_process";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, renameSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { updateOwnerQuoteCache } from "@orca-board/leak-scan";
import { afterAll, afterEach, beforeAll, expect, it, vi } from "vitest";
import { loadServerConfig } from "../adapters/config.ts";
import { fakeHcExecResult } from "../adapters/herdr-exec-test-fixture.ts";
import type { HerdrClientPort, HerdrExecResult, RemoteExecParams } from "../adapters/herdr-types.ts";
import { startServer, type RunningServer } from "../index.ts";
import { SAMPLE, applyEdits, type Edit } from "../service/pretests-fixture-compat-test-fixture.ts";
import { checkPretestsUnchanged, type PretestsCheckResult } from "../service/work-group-node-checks.ts";
import { runCleanups, startGroup } from "./work-groups-805-test-fixture.ts";
import { createSpawnHarness, expectRefused, spawn, spawnOk, workerBody, type SpawnHarness } from "./work-groups-855-test-fixture.ts";
import { isolatedGitEnv } from "./work-groups-supervisor-git-test-fixture.ts";

const SCENE_FIXTURE = "apps/x/scene-test-fixture.ts";
const ACCEPT_TEST = "apps/x/accept.test.ts";
/** 共享夹具：四种命名各一个（scene 用真实写法的样例，其余一行）。 */
const LOOSE = [SCENE_FIXTURE, "apps/x/fixture.ts", "apps/x/render-fixture.tsx", "apps/x/ci-test-helpers.ts", "apps/x/test-fixtures/rows.ts"] as const;
/** 严格文件：测试文件（名字里带 fixture / test-helper 也算）、非 .ts(x) 的夹具数据、快照、名字不合的普通 .ts。 */
const STRICT = [
  ACCEPT_TEST, "apps/x/scene-test-fixture.test.ts", "apps/x/ci-test-helper.test.tsx", "apps/x/test-fixtures/rows.test.ts",
  "apps/x/test-fixtures/rows.json", "apps/x/rows-fixture.json", "apps/x/__snapshots__/rows.test.ts.snap", "apps/x/fixture-loader.ts",
] as const;
const DELETED = "apps/x/deleted-fixture.ts";
const RENAMED = "apps/x/renamed-fixture.ts";
const EXECUTABLE = "apps/x/executable-fixture.ts";
const LINKED = "apps/x/linked-fixture.ts";
const ONE_LINE = "export const rows = 1;\n";

const COMPATIBLE_EDITS: readonly Edit[] = [
  ['  readonly mode: "ok" | "fail";\n', '  readonly mode: "ok" | "fail";\n  /** 回包前先等多久；**可选。**不写就不等。 */\n  readonly sleepMs?: number;\n'],
  ["    code,\n", "    code,\n    ...(behavior.sleepMs !== undefined ? { ms: behavior.sleepMs } : {}),\n"],
];

let root = "";
let repo = "";
const shas = { pretests: "", compatible: "", tampered: "", broken: "" };

function git(...args: readonly string[]): string {
  return execFileSync("git", ["-C", repo, ...args], { env: isolatedGitEnv(), encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] }).trim();
}

function put(files: Readonly<Record<string, string>>): void {
  for (const [path, text] of Object.entries(files)) {
    mkdirSync(dirname(join(repo, path)), { recursive: true });
    writeFileSync(join(repo, path), text, "utf8");
  }
}

function commitAll(message: string): string {
  git("add", "-A");
  git("commit", "-q", "-m", message);
  return git("rev-parse", "HEAD");
}

const each = (paths: readonly string[], text: string): Record<string, string> => Object.fromEntries(paths.map((path) => [path, text]));

beforeAll(() => {
  root = realpathSync(mkdtempSync(join(tmpdir(), "orca-pretests-fixture-")));
  repo = join(root, "repo");
  mkdirSync(repo);
  git("init", "-q");
  put({ "src/app.ts": "export const app = 1;\n" });
  commitAll("base");
  put({ ...each([...LOOSE, ...STRICT, DELETED, RENAMED, EXECUTABLE, LINKED], ONE_LINE), [SCENE_FIXTURE]: SAMPLE });
  shas.pretests = commitAll("test: pre-written tests");

  put({
    ...each(LOOSE, `// 注释\n${ONE_LINE}export const extra = 2;\n`),
    [SCENE_FIXTURE]: applyEdits(SAMPLE, COMPATIBLE_EDITS),
    "src/impl.ts": "export const impl = 2;\n",
    "apps/x/extra.test.ts": "it('worker adds its own test', () => {});\n",
  });
  shas.compatible = commitAll("feat: implement and extend shared fixtures");

  // 严格文件都只多一个字符（空行）：换成共享夹具本来能放行。
  put(each(STRICT, `${ONE_LINE}\n`));
  rmSync(join(repo, DELETED));
  renameSync(join(repo, RENAMED), join(repo, "apps/x/other-fixture.ts"));
  chmodSync(join(repo, EXECUTABLE), 0o755);
  rmSync(join(repo, LINKED));
  symlinkSync("fixture.ts", join(repo, LINKED));
  shas.tampered = commitAll("feat: touch strict files");

  git("checkout", "-q", "--detach", shas.pretests);
  put({ [SCENE_FIXTURE]: applyEdits(SAMPLE, [["toBe(409)", "toBe(200)"]]) });
  shas.broken = commitAll("feat: loosen the shared fixture");
});

afterAll(() => {
  rmSync(root, { recursive: true, force: true });
});
const servers: RunningServer[] = [];
afterEach(async () => {
  // 先停后台，再让共用夹具删它的数据目录。
  for (const server of servers.splice(0)) await server.stop();
  await runCleanups();
});

const answered = new Map<string, HerdrExecResult>();

/** 把 machine.exec 的命令真在本机临时仓库上跑一遍；仓库建好后不再变，同一条命令只真跑一次。 */
function runLocally(params: RemoteExecParams): HerdrExecResult {
  const key = JSON.stringify([params.argv, params.inputBase64 ?? null]);
  const result = answered.get(key) ?? execLocally(params);
  answered.set(key, result);
  return result;
}

function execLocally(params: RemoteExecParams): HerdrExecResult {
  const [bin = "", ...args] = params.argv;
  const input = params.inputBase64 === undefined ? {} : { input: Buffer.from(params.inputBase64, "base64") };
  const out = spawnSync(bin, args, { env: isolatedGitEnv(), timeout: params.timeoutSeconds * 1000, ...input });
  return fakeHcExecResult({ stdout: out.stdout, stderr: out.stderr, code: out.status });
}

const machineOf = (params: RemoteExecParams): string => (params.onLocalCore === true ? "m1" : params.machineName);

type Exec = (params: RemoteExecParams) => Promise<HerdrExecResult>;

function check(headCommit: string, machine = "box2", exec: Exec = (params) => Promise.resolve(runLocally(params))): Promise<PretestsCheckResult> {
  return checkPretestsUnchanged({ client: { execOnMachine: exec } }, { machine, repoPath: repo, pretestsCommit: shas.pretests, headCommit });
}

it("标准 2、4：各种命名的共享夹具只做兼容扩展时放行，新增测试文件和实现代码不影响；本机、远端都只在仓库所在设备上跑 git", async () => {
  for (const machine of ["box2", "m1"]) {
    const seen = new Set<string>();
    const result = await check(shas.compatible, machine, (params) => {
      seen.add(`${machineOf(params)} ${params.argv[0] ?? ""}`);
      return Promise.resolve(runLocally(params));
    });
    expect(result, machine).toEqual({ ok: true });
    expect([...seen]).toEqual([`${machine} git`]);
  }
});

it("标准 1、2：严格文件多一个字符就不过，夹具被删、改名、换模式、换成链接也不过；逐个列出路径，不连累做兼容扩展的夹具", async () => {
  const result = await check(shas.tampered);
  expect(result).toMatchObject({ ok: false, reason: "pretests_modified" });
  const message = result.ok ? "" : result.message;
  const touched = [...STRICT, DELETED, RENAMED, EXECUTABLE, LINKED];
  expect(touched.filter((path) => !message.includes(path)), "没列出来的").toEqual([]);
  expect(LOOSE.filter((path) => message.includes(path)), "不该列出来的").toEqual([]);
});

it("标准 3：夹具改了断言的期望值时不过，消息列出路径并点名是哪个函数", async () => {
  const result = await check(shas.broken);
  expect(result).toMatchObject({ ok: false, reason: "pretests_modified" });
  const message = result.ok ? "" : result.message;
  expect(message).toContain(SCENE_FIXTURE);
  expect(message).toContain("expectRefused");
});

/** 核对提交、列文件用的那几条命令；其余的都是在读文件内容。 */
function readsContent(params: RemoteExecParams): boolean {
  const args = params.argv.slice(params.argv.indexOf("-C") + 2);
  return !["rev-parse", "diff-tree", "ls-tree"].includes(args[0] ?? "") && !(args[0] === "cat-file" && args[1] === "commit");
}

it("标准 4：读夹具内容超时、截断、失败、抛错时都不放行（哪怕已经拿到的内容看着是兼容的）", async () => {
  const breakages: Readonly<Record<string, (real: HerdrExecResult) => Promise<HerdrExecResult>>> = {
    超时: ({ stdout, stderr, code }) => Promise.resolve(fakeHcExecResult({ stdout, stderr, code: code ?? null, timedOut: true })),
    截断: ({ stdout, stderr, code }) => Promise.resolve(fakeHcExecResult({ stdout, stderr, code: code ?? null, truncated: true })),
    失败: ({ stdout, stderr }) => Promise.resolve(fakeHcExecResult({ stdout, stderr, code: 128 })),
    抛错: () => Promise.reject(new Error("machine.exec connection lost")),
  };
  for (const [label, breakage] of Object.entries(breakages)) {
    let broken = 0;
    const result = await check(shas.compatible, "box2", (params) => {
      const real = runLocally(params);
      if (!readsContent(params)) return Promise.resolve(real);
      broken += 1;
      return breakage(real);
    });
    expect(broken, `${label}：要真的读过夹具内容`).toBeGreaterThan(0);
    expect(result.ok, label).toBe(false);
  }
});

const AGY_TOML = '[ai_programs.agy]\nmodel_check_command = ["agy", "models", "--plain"]\n';

/**
 * 起真后台，明写用假的 tailscale（共用的 boot() 传不进这个变量，后台就会去找本机真的那份）。
 * 假命令记下每次参数、只回「没登录」；起之前先核对配置认的是它，起来以后再核对它真被叫到。
 */
async function startBackend(h: SpawnHarness, client: HerdrClientPort): Promise<RunningServer> {
  const home = join(h.root, "judge-home");
  const fakeTailscale = join(home, "fake-tailscale");
  const callLog = join(home, "fake-tailscale-calls.txt");
  mkdirSync(join(home, "config"), { recursive: true });
  writeFileSync(join(home, "config", "orchestration.toml"), AGY_TOML, "utf8");
  writeFileSync(fakeTailscale, `#!/bin/sh\necho "$*" >> '${callLog}'\necho '{"BackendState":"NeedsLogin"}'\n`, { encoding: "utf8", mode: 0o755 });
  updateOwnerQuoteCache({ cacheDir: join(home, ".cache", "orca-board", "owner-quote"), roots: [] });
  const configOptions = { env: { ORCA_HOME: home, ORCA_PORT: "0", ORCA_TAILSCALE_BIN: fakeTailscale }, homeDir: home };
  expect(loadServerConfig(configOptions).tailscale.bin, "起后台之前：配置认的必须是假命令").toBe(fakeTailscale);
  const server = await startServer({
    sessionLocator: { locate: () => Promise.resolve({ kind: "empty" }) }, boardDistDir: "",
    configOptions, herdrClient: client, herdrDispatch: h.spawn.dispatch,
  });
  servers.push(server);
  await vi.waitFor(() => {
    expect(existsSync(callLog) ? readFileSync(callLog, "utf8").trim().split("\n") : [], "后台问的是假命令").toContain("status --json");
  }, { timeout: 3_000, interval: 20 });
  return server;
}

/** 真后台 + 假设备：碰临时仓库的命令真跑 git，其余交给假设备；先起好一个工人，再以 judge 节点起验收。 */
async function spawnJudge(h: SpawnHarness, headCommit: string) {
  const base = h.spawn.client;
  const execOnMachine: Exec = (params) => (params.argv.includes(repo) ? Promise.resolve(runLocally(params)) : base.execOnMachine(params));
  const server = await startBackend(h, { ...base, execOnMachine });
  const { groupId } = await startGroup(server);
  spawnOk(await spawn(server, groupId, workerBody()), "worker spawn");
  return spawn(server, groupId, {
    role: "verifier", name: "vf-855", ticket: 855, workflowNode: "judge",
    pretests: { repoPath: repo, pretestsCommit: shas.pretests, headCommit },
  });
}

it("标准 5：judge 节点起验收，夹具只做兼容扩展时放行", async () => {
  const h = await createSpawnHarness();
  spawnOk(await spawnJudge(h, shas.compatible), "verifier spawn at judge node");
  expect(h.spawn.started()).toHaveLength(2);
});

it("标准 5：judge 节点起验收，夹具有不兼容改动时拒派并点名文件，不起验收终端", async () => {
  const h = await createSpawnHarness();
  const res = await spawnJudge(h, shas.broken);
  expectRefused(res, "judge with an incompatible fixture change", /pretests_unchanged/u);
  expect(res.text).toContain(SCENE_FIXTURE);
  expect(h.spawn.started(), "只有先前的工人终端").toHaveLength(1);
});
