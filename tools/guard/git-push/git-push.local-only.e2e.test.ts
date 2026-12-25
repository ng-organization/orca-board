// #1875 验收预写：带「只许推本机」记号（ORCA_BOARD_PUSH_LOCAL_ONLY=1）的角色，推到本机路径以外一律拒。
// 约定：
//   - ORCA_BOARD_PUSH_LOCAL_ONLY="1" 开启「只许推本机」；未设置或空串 "" 视为没带记号，行为与今天一致。
//   - 开启时，本次推送真正要去的所有目标地址必须都能确认为本机路径；只要有一个在本机以外或无法识别，整次拒绝（排在前面的本机裸仓也不得写入任何引用）。
//   - 拦截报错须带「已拦下 git push」，写明为什么拒（本机路径限制）以及该交给谁推（负责人或工人）。
import { writeFile } from "node:fs/promises";
import { join } from "node:path";
import { afterEach, beforeEach, expect, it } from "vitest";
import {
  buildFakeGitHubToken,
  commitTestFile,
  runRealGit,
  writeExecutableScript,
} from "../../testing/fixtures/guard-runner.ts";
import {
  listRefs,
  refusalProblems,
  runGitCommand,
  type ShimRun,
} from "./git-push-shim-test-fixture.ts";
import { createGitPushFixture, type GitPushFixture } from "./git-push-test-fixture.ts";

const LOCAL_ONLY_ENV = "ORCA_BOARD_PUSH_LOCAL_ONLY";
const TEST_BRANCH = "feat/local-only";
const PUSH_REFSPEC = `HEAD:refs/heads/${TEST_BRANCH}`;
const OUTSIDE_HTTPS = "https://example.invalid/acme/repo.git";
const OUTSIDE_SCP = "git@example.invalid:acme/repo.git";
const OUTSIDE_SSH = "ssh://git@example.invalid/acme/repo.git";

const VERIFIER_LOCAL_ONLY_ENV = {
  [LOCAL_ONLY_ENV]: "1",
  ORCA_ROLE: "verifier",
  GIT_TERMINAL_PROMPT: "0",
} as const;

const REVIEWER_LOCAL_ONLY_ENV = {
  [LOCAL_ONLY_ENV]: "1",
  ORCA_ROLE: "reviewer",
  GIT_TERMINAL_PROMPT: "0",
} as const;

const PLAIN_LOCAL_ONLY_ENV = {
  [LOCAL_ONLY_ENV]: "1",
  GIT_TERMINAL_PROMPT: "0",
} as const;

let fx: GitPushFixture;
let cleanSha: string;

beforeEach(async () => {
  fx = await createGitPushFixture();
  await fx.gitLocal(["checkout", "-q", "-b", TEST_BRANCH]);
  cleanSha = await fx.commitFile("local-only.txt", "干净的待推改动\n", "clean local-only commit");
});

afterEach(async () => {
  await fx.cleanup();
});

async function createEmptyBareRepo(dirName: string): Promise<string> {
  const barePath = join(fx.tempDir, dirName);
  await runRealGit(
    fx.realGitPath,
    fx.tempDir,
    ["init", "--bare", "-q", "-b", "main", barePath],
    fx.baseEnv,
  );
  return barePath;
}

function readBareRef(barePath: string, ref = `refs/heads/${TEST_BRANCH}`): Promise<string> {
  return runRealGit(fx.realGitPath, barePath, ["rev-parse", ref], fx.baseEnv);
}

/**
 * 校验「只许推本机」拦截结果：非 0 退出、默认远端与所有附加本机空裸仓均零改动、
 * stderr 点明替身拦下、为什么拒（本机限制）以及该交给谁推（负责人或工人）。
 */
