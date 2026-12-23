// 缺陷回归（#1424 第 10 条）：建工作目录失败时，返回和日志不带命令的原始输出、异常原文、仓库地址里的账号和令牌、
// 设备上的家目录，但仍说得清是哪一步、退出码或原因码。邮箱、账号、令牌、路径全是编的。
import { describe, expect, it, vi } from "vitest";
import { fakeHcExecResult, type FakeHcExecOutput } from "../../adapters/herdr-exec-test-fixture.ts";
import { HerdrRpcError } from "../../adapters/herdr-connection.ts";
import { HerdrTerminalSchema, type HerdrTerminal } from "../../adapters/herdr-types.ts";
import { createNoopLogger } from "../../adapters/logger.ts";
import { cleanupWorkGroupWorktree, provisionWorkGroupWorktree, type ProvisionWorkGroupWorktreeInput, type WorktreeDeps } from "../work-group-worktree.ts";

const RAW = "raw-text raw-owner@example.com /home/raw-owner/private https://raw-owner:raw-token@example.com/x/y.git";
const PRIVATE = /raw-|\/home\/|\/Users\//u;
const ORIGIN = "https://raw-owner:raw-token@example.com/acme/app.git";
const INPUT: ProvisionWorkGroupWorktreeInput = {
  machine: "box2", repoPath: "/home/raw-owner/repos/app", originUrl: ORIGIN, worktreePath: "/home/raw-owner/trees/w1",
  branch: "feat/x", base: { kind: "new_branch", baseRef: "origin/main" },
};
const thrown = new Error(`connect failed: ${RAW}`);

type Reply = FakeHcExecOutput | Error;
interface Ports {
  /** 命令行里含有这段文字时改用这个应答，先写的先算。 */
  readonly exec?: readonly (readonly [part: string, reply: Reply])[];
  readonly run?: Error;
  readonly wait?: Error | { readonly ended: boolean; readonly reason: string; readonly exit_code: number | null };
  readonly kill?: Error;
  readonly remove?: Error;
}

const settle = <T>(reply: T | Error): Promise<T> => reply instanceof Error ? Promise.reject(reply) : Promise.resolve(reply);
const terminal = (): HerdrTerminal => HerdrTerminalSchema.parse({ address: "box2/t9", argv: ["git"], cwd: "/", state: "live", created_ms: 0 });

function rig(ports: Ports) {
  const logger = createNoopLogger();
  const warn = vi.spyOn(logger, "warn");
  const deps: WorktreeDeps = {
    logger,
    client: {
      execOnMachine: async ({ argv }) => {
        const command = argv.join(" ");
        const found = ports.exec?.find(([part]) => command.includes(part))?.[1];
        return fakeHcExecResult(await settle<FakeHcExecOutput>(found ?? (command.includes("get-url") ? { stdout: `${ORIGIN}\n` } : {})));
      },
      waitTerminal: async ({ terminal: address }) => ({ terminal: address ?? "", ...(await settle(ports.wait ?? { ended: true, reason: "exit", exit_code: 0 })) }),
    },
    dispatch: {
      runTerminal: () => settle(ports.run ?? terminal()),
      killTerminal: () => settle(ports.kill ?? terminal()),
      removeTerminal: (params) => settle(ports.remove ?? { removed: params.terminal }),
    },
  };
  return { deps, warn };
}

const NO_REPO: Ports["exec"] = [["get-url", { code: 128, stderr: RAW }], ["test -e", { code: 1 }]];
const SLOW_CLONE: Ports["exec"] = [...NO_REPO, ["git clone", { timedOut: true, stderr: RAW }]];
const RESUME: Partial<ProvisionWorkGroupWorktreeInput> = { base: { kind: "remote_branch" } };

interface StepCase {
  readonly step: string;
  readonly reason: string;
  readonly part: string;
  readonly before?: Ports["exec"];
  readonly patch?: Partial<ProvisionWorkGroupWorktreeInput>;
}
const STEPS: readonly StepCase[] = [
  { step: "test -e", reason: "repo_check_failed", part: "test -e", before: [["get-url", { code: 128, stderr: RAW }]] },
  { step: "git clone", reason: "clone_failed", part: "git clone", before: NO_REPO },
  { step: "git fetch origin", reason: "fetch_failed", part: "fetch origin" },
  { step: "git worktree add", reason: "worktree_add_failed", part: "worktree add" },
  { step: "git show-ref", reason: "branch_check_failed", part: "show-ref", patch: RESUME },
  { step: "git merge-base", reason: "branch_check_failed", part: "merge-base", patch: RESUME },
  { step: "git fetch fast-forward", reason: "fetch_failed", part: "refs/heads/feat/x:", patch: RESUME },
];

async function refusal(ports: Ports, patch: Partial<ProvisionWorkGroupWorktreeInput> = {}) {
  const { deps, warn } = rig(ports);
  const result = await provisionWorkGroupWorktree(deps, { ...INPUT, ...patch });
  if (result.ok) throw new Error("这一步坏了应当建不成");
  expect(JSON.stringify([result, warn.mock.calls]), "返回或日志里带出了原文").not.toMatch(PRIVATE);
  return result;
}

