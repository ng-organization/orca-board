/** 检查入口的判断：外部依赖全部换成假的，不起进程。 */
import { join } from "node:path";
import { expect, it } from "vitest";
import { checkGhInvocation, runGhWrapper, type GuardDeps } from "../../check-outbound-github.ts";

const BOUND = "fake-new-org/fake-repo";
const OLD = "fake-old-org/fake-repo";
const OTHER = "other-org/other-repo";
const FAKE_DIR = "/nonexistent/orca-gh-decision";
const COMMENT = ["issue", "comment", "1", "-b", "hello"] as const;

function stubDeps(overrides: Partial<GuardDeps> = {}, env: GuardDeps["env"] = {}): GuardDeps {
  return {
    homeDir: FAKE_DIR,
    cwd: FAKE_DIR,
    stdinIsTTY: true,
    readStdinBytes: () => Promise.reject(new Error("不该读标准输入")),
    readFileBytes: () => Promise.reject(new Error("不该读文件")),
    checkPrivateConfigReadable: () => Promise.resolve(null),
    checkCwdRemote: () => Promise.resolve(null),
    runGitleaksStdin: () => Promise.resolve({ kind: "clean" }),
    checkOwnerQuotes: () => ({ kind: "clean" }),
    findRealGh: () => Promise.resolve("/usr/bin/gh"),
    execRealGh: () => Promise.reject(new Error("不该调真 gh")),
    ...overrides,
    env: { ORCA_BOARD_PRIVATE_GITLEAKS: join(FAKE_DIR, "private.toml"), ...env },
  };
}

// check:deps 不许单测引用 tools/guard 下的夹具，所以这两个断言在这里另写一份内存版。
/** 拦下，理由写明「已拦下」并含 needles 每一项，不含 forbidden 任何一项。 */
function deniedWith(needles: readonly string[], forbidden: readonly string[] = []): unknown {
  const reason: unknown = expect.toSatisfy(
    (text: string) => ["已拦下", ...needles].every((part) => text.includes(part)) && !forbidden.some((part) => text.includes(part)),
    `应含 ${needles.join("、")}，不应含 ${forbidden.join("、")}`,
  );
  return { action: "deny", reason };
}

const ALLOWED = { action: "allow", stdinBytes: null };

it("把绑定仓库、别名和 GH_REPO 交给参数判断：指向别处或认不出的命令拒绝，指向绑定仓库或别名放行", async () => {
  const env = { ORCA_BOARD_BOUND_REPO: BOUND, ORCA_BOARD_BOUND_REPO_ALIASES: ` ${OLD} ` };
  expect(await checkGhInvocation([...COMMENT, "-R", OTHER], stubDeps({}, env))).toEqual(deniedWith([OTHER, "不一致"]));
  expect(await checkGhInvocation(COMMENT, stubDeps({}, { ...env, GH_REPO: OTHER }))).toEqual(deniedWith([OTHER, "不一致"]));
  // 命令名的位置上可能是正文，不像命令名就不许原样打出来。
  expect(await checkGhInvocation(["my-custom-alias", "1", "-b", "hello"], stubDeps({}, env))).toEqual(deniedWith(["未识别的 gh 子命令", "不显示"], ["my-custom-alias"]));
  expect(await checkGhInvocation([...COMMENT, "-R", BOUND], stubDeps({}, env))).toEqual(ALLOWED);
  expect(await checkGhInvocation([...COMMENT, "-R", OLD], stubDeps({}, env))).toEqual(ALLOWED);
  expect(await checkGhInvocation(["api", `repos/${OLD}/pulls`], stubDeps({}, env))).toEqual(ALLOWED);
});

it("绑定仓库和别名由调用方直接传入、没设环境变量时一样算数", async () => {
  const direct = stubDeps({
    boundRepo: BOUND,
    boundRepoAliases: [OLD],
    checkCwdRemote: ({ boundRepo, boundRepoAliases }) =>
      Promise.resolve(`已拦下：核对了 ${boundRepo} 和 ${String(boundRepoAliases)}`),
  });
  expect(await checkGhInvocation([...COMMENT, "-R", OTHER], direct)).toEqual(deniedWith([OTHER, "不一致"]));
  expect(await checkGhInvocation([...COMMENT, "-R", BOUND], direct)).toEqual(ALLOWED);
  expect(await checkGhInvocation([...COMMENT, "-R", OLD], direct)).toEqual(ALLOWED);
  expect(await checkGhInvocation(["run", "rerun", "1"], direct)).toEqual(deniedWith([`核对了 ${BOUND} 和 ${OLD}`]));
});