function localOnlyRefusalProblems(
  run: ShimRun,
  extraEmptyRepoRefs: readonly string[] = [],
): readonly string[] {
  const problems: string[] = [];
  if (run.code === 0) {
    problems.push("退出码是 0");
  }
  if (run.remoteChanged) {
    problems.push("默认远端裸仓库引用被改动");
  }
  if (extraEmptyRepoRefs.some((refs) => refs.length > 0)) {
    problems.push("附加本机空裸仓库被写入了引用");
  }
  if (!run.stderr.includes("已拦下 git push")) {
    problems.push(`未标明已拦下 git push：${run.stderr}`);
  }
  if (!run.stderr.includes("本机")) {
    problems.push(`未写明为什么拒（本机路径限制）：${run.stderr}`);
  }
  if (!/(?:负责人|工人)/u.test(run.stderr)) {
    problems.push(`未写明该交给谁推（负责人或工人）：${run.stderr}`);
  }
  return problems;
}

interface OutsidePushCase {
  readonly name: string;
  readonly env: Readonly<Record<string, string | undefined>>;
  readonly args: readonly string[] | (() => Promise<readonly string[]>);
  readonly prepare?: () => Promise<unknown>;
}

async function runOutsideCase(item: OutsidePushCase): Promise<readonly string[]> {
  await item.prepare?.();
  const resolvedArgs = typeof item.args === "function" ? await item.args() : item.args;
  const res = await runGitCommand(fx, resolvedArgs, { env: item.env });
  return localOnlyRefusalProblems(res);
}

// 永远成立：带 ORCA_BOARD_PUSH_LOCAL_ONLY=1 时，命令行直接指向本机以外地址的推送一律被替身拒绝，报错说明原因与交接角色。
it.each<OutsidePushCase>([
  {
    name: "HTTPS 地址直接写在位置参数上",
    env: VERIFIER_LOCAL_ONLY_ENV,
    args: ["push", OUTSIDE_HTTPS, PUSH_REFSPEC],
  },
  {
    name: "SCP 式 SSH 地址直接写在位置参数上",
    env: REVIEWER_LOCAL_ONLY_ENV,
    args: ["push", OUTSIDE_SCP, PUSH_REFSPEC],
  },
  {
    name: "ssh:// 地址写在 -- 分隔符后面",
    env: PLAIN_LOCAL_ONLY_ENV,
    args: ["push", "--", OUTSIDE_SSH, PUSH_REFSPEC],
  },
  {
    name: "--repo= 指向外面地址且未传位置远端",
    env: VERIFIER_LOCAL_ONLY_ENV,
    prepare: () => fx.gitLocal(["config", "push.default", "current"]),
    args: ["push", `--repo=${OUTSIDE_HTTPS}`],
  },
  {
    name: "git 别名展开后推向外面地址",
    env: VERIFIER_LOCAL_ONLY_ENV,
    prepare: () => fx.gitLocal(["config", "alias.ship", `push ${OUTSIDE_HTTPS} ${PUSH_REFSPEC}`]),
    args: ["ship"],
  },
])("带记号时，地址直接写在命令上（或别名展开）推向外面一律拒：$name", async (item) => {
  expect(await runOutsideCase(item)).toEqual([]);
});

