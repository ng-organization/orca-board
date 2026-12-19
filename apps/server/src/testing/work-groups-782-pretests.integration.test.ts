// 验收测试：#782 标准 1——预写测试被改过时，判单节点拒绝放行（流程表 judge / implement 节点上的 pretests_unchanged）。
// 在临时真仓库里真跑 git（所以是 integration）：
//   base → P（验收的预写测试提交：新增 apps/x/new.test.ts、修改 apps/x/old.test.ts）→ 工人在 P 之上的各种提交。
// 规则：P 相对它父提交新增 / 修改的文件就是受保护的预写测试；它们在 headCommit 下的 git blob 须与 P 下一字不差，
// 改了、删了、改名了都算动过——拒绝放行，并在原因里列出被动过的预写测试路径。P 之外的文件（实现代码、新加的测试）不管。
//
// #782 新增约定（工人照此实现）：
// - apps/server/src/service/work-group-node-checks.ts 导出独立的流程节点检查函数：
//     checkPretestsUnchanged(
//       deps: { client: Pick<HerdrClientPort, "execOnMachine"> },
//       input: {
//         machine: string;         // 仓库所在设备："m1" = 主控机本机（execOnMachine 带 onLocalCore: true），否则为 herdr-core 设备名
//         repoPath: string;        // 该设备上的仓库目录
//         pretestsCommit: string;  // 预写测试提交
//         headCommit: string;      // 待判的工人提交
//       },
//     ): Promise<{ ok: true } | { ok: false; reason: string; message: string }>
//   git 一律经 deps.client.execOnMachine 在 input.machine 上跑；查不到提交（无法核对）也算不过。失败时 message 列出被动过的预写测试路径。
// - POST /work-groups/{groupId}/spawn 带 workflowNode: "judge" 与 pretests: { repoPath, pretestsCommit, headCommit } 时，
//   起验收前在目标设备上做同一项核对，不过即拒派（4xx）并点名 pretests_unchanged 与被动过的文件（见 work-groups-782-gates.test.ts）。
import { spawnSync, execFileSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { afterAll, afterEach, beforeAll, describe, expect, it } from "vitest";
import { z } from "zod";
import { fakeHcExecResult } from "../adapters/herdr-exec-test-fixture.ts";
import type { HerdrClientPort, HerdrExecResult, RemoteExecParams } from "../adapters/herdr-types.ts";
import { boot, runCleanups, startGroup } from "./work-groups-805-test-fixture.ts";
import type { FakeWorkGroupCore } from "./work-groups-805-core-test-fixture.ts";
import { createSpawnHarness, expectRefused, spawn, spawnOk, workerBody, type SpawnHarness } from "./work-groups-855-test-fixture.ts";

afterEach(runCleanups);

const NEW_TEST = "apps/x/new.test.ts";
const OLD_TEST = "apps/x/old.test.ts";
const RENAMED_TEST = "apps/x/renamed.test.ts";
const GIT_IDENTITY = {
  GIT_AUTHOR_NAME: "orca-test", GIT_AUTHOR_EMAIL: "orca-test@example.invalid",
  GIT_COMMITTER_NAME: "orca-test", GIT_COMMITTER_EMAIL: "orca-test@example.invalid",
};
const AGY_TOML = '[ai_programs.agy]\nmodel_check_command = ["agy", "models", "--plain"]\n';

interface PretestRepo {
  readonly path: string;
  readonly pretests: string;
  readonly clean: string;
  readonly edited: string;
  readonly deleted: string;
  readonly renamed: string;
}

/** 子进程环境：去掉外层带进来的 GIT_*（比如在 git 钩子里跑测试时的 GIT_DIR），只留一次性身份。 */
function gitEnv(): NodeJS.ProcessEnv {
  return { ...Object.fromEntries(Object.entries(process.env).filter(([key]) => !key.startsWith("GIT_"))), ...GIT_IDENTITY };
}

function git(repo: string, ...args: readonly string[]): string {
  return execFileSync("git", ["-C", repo, ...args], { env: gitEnv(), encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] }).trim();
}

function put(repo: string, path: string, text: string): void {
  mkdirSync(dirname(join(repo, path)), { recursive: true });
  writeFileSync(join(repo, path), text, "utf8");
}