it("只在设了绑定仓库、命令又依赖当前目录时核对远端，并把绑定仓库和别名带过去", async () => {
  const seen: unknown[] = [];
  const deps = (env: GuardDeps["env"]): GuardDeps =>
    stubDeps(
      {
        checkCwdRemote: ({ boundRepo, boundRepoAliases }) => {
          seen.push([boundRepo, boundRepoAliases]);
          return Promise.resolve("已拦下 gh 命令：远端不一致");
        },
      },
      env,
    );
  const bound = { ORCA_BOARD_BOUND_REPO: BOUND, ORCA_BOARD_BOUND_REPO_ALIASES: ` ${OLD} ` };
  const cwdCommands = [
    ["run", "rerun", "1"],
    ["run", "cancel", "1"],
    COMMENT,
    ["issue", "view", "1"],
    ["pr", "list"],
    ["api", "-X", "POST", "repos/:owner/:repo/actions/runs/1/rerun-failed-jobs"],
    ["api", "-X", "POST", "repos/{owner}/{repo}/actions/runs/1/rerun-failed-jobs"],
    ["api", "repos/{owner}/{repo}/pulls"],
  ];
  for (const args of cwdCommands) {
    expect(await checkGhInvocation(args, deps(bound)), args.join(" ")).toEqual(deniedWith(["远端不一致"]));
  }
  expect(seen).toEqual(cwdCommands.map(() => [BOUND, ` ${OLD} `]));

  for (const args of [
    ["--version"],
    ["--help"],
    ["auth", "status"],
    ["run", "rerun", "--help"],
    ["run", "rerun", "1", "-R", BOUND],
  ]) {
    expect(await checkGhInvocation(args, deps(bound)), args.join(" ")).toEqual(ALLOWED);
  }
  expect(await checkGhInvocation(["run", "rerun", "1"], deps({}))).toEqual(ALLOWED);
  expect(seen).toHaveLength(cwdCommands.length);
});

it("绑定配置写坏时一律拒绝：只设别名没设绑定仓库、别名或绑定仓库非法；空白别名算没设", async () => {
  const explicit = ["issue", "view", "1", "-R", BOUND];
  const elsewhere = ["issue", "view", "1", "-R", OTHER];
  for (const aliases of ["not-a-repo", OLD, ","]) {
    expect(await checkGhInvocation(elsewhere, stubDeps({}, { ORCA_BOARD_BOUND_REPO_ALIASES: aliases }))).toEqual(deniedWith(["未同时设置 ORCA_BOARD_BOUND_REPO"]));
  }
  expect(await checkGhInvocation(elsewhere, stubDeps({}, { ORCA_BOARD_BOUND_REPO_ALIASES: "   " }))).toEqual(ALLOWED);

  for (const args of [explicit, ["api", `repos/${BOUND}/pulls`], ["run", "rerun", "1"], ["auth", "status"]]) {
    const env = { ORCA_BOARD_BOUND_REPO: BOUND, ORCA_BOARD_BOUND_REPO_ALIASES: `${OLD},not-a-repo` };
    expect(await checkGhInvocation(args, stubDeps({}, env)), args.join(" ")).toEqual(deniedWith(["ORCA_BOARD_BOUND_REPO_ALIASES", "not-a-repo"]));
  }
  for (const args of [explicit, ["api", `repos/${BOUND}/pulls`], ["run", "rerun", "1"], COMMENT]) {
    expect(await checkGhInvocation(args, stubDeps({}, { ORCA_BOARD_BOUND_REPO: "not-a-repo" })), args.join(" ")).toEqual(deniedWith(["格式非法", "not-a-repo"]));
  }
});