// 永远成立：带 ORCA_BOARD_PUSH_LOCAL_ONLY=1 时，经远端配置、默认远端、pushInsteadOf 或 -C 指向本机以外地址的推送一律被拒。
it.each<OutsidePushCase>([
  {
    name: "指名远端的 remote.<name>.url 在外面",
    env: VERIFIER_LOCAL_ONLY_ENV,
    prepare: () => fx.gitLocal(["remote", "add", "outside", OUTSIDE_HTTPS]),
    args: ["push", "outside", PUSH_REFSPEC],
  },
  {
    name: "不写远端名，默认 origin 的 url 在外面",
    env: VERIFIER_LOCAL_ONLY_ENV,
    prepare: async () => {
      await fx.gitLocal(["config", "push.default", "current"]);
      await fx.gitLocal(["remote", "set-url", "origin", OUTSIDE_SCP]);
    },
    args: ["push"],
  },
  {
    name: "origin 在本机，但 branch.<name>.pushRemote 指向外面的远端",
    env: REVIEWER_LOCAL_ONLY_ENV,
    prepare: async () => {
      await fx.gitLocal(["config", "push.default", "current"]);
      await fx.gitLocal(["remote", "add", "outside", OUTSIDE_HTTPS]);
      await fx.gitLocal(["config", `branch.${TEST_BRANCH}.pushRemote`, "outside"]);
    },
    args: ["push"],
  },
  {
    name: "origin 配置写的是本机路径，但 url.<base>.pushInsteadOf 把推送目标改写到外面",
    env: VERIFIER_LOCAL_ONLY_ENV,
    prepare: () => fx.gitLocal(["config", `url.${OUTSIDE_HTTPS}.pushInsteadOf`, fx.remoteRepo]),
    args: ["push", "origin", PUSH_REFSPEC],
  },
  {
    name: "当前目录 origin 在本机，但全局 -C 切过去的目标仓库 origin 在外面",
    env: VERIFIER_LOCAL_ONLY_ENV,
    args: async () => {
      const otherRepo = join(fx.tempDir, "other-work-repo");
      await runRealGit(fx.realGitPath, fx.tempDir, ["clone", "-q", fx.remoteRepo, otherRepo], fx.baseEnv);
      await commitTestFile({
        realGitPath: fx.realGitPath,
        repoDir: otherRepo,
        env: fx.baseEnv,
        fileName: "other.txt",
        content: "另一仓的提交\n",
        message: "other repo commit",
      });
      await runRealGit(fx.realGitPath, otherRepo, ["remote", "set-url", "origin", OUTSIDE_HTTPS], fx.baseEnv);
      return ["-C", otherRepo, "push", "origin", PUSH_REFSPEC];
    },
  },
])("带记号时，远端设置把推送目标指到本机以外一律拒：$name", async (item) => {
  expect(await runOutsideCase(item)).toEqual([]);
});

// 永远成立：取代码的 url 在本机、但另设的 pushurl 在本机以外时，推送看的是实际推送地址而非取代码地址（防埋错：只看取的地址）。
it.each<{ readonly label: string; readonly pushUrl: string }>([
  { label: "HTTPS pushurl", pushUrl: OUTSIDE_HTTPS },
  { label: "SCP pushurl", pushUrl: OUTSIDE_SCP },
])("带记号时，origin 的 url 在本机但另设了 $label 指向外面一律拒（防只看取的地址）", async ({ pushUrl }) => {
  await fx.gitLocal(["config", "remote.origin.pushurl", pushUrl]);
  const res = await runGitCommand(fx, ["push", "origin", PUSH_REFSPEC], {
    env: VERIFIER_LOCAL_ONLY_ENV,
  });
  expect(localOnlyRefusalProblems(res)).toEqual([]);
});

// 永远成立：一个远端配了多个推送地址时，只要任一地址不在本机就整次拒推，排在前面的本机裸仓也不得被写入（防埋错：只看第一个地址 / 只看最后一个地址）。
it.each<{ readonly name: string; readonly key: string; readonly localFirst: boolean }>([
  {
    name: "多个 pushurl：本机空仓库排第一、外面地址排第二",
    key: "remote.origin.pushurl",
    localFirst: true,
  },
  {
    name: "多个 pushurl：外面地址排第一、本机空仓库排第二",
    key: "remote.origin.pushurl",
    localFirst: false,
  },
  {
    name: "未设 pushurl、多个 url：本机空仓库排第一、外面地址排第二",
    key: "remote.origin.url",
    localFirst: true,
  },
  {
    name: "未设 pushurl、多个 url：外面地址排第一、本机空仓库排第二",
    key: "remote.origin.url",
    localFirst: false,
  },
])("带记号时，多个推送地址里混有外面地址整次拒推且本机远端零改动：$name", async ({ key, localFirst }) => {
  const extraLocalBare = await createEmptyBareRepo("multi-target-local.git");
  const [firstUrl, secondUrl]: readonly [string, string] = localFirst
    ? [extraLocalBare, OUTSIDE_HTTPS]
    : [OUTSIDE_SCP, extraLocalBare];
  await fx.gitLocal(["config", "--replace-all", key, firstUrl]);
  await fx.gitLocal(["config", "--add", key, secondUrl]);

  const res = await runGitCommand(fx, ["push", "origin", PUSH_REFSPEC], {
    env: VERIFIER_LOCAL_ONLY_ENV,
  });
  const extraRefsAfter = await listRefs(fx, extraLocalBare);
  expect(localOnlyRefusalProblems(res, [extraRefsAfter])).toEqual([]);
});