function commit(repo: string, message: string): string {
  git(repo, "add", "-A");
  git(repo, "commit", "-q", "-m", message);
  return git(repo, "rev-parse", "HEAD");
}

function buildPretestRepo(root: string): PretestRepo {
  const path = join(root, "repo");
  mkdirSync(path, { recursive: true });
  git(path, "init", "-q");
  put(path, "src/app.ts", "export const app = 1;\n");
  put(path, OLD_TEST, "it('old', () => {});\n");
  commit(path, "base");
  put(path, NEW_TEST, "it('new acceptance', () => {});\n");
  put(path, OLD_TEST, "it('old', () => {});\nit('old extended', () => {});\n");
  const pretests = commit(path, "test: pre-written acceptance tests");
  put(path, "src/impl.ts", "export const impl = 2;\n");
  put(path, "apps/x/extra.test.ts", "it('worker adds its own test', () => {});\n");
  const clean = commit(path, "feat: implement");
  put(path, NEW_TEST, "it('new acceptance', () => {}); \n");
  const edited = commit(path, "feat: loosen the acceptance test by one char");
  git(path, "checkout", "-q", "--detach", pretests);
  git(path, "rm", "-q", OLD_TEST);
  const deleted = commit(path, "feat: drop a pre-written test");
  git(path, "checkout", "-q", "--detach", pretests);
  git(path, "mv", NEW_TEST, RENAMED_TEST);
  const renamed = commit(path, "feat: rename a pre-written test");
  return { path, pretests, clean, edited, deleted, renamed };
}

/** 把 machine.exec 的 argv 真在本机跑一遍（仓库是本机临时目录），结果按 herdr-core 端口的形状交回。 */
function runLocally(params: RemoteExecParams): HerdrExecResult {
  const [bin = "", ...args] = params.argv;
  const out = spawnSync(bin, args, {
    env: gitEnv(),
    ...(params.cwd !== undefined ? { cwd: params.cwd } : {}),
    ...(params.inputBase64 !== undefined ? { input: Buffer.from(params.inputBase64, "base64") } : {}),
    timeout: params.timeoutSeconds * 1000,
  });
  return fakeHcExecResult({ stdout: out.stdout, stderr: out.stderr, code: out.status });
}

interface ExecRecord {
  readonly machine: string;
  readonly argv: readonly string[];
}

function touchesRepo(params: RemoteExecParams, repo: string): boolean {
  return params.argv.some((arg) => arg.includes(repo)) || (params.cwd ?? "").startsWith(repo);
}

type CheckFn = (...args: unknown[]) => Promise<unknown>;

async function loadCheckPretestsUnchanged(): Promise<CheckFn> {
  const url = new URL("../service/work-group-node-checks.ts", import.meta.url);
  if (!existsSync(url)) throw new Error("#782 待实现：apps/server/src/service/work-group-node-checks.ts 还不存在（缺 checkPretestsUnchanged）");
  const mod: unknown = await import(url.href);
  const fn: unknown = typeof mod === "object" && mod !== null ? Reflect.get(mod, "checkPretestsUnchanged") : undefined;
  if (typeof fn !== "function") throw new Error("checkPretestsUnchanged 没有从 work-group-node-checks.ts 导出");
  return async (...args) => {
    const out: unknown = await Promise.resolve(Reflect.apply(fn, undefined, args));
    return out;
  };
}

const CheckResultSchema = z.looseObject({ ok: z.boolean(), message: z.string().optional() });

let root = "";
let repo: PretestRepo;

beforeAll(() => {
  root = mkdtempSync(join(tmpdir(), "orca-wg-782-"));
  repo = buildPretestRepo(root);
});

afterAll(() => {
  rmSync(root, { recursive: true, force: true });
});