describe("建工作目录没成时，说明只写哪一步和退出码或原因码", () => {
  it("对照：都正常时建得成", async () => {
    expect(await provisionWorkGroupWorktree(rig({}).deps, INPUT)).toMatchObject({ ok: true });
    expect(await provisionWorkGroupWorktree(rig({}).deps, { ...INPUT, ...RESUME })).toMatchObject({ ok: true });
  });

  it.each(STEPS)("$step 退非 0", async ({ step, reason, part, before = [], patch }) => {
    const result = await refusal({ exec: [...before, [part, { code: 73, stderr: RAW, stdout: RAW }]] }, patch);
    expect(result.reason).toBe(reason);
    expect(result.message).toContain(step);
    expect(result.message).toContain("exit code 73");
  });

  it.each([{ step: "git remote get-url", part: "get-url" }, ...STEPS])("$step 抛异常", async (item) => {
    const { step, part, before = [], patch }: { step: string; part: string; before?: Ports["exec"]; patch?: StepCase["patch"] } = item;
    const result = await refusal({ exec: [...before, [part, thrown]] }, patch);
    expect(result.reason).toBe("exec_failed");
    expect(result.message).toContain(step.split(" ")[0]);
    expect(result.message).toContain("call_failed");
  });

  it.each(["machine_offline", "io", "unreachable", "config", "live", "name_taken", "invalid_template"])("抛的异常带已知的原因码 %s 时照写", async (kind) => {
    const result = await refusal({ exec: [["get-url", new HerdrRpcError(-32000, RAW, { kind })]] });
    expect(result.message).toContain(`: ${kind}`);
  });

  it("目录在，但读不到 origin", async () => {
    const result = await refusal({ exec: [["get-url", { code: 128, stderr: RAW }], ["test -e", { code: 0 }]] });
    expect(result.reason).toBe("existing_repo_invalid");
    expect(result.message).toContain("exit code 128");
    expect(result.message).toContain("~/repos/app");
  });

  it.each(["https://raw-owner:raw-token@example.com/other/app.git", "raw-owner@example.com:other/app.git", "/home/raw-owner/mirror.git", RAW])(
    "设备上的仓库地址跟登记的对不上：%s", async (address) => {
      const result = await refusal({ exec: [["get-url", { stdout: `${address}\n` }]] });
      expect(result.reason).toBe("origin_mismatch");
      expect(result.message).toContain("differs from the one registered for the project");
    },
  );

  it.each(["/home/raw-owner/app.git", "-raw-token", "https://raw-owner:raw-token@"])("登记的地址本身不能用：%s", async (originUrl) => {
    expect((await refusal({}, { originUrl })).reason).toBe("invalid_origin_url");
  });
});

describe("克隆太久、改到临时终端里等时", () => {
  it.each<{ readonly title: string; readonly ports: Ports; readonly reason: string; readonly says: readonly string[] }>([
    { title: "起不来", ports: { run: thrown }, reason: "clone_terminal_start_failed", says: ["call_failed"] },
    { title: "等的时候抛异常，清理也失败", ports: { wait: thrown, kill: thrown, remove: thrown }, reason: "clone_terminal_wait_failed", says: ["call_failed", "killTerminal: call_failed", "removeTerminal: call_failed"] },
    { title: "克隆退非 0，结束原因是自由文字", ports: { wait: { ended: true, reason: RAW, exit_code: 6 } }, reason: "clone_failed", says: ["exit_code=6"] },
    { title: "克隆退非 0，结束原因是一个不认得的词", ports: { wait: { ended: true, reason: "raw-owner", exit_code: 6 } }, reason: "clone_failed", says: ["exit_code=6"] },
    { title: "克隆退非 0，结束原因认得", ports: { wait: { ended: true, reason: "exit", exit_code: 6 } }, reason: "clone_failed", says: ["exit_code=6", "reason=exit"] },
    { title: "克隆成了，清理失败", ports: { remove: new HerdrRpcError(-32000, RAW, { kind: "live" }) }, reason: "clone_terminal_cleanup_failed", says: ["removeTerminal: live"] },
  ])("$title", async ({ ports, reason, says }) => {
    const result = await refusal({ ...ports, exec: SLOW_CLONE });
    expect(result.reason).toBe(reason);
    for (const part of says) expect(result.message).toContain(part);
  });
});

it.each<{ readonly how: string; readonly reply: Reply; readonly code: string }>([
  { how: "退非 0", reply: { code: 73, stderr: RAW }, code: "exit code 73" },
  { how: "抛异常", reply: thrown, code: "call_failed" },
])("不备份的标记没打上（$how）：工作目录照建，告警里不带原文和家目录", async ({ reply, code }) => {
  const { deps, warn } = rig({ exec: [["uname", { stdout: "Darwin\n" }], ["tmutil", reply]] });
  expect(await provisionWorkGroupWorktree(deps, INPUT)).toMatchObject({ ok: true });
  expect(warn).toHaveBeenCalledTimes(1);
  const logged = JSON.stringify(warn.mock.calls);
  expect(logged).toContain("work_group_time_machine_exclusion_failed");
  expect(logged).toContain(code);
  expect(logged).toContain("~/trees");
  expect(logged).not.toMatch(PRIVATE);
});

it.each(["test -e", "status --porcelain", "worktree remove"])("收回工作目录时 %s 退非 0：抛的报错不带原文", async (part) => {
  const { deps } = rig({ exec: [[part, { code: 73, stderr: RAW }]] });
  const cleaning = cleanupWorkGroupWorktree(deps, INPUT);
  await expect(cleaning).rejects.toThrow("exit code 73");
  await expect(cleaning).rejects.not.toThrow(PRIVATE);
});