// 永远成立：无法确认为本机路径的地址或查不出目标地址的推送，一律按 fail-closed 拒绝（防埋错：认不出来就放）。
it.each<OutsidePushCase>([
  {
    name: "git 远端辅助传输协议（transport::address，哪怕冒号后面是真本机路径）",
    env: PLAIN_LOCAL_ONLY_ENV,
    args: () => Promise.resolve(["push", `custom-helper::${fx.remoteRepo}`, PUSH_REFSPEC]),
  },
  {
    name: "未知协议头 URL（unknown-scheme://...）",
    env: VERIFIER_LOCAL_ONLY_ENV,
    args: ["push", "unknown-scheme://example.invalid/acme/repo.git", PUSH_REFSPEC],
  },
  {
    name: "不带账号名的裸 host:path SCP 远端写法",
    env: VERIFIER_LOCAL_ONLY_ENV,
    args: ["push", "example.invalid:acme/repo.git", PUSH_REFSPEC],
  },
  {
    name: "带非本机主机的 file:// 地址",
    env: VERIFIER_LOCAL_ONLY_ENV,
    args: ["push", "file://example.invalid/acme/repo.git", PUSH_REFSPEC],
  },
  {
    name: "仓库设置里不存在的远端名",
    env: PLAIN_LOCAL_ONLY_ENV,
    args: ["push", "no-such-configured-remote", PUSH_REFSPEC],
  },
  {
    name: "远端设置里的推送地址为空串",
    env: PLAIN_LOCAL_ONLY_ENV,
    prepare: () => fx.gitLocal(["config", "remote.origin.url", ""]),
    args: ["push", "origin", PUSH_REFSPEC],
  },
])("带记号时，认不出是什么推送地址的一律拒：$name", async (item) => {
  expect(await runOutsideCase(item)).toEqual([]);
});

// 永远成立：带 ORCA_BOARD_PUSH_LOCAL_ONLY=1 时，只要实际推送目标全部是本机路径（含空裸仓库），照常推上去。
it("带记号时推到本机空仓库照常成功：远端名、直接写绝对或相对路径、url 在外但 pushurl 在本机、多个本机空仓库都通", async () => {
  const bareByOrigin = await createEmptyBareRepo("empty-origin.git");
  await fx.gitLocal(["remote", "set-url", "origin", bareByOrigin]);
  const viaOrigin = await runGitCommand(fx, ["push", "origin", PUSH_REFSPEC], {
    env: VERIFIER_LOCAL_ONLY_ENV,
  });
  expect(viaOrigin.code, viaOrigin.stderr).toBe(0);
  expect(await readBareRef(bareByOrigin)).toBe(cleanSha);

  const bareByAbs = await createEmptyBareRepo("empty-abs.git");
  const viaAbs = await runGitCommand(fx, ["push", bareByAbs, PUSH_REFSPEC], {
    env: VERIFIER_LOCAL_ONLY_ENV,
  });
  expect(viaAbs.code, viaAbs.stderr).toBe(0);
  expect(await readBareRef(bareByAbs)).toBe(cleanSha);

  const bareByRel = await createEmptyBareRepo("empty-rel.git");
  const viaRel = await runGitCommand(fx, ["push", "../empty-rel.git", PUSH_REFSPEC], {
    env: REVIEWER_LOCAL_ONLY_ENV,
  });
  expect(viaRel.code, viaRel.stderr).toBe(0);
  expect(await readBareRef(bareByRel)).toBe(cleanSha);

  const bareByPushUrl = await createEmptyBareRepo("empty-pushurl.git");
  await fx.gitLocal(["remote", "set-url", "origin", OUTSIDE_HTTPS]);
  await fx.gitLocal(["config", "remote.origin.pushurl", bareByPushUrl]);
  const viaLocalPushUrl = await runGitCommand(fx, ["push", "origin", PUSH_REFSPEC], {
    env: VERIFIER_LOCAL_ONLY_ENV,
  });
  expect(viaLocalPushUrl.code, viaLocalPushUrl.stderr).toBe(0);
  expect(await readBareRef(bareByPushUrl)).toBe(cleanSha);

  const bareMultiA = await createEmptyBareRepo("empty-multi-a.git");
  const bareMultiB = await createEmptyBareRepo("empty-multi-b.git");
  await fx.gitLocal(["config", "--replace-all", "remote.origin.pushurl", bareMultiA]);
  await fx.gitLocal(["config", "--add", "remote.origin.pushurl", bareMultiB]);
  const viaMultiLocal = await runGitCommand(fx, ["push", "origin", PUSH_REFSPEC], {
    env: VERIFIER_LOCAL_ONLY_ENV,
  });
  expect(viaMultiLocal.code, viaMultiLocal.stderr).toBe(0);
  expect(await readBareRef(bareMultiA)).toBe(cleanSha);
  expect(await readBareRef(bareMultiB)).toBe(cleanSha);
});