describe("#782 标准1：独立的流程节点检查函数 checkPretestsUnchanged（真 git，经 execOnMachine 在仓库所在设备上跑）", () => {
  async function check(headCommit: string, pretestsCommit: string = repo.pretests) {
    const execs: ExecRecord[] = [];
    const client: Pick<HerdrClientPort, "execOnMachine"> = {
      execOnMachine: (params) => {
        execs.push({ machine: params.onLocalCore === true ? "m1" : params.machineName, argv: [...params.argv] });
        return Promise.resolve(runLocally(params));
      },
    };
    const run = await loadCheckPretestsUnchanged();
    const result = CheckResultSchema.parse(await run({ client }, { machine: "box2", repoPath: repo.path, pretestsCommit, headCommit }));
    return { result, execs };
  }

  it("预写测试一字未改（工人只加实现代码和自己的新测试）时放行，git 在仓库所在设备 box2 上跑", async () => {
    const { result, execs } = await check(repo.clean);
    expect(result.ok, result.message).toBe(true);
    expect(execs.length, "须真经 execOnMachine 跑 git 核对").toBeGreaterThan(0);
    expect(execs.filter((e) => e.machine !== "box2"), "git 只在仓库所在设备上跑").toEqual([]);
  });

  it("headCommit 就是预写测试提交本身时放行", async () => {
    expect((await check(repo.pretests)).result.ok).toBe(true);
  });

  const TAMPERED: readonly { readonly label: string; readonly head: () => string; readonly path: string }[] = [
    { label: "改了一个字符", head: () => repo.edited, path: NEW_TEST },
    { label: "删掉", head: () => repo.deleted, path: OLD_TEST },
    { label: "改名", head: () => repo.renamed, path: NEW_TEST },
  ];

  for (const tampered of TAMPERED) {
    it(`预写测试被${tampered.label}时拒绝放行，原因里列出被动过的 ${tampered.path}`, async () => {
      const { result } = await check(tampered.head());
      expect(result.ok).toBe(false);
      expect(result.message ?? "", "须列出被动过的预写测试路径").toContain(tampered.path);
    });
  }

  it("预写测试提交在仓库里查不到时无法核对，也不放行", async () => {
    expect((await check(repo.clean, "0".repeat(40))).result.ok).toBe(false);
  });
});

/** 真后台：仓库相关的 machine.exec 真跑 git，其余交给 #855 假设备。 */
async function bootWithRealRepo(h: SpawnHarness) {
  const real: ExecRecord[] = [];
  const base = h.spawn.client;
  const ports: Pick<FakeWorkGroupCore, "client" | "dispatch"> = {
    client: {
      ...base,
      execOnMachine: (params) => {
        if (!touchesRepo(params, repo.path)) return base.execOnMachine(params);
        real.push({ machine: params.onLocalCore === true ? "m1" : params.machineName, argv: [...params.argv] });
        return Promise.resolve(runLocally(params));
      },
    },
    dispatch: h.spawn.dispatch,
  };
  const { server } = await boot(h, AGY_TOML, ports);
  const { groupId } = await startGroup(server);
  spawnOk(await spawn(server, groupId, workerBody({ name: "wk-782", ticket: 782 })), "worker spawn");
  return { server, groupId, real };
}

function judgeBody(headCommit: string): Record<string, unknown> {
  return {
    role: "verifier", name: "vf-782", ticket: 782, workflowNode: "judge",
    pretests: { repoPath: repo.path, pretestsCommit: repo.pretests, headCommit },
  };
}

describe("#782 标准1：经 workGroups.spawn 以 workflowNode: \"judge\" 起验收", () => {
  it("预写测试没被改时放行起验收，且确实在仓库上跑了 git 核对", async () => {
    const h = await createSpawnHarness();
    const { server, groupId, real } = await bootWithRealRepo(h);
    spawnOk(await spawn(server, groupId, judgeBody(repo.clean)), "verifier spawn at judge node");
    expect(h.spawn.started()).toHaveLength(2);
    expect(real.length, "judge 节点须真跑 git 核对预写测试").toBeGreaterThan(0);
  });

  it("预写测试被改过时拒派验收，点名 pretests_unchanged 与被改的文件，不起验收终端", async () => {
    const h = await createSpawnHarness();
    const { server, groupId } = await bootWithRealRepo(h);
    const res = await spawn(server, groupId, judgeBody(repo.edited));
    expectRefused(res, "judge with tampered pretests", /pretests_unchanged/u);
    expect(res.text, "须列出被改的预写测试路径").toContain(NEW_TEST);
    expect(h.spawn.started(), "只有先前的工人终端").toHaveLength(1);
  });
});