it("两遍扫描任意一遍缺 gitleaks、报错时，发文字的命令拦下；不发文字的照常放行", async () => {
  for (const [mode, source] of [["default", "默认密钥规则"], ["private", "本机私人词规则"]] as const) {
    const failing = (outcome: Awaited<ReturnType<GuardDeps["runGitleaksStdin"]>>): GuardDeps =>
      stubDeps({ runGitleaksStdin: (req) => Promise.resolve(req.mode === mode ? outcome : { kind: "clean" }) });
    const missing = failing({ kind: "missing_binary" });
    const broken = failing({ kind: "error", message: "gitleaks timed out after 30s" });
    expect(await checkGhInvocation(COMMENT, missing)).toEqual(deniedWith(["未找到 gitleaks"]));
    expect(await checkGhInvocation(COMMENT, broken)).toEqual(deniedWith([`${source}扫描失败`, "timed out", "不能查就不发"]));
    expect(await checkGhInvocation(["issue", "view", "23"], missing)).toEqual(ALLOWED);
    expect(await checkGhInvocation(["pr", "list"], broken)).toEqual(ALLOWED);
  }
});

it("没设私人词配置、配置用不了时，发文字的命令拦下；不发文字的照常放行", async () => {
  const unset = stubDeps({}, { ORCA_BOARD_PRIVATE_GITLEAKS: undefined });
  const unusable = stubDeps({ checkPrivateConfigReadable: () => Promise.resolve("里面没有规则") });
  expect(await checkGhInvocation(COMMENT, unset)).toEqual(deniedWith(["缺本机私人词配置"]));
  expect(await checkGhInvocation(COMMENT, unusable)).toEqual(deniedWith(["缺本机私人词配置", "里面没有规则"]));
  expect(await checkGhInvocation(["pr", "list"], unset)).toEqual(ALLOWED);
  expect(await checkGhInvocation(["pr", "list"], unusable)).toEqual(ALLOWED);
});

it("引用文件、标准输入、--fill 的提交说明读不到时拦下", async () => {
  const fail = (): Promise<never> => Promise.reject(new Error("读不到"));
  // 文件名和系统报错的原文都可能带着不该露的内容，只写是哪个参数和错误码。
  const missing = Object.assign(new Error("ENOENT: no such file or directory, open '/fake/missing.md'"), { code: "ENOENT" });
  for (const [error, shown] of [[missing, "ENOENT"], [new Error("读不到 missing.md"), "读取出错"]] as const) {
    const deps = stubDeps({ readFileBytes: () => Promise.reject(error) });
    expect(await checkGhInvocation(["issue", "create", "--title", "t", "--body-file", "missing.md"], deps)).toEqual(
      deniedWith([`无法读取引用文件（--body-file，第 1 个；${shown}）`, "不能查就不发"], ["missing.md", "no such file"]),
    );
  }
  expect(await checkGhInvocation(["issue", "comment", "1", "-F", "-"], stubDeps({ readStdinBytes: fail }))).toEqual(deniedWith(["无法读取标准输入"]));
  expect(await checkGhInvocation(["pr", "create", "--fill"], stubDeps({ readGitFillMessages: fail }))).toEqual(deniedWith(["提交说明", "不能查就不发"]));
  expect(await checkGhInvocation(["pr", "create", "--fill"], stubDeps())).toEqual(deniedWith(["提交说明", "不能查就不发"]));
});

it("终端里交互发文字时不读标准输入，原样交给真 gh", async () => {
  const execCalls: unknown[] = [];
  const deps = stubDeps({
    execRealGh: (params) => {
      execCalls.push(params);
      return Promise.resolve({ exitCode: 0, signal: null });
    },
  });
  expect(await runGhWrapper(["issue", "create"], deps)).toBe(0);
  expect(execCalls).toEqual([{ binary: "/usr/bin/gh", args: ["issue", "create"], stdinBytes: null }]);
});

it("替身套替身超过上限时退 1、说明是递归，不调真 gh", async () => {
  let stderr = "";
  const code = await runGhWrapper(["issue", "view", "23"], stubDeps({}, { ORCA_BOARD_GH_DEPTH: "4" }), (text) => {
    stderr += text;
  });
  expect(code).toBe(1);
  expect(stderr).toContain("递归");
});