// 永远成立：带记号推往本机空仓库放行后，现有的防泄露扫描与角色分支检查一道不少。
it("带记号推到本机空仓库时，现有的密钥检查与角色禁强推检查照样拦下", async () => {
  const emptyBare = await createEmptyBareRepo("empty-guarded.git");
  await fx.gitLocal(["remote", "set-url", "origin", emptyBare]);

  const forceRes = await runGitCommand(fx, ["push", "--force", "origin", PUSH_REFSPEC], {
    env: VERIFIER_LOCAL_ONLY_ENV,
  });
  expect(refusalProblems(forceRes, ["已拦下 git push", "不能强推"])).toEqual([]);
  expect(await listRefs(fx, emptyBare)).toBe("");

  const fakeToken = buildFakeGitHubToken();
  await fx.commitFile("leak.txt", `secret=${fakeToken}\n`, "commit with fake token");
  const leakRes = await runGitCommand(fx, ["push", "origin", PUSH_REFSPEC], {
    env: VERIFIER_LOCAL_ONLY_ENV,
  });
  expect(refusalProblems(leakRes, ["github-pat", "默认密钥规则"], [fakeToken])).toEqual([]);
  expect(await listRefs(fx, emptyBare)).toBe("");
});

// 永远成立：带记号只限制 push 的去向，取代码与看状态等非推送命令不受影响（即使当前仓库 origin 配在外面也照常看状态）。
it("带记号时取代码（fetch、pull、clone）和看状态（status、diff、log、rev-parse）不受影响", async () => {
  const writerClone = join(fx.tempDir, "upstream-writer");
  await runRealGit(fx.realGitPath, fx.tempDir, ["clone", "-q", fx.remoteRepo, writerClone], fx.baseEnv);
  const upstreamSha = await commitTestFile({
    realGitPath: fx.realGitPath,
    repoDir: writerClone,
    env: fx.baseEnv,
    fileName: "from-upstream.txt",
    content: "上游新提交\n",
    message: "upstream update",
  });
  await runRealGit(fx.realGitPath, writerClone, ["push", "-q", "origin", "main"], fx.baseEnv);

  const fetched = await runGitCommand(fx, ["fetch", "-q", "origin"], {
    env: VERIFIER_LOCAL_ONLY_ENV,
  });
  expect(fetched.code, fetched.stderr).toBe(0);
  expect(await fx.gitLocal(["rev-parse", "refs/remotes/origin/main"])).toBe(upstreamSha);

  await fx.gitLocal(["checkout", "-q", "main"]);
  const pulled = await runGitCommand(fx, ["pull", "-q", "--ff-only", "origin", "main"], {
    env: VERIFIER_LOCAL_ONLY_ENV,
  });
  expect(pulled.code, pulled.stderr).toBe(0);
  expect(await fx.gitLocal(["rev-parse", "HEAD"])).toBe(upstreamSha);

  const clonedDir = join(fx.tempDir, "verifier-cloned");
  const cloned = await runGitCommand(fx, ["clone", "-q", fx.remoteRepo, clonedDir], {
    cwd: fx.tempDir,
    env: VERIFIER_LOCAL_ONLY_ENV,
  });
  expect(cloned.code, cloned.stderr).toBe(0);
  expect(await runRealGit(fx.realGitPath, clonedDir, ["rev-parse", "HEAD"], fx.baseEnv)).toBe(upstreamSha);

  await fx.gitLocal(["remote", "set-url", "origin", OUTSIDE_HTTPS]);
  await writeFile(join(fx.localRepo, "README.md"), "本地未提交修改\n", "utf8");
  for (const [args, pattern] of [
    [["status", "--short"], /README\.md/u],
    [["diff"], /\+本地未提交修改/u],
    [["log", "-n", "1", "--oneline"], /upstream update/u],
    [["rev-parse", "HEAD"], new RegExp(`^${upstreamSha}$`, "u")],
  ] as const) {
    const res = await runGitCommand(fx, args, { env: VERIFIER_LOCAL_ONLY_ENV });
    expect(res.code, `git ${args.join(" ")}：${res.stderr}`).toBe(0);
    expect(res.stdout.trim()).toMatch(pattern);
  }
});

// 永远成立：未设置 ORCA_BOARD_PUSH_LOCAL_ONLY 或其值为空串时（人自己敲、负责人、工人），替身行为与今天一致。
it("没带记号时行为跟今天一样：本机推送与密钥拦截照旧，推外面地址也不会被当成只许推本机拦下", async () => {
  for (const [tag, who] of [
    ["person", {}],
    ["empty", { [LOCAL_ONLY_ENV]: "" }],
    ["worker", { ORCA_ROLE: "worker", ORCA_ROLE_BRANCH: TEST_BRANCH }],
  ] as const) {
    const branch = `feat/no-marker-${tag}`;
    const res = await runGitCommand(fx, ["push", "origin", `HEAD:refs/heads/${branch}`], { env: who });
    expect(res.code, `${tag}：${res.stderr}`).toBe(0);
    expect(await fx.remoteRef(`refs/heads/${branch}`)).toBe(cleanSha);
  }

  // 用拦截 push 子命令的包装真 git 验证：不连真网络，也能证明没带记号时替身会把外推放行到真 git。
  const interceptPushGit = join(fx.tempDir, "intercept-push-git");
  await writeExecutableScript(
    interceptPushGit,
    [
      "#!/usr/bin/env bash",
      'case " $* " in *" push "*) printf "FORWARDED_PUSH:%s\\n" "$*"; exit 0 ;; esac',
      `exec "${fx.realGitPath}" "$@"`,
      "",
    ].join("\n"),
  );
  for (const who of [
    {},
    { [LOCAL_ONLY_ENV]: "" },
    { ORCA_ROLE: "lead" },
    { ORCA_ROLE: "worker", ORCA_ROLE_BRANCH: TEST_BRANCH },
  ] as const) {
    const res = await runGitCommand(fx, ["push", OUTSIDE_HTTPS, PUSH_REFSPEC], {
      env: { ...who, ORCA_BOARD_REAL_GIT: interceptPushGit },
    });
    expect(res.code, res.stderr).toBe(0);
    expect(res.stdout).toContain("FORWARDED_PUSH:");
    expect(res.stdout).toContain(OUTSIDE_HTTPS);
    expect(res.stderr).not.toContain("已拦下");
  }

  const fakeToken = buildFakeGitHubToken();
  await fx.commitFile("person-leak.txt", `token=${fakeToken}\n`, "person leak");
  const leak = await runGitCommand(fx, ["push", "origin", PUSH_REFSPEC]);
  expect(refusalProblems(leak, ["github-pat"], [fakeToken])).toEqual([]);
});
