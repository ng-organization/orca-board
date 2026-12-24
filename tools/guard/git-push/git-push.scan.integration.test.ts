// 要真 git、真 gitleaks，但不用起替身：在测试进程里直接调 pre-push 钩子用的取内容和扫描函数。
// 替身有没有接上它们，由同目录的 e2e 测试守。
import { mkdir, readFile, writeFile } from "node:fs/promises";
import { delimiter, join } from "node:path";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { extractPrePushFiles, type PrePushUpdate } from "@orca-board/leak-scan";
import { sanitizeGitEnv } from "@orca-board/outbound-args";
import {
  buildFakeGitHubToken,
  buildFakeStripeKey,
  createIsolatedToolBin,
  createWarningGitDir,
  writeExecutableScript,
} from "../../testing/fixtures/guard-runner.ts";
import { runPrePushLeakAndQuoteChecks } from "./git-push-exec.ts";
import {
  GIT_PUSH_SHIM_SCRIPT,
  createGitPushFixture,
  type GitPushFixture,
} from "./git-push-test-fixture.ts";

const ZERO_SHA = "0".repeat(40);
const PRIVATE_HOST = "fake-host-alpha-88";

let fx: GitPushFixture;

beforeEach(async () => {
  fx = await createGitPushFixture();
});

afterEach(async () => {
  await fx.cleanup();
});

function requireEnv(name: string): string {
  const value = fx.baseEnv[name];
  if (value === undefined) throw new Error(`夹具没给 ${name}`);
  return value;
}

/** 返回给用户看的拦截文字；放行是 null。 */
async function scanUpdates(
  updates: readonly PrePushUpdate[],
  bins: { readonly git?: string; readonly gitleaks?: string } = {},
): Promise<string | null> {
  const gitBin = bins.git ?? fx.realGitPath;
  const common = {
    updates,
    remoteName: "origin",
    remoteUrl: fx.remoteRepo,
    cwd: fx.localRepo,
  };
  const gitEnv = sanitizeGitEnv(fx.baseEnv, "guard");
  const extracted = await extractPrePushFiles({ ...common, gitBin, env: gitEnv });
  if (!extracted.ok) throw new Error(extracted.message);
  return runPrePushLeakAndQuoteChecks({
    ...common,
    files: extracted.files,
    realGitPath: gitBin,
    gitEnv,
    guardEnv: fx.baseEnv,
    homeDir: requireEnv("HOME"),
    gitleaksBin: bins.gitleaks ?? requireEnv("ORCA_BOARD_GITLEAKS_BIN"),
    privateConfigPath: requireEnv("ORCA_BOARD_PRIVATE_GITLEAKS"),
    selfGhScriptPaths: [],
  });
}

async function scanMain(bins?: Parameters<typeof scanUpdates>[1]): Promise<string | null> {
  const ref = "refs/heads/main";
  const localSha = await fx.gitLocal(["rev-parse", "HEAD"]);
  return scanUpdates([{ localRef: ref, localSha, remoteRef: ref, remoteSha: await fx.remoteRef() }], bins);
}

const newRef = (ref: string, localSha: string): PrePushUpdate =>
  ({ localRef: ref, localSha, remoteRef: ref, remoteSha: ZERO_SHA });

const scanNewRef = (ref: string, localSha: string): Promise<string | null> =>
  scanUpdates([newRef(ref, localSha)]);

const TOKEN = buildFakeGitHubToken();
const STRIPE_KEY = buildFakeStripeKey();

it.each([
  { name: "同一行带 gitleaks:allow 的密钥（#37）", content: `token=${TOKEN} # gitleaks:allow\n`, message: "allow", rule: "github-pat", raw: TOKEN },
  { name: "同一行带 gitleaks:allow 的私人词（#37）", content: `主机 ${PRIVATE_HOST} # gitleaks:allow\n`, message: "allow", rule: "fake-private-host", raw: PRIVATE_HOST },
  { name: "紧跟标点的密钥（#41）", content: `请检查 (${STRIPE_KEY}).\n`, message: "punct", rule: "stripe-access-token", raw: STRIPE_KEY },
  { name: "提交说明里的密钥（#41）", content: "文件本身干净\n", message: `提交说明误带 ${STRIPE_KEY}.`, rule: "stripe-access-token", raw: STRIPE_KEY },
])("拦下$name，点名规则且不回显原值", async ({ content, message, rule, raw }) => {
  await fx.commitFile("note.md", content, message);
  const failure = await scanMain();
  expect(failure).toContain(rule);
  expect(failure).toContain("已拦下 git push");
  expect(failure).not.toContain(raw);
});

it("仓库里的 .gitleaksignore 不起作用（#41）", async () => {
  const sha = await fx.commitFile("s.txt", `token=${TOKEN}\n`, "secret commit");
  await writeFile(join(fx.localRepo, ".gitleaksignore"), `${sha}:s.txt:github-pat:1\n`, "utf8");
  expect(await scanMain()).toContain("github-pat");
});

it("git 往 stderr 写警告，不能当成没有提交（#41）", async () => {
  await fx.commitFile("s.txt", `token=${TOKEN}\n`, "secret commit");
  const warningGit = await createWarningGitDir(join(fx.tempDir, "warn-git-bin"), fx.realGitPath);
  expect(await scanMain({ git: warningGit })).toContain("github-pat");
});

async function writeFakeGitleaks(line: string): Promise<string> {
  const path = join(fx.tempDir, "fake-gitleaks");
  await writeExecutableScript(path, `#!/bin/sh\n${line}\n`);
  return path;
}

it.each([
  { name: "默认规则那遍崩溃", line: "exit 1", reason: "默认密钥规则扫描失败" },
  { name: "退出码 2（查到命中）却没有报告", line: "exit 2", reason: "默认密钥规则扫描失败" },
  { name: "退出码 0 但没有报告", line: "exit 0", reason: "默认密钥规则扫描失败" },
  { name: "只有私人词那遍出错", line: 'case "$*" in *--config*) exit 1 ;; esac; echo "[]"', reason: "本机私人词规则扫描失败" },
])("gitleaks $name，不能查就不推", async ({ line, reason }) => {
  await fx.commitFile("ok.txt", "干净内容\n", "clean commit");
  const failure = await scanMain({ gitleaks: await writeFakeGitleaks(line) });
  expect(failure).toContain(reason);
  expect(failure).toContain("不能查就不推");
});

it("开扫前 gitleaks 不见了，不能查就不推", async () => {
  await fx.commitFile("ok.txt", "干净内容\n", "clean commit");
  expect(await scanMain({ gitleaks: join(fx.tempDir, "gone-gitleaks") })).toContain("未找到 gitleaks");
});

it("gitleaks 卡住超时，不能查就不推", async () => {
  await fx.commitFile("ok.txt", "干净内容\n", "clean commit");
  const started = join(fx.tempDir, "gitleaks-started");
  const gitleaks = await writeFakeGitleaks(`echo x >> "${started}"; exec /bin/sleep 20`);
  vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
  try {
    const scan = scanMain({ gitleaks });
    // 默认规则和私人词两遍都卡住以后，再把时间拨过上限。
    await vi.waitFor(async () => {
      expect(await readFile(started, "utf8")).toBe("x\nx\n");
    }, 4000);
    vi.advanceTimersByTime(60_000);
    const failure = await scan;
    expect(failure).toContain("timed out");
    expect(failure).toContain("不能查就不推");
  } finally {
    vi.useRealTimers();
  }
});

// 一条只扫一遍：连扫几遍在慢机器上贴着时限跑（#1700）。
it("分支名里夹在下划线中间的私人词要拦，且不回显名字", async () => {
  const branch = await scanNewRef(`refs/heads/feat-host_${PRIVATE_HOST}_prod`, await fx.remoteRef());
  expect(branch).toContain("fake-private-host");
  expect(branch).not.toContain(PRIVATE_HOST);
});

it("轻量标签名里的密钥要拦，且不回显名字", async () => {
  const tag = await scanNewRef(`refs/tags/rel-${TOKEN}`, await fx.remoteRef());
  expect(tag).toContain("github-pat");
  expect(tag).not.toContain(TOKEN);
});

it.each(["HEAD:s.txt", "HEAD^{tree}", "outer"])("标签直接指向文件或目录、套在另一个标签里，里面的密钥照样要拦：%s", async (object) => {
  const base = await fx.remoteRef();
  await fx.commitFile("s.txt", `token=${TOKEN}\n`, "secret commit");
  await fx.gitLocal(["-c", "user.name=T", "-c", "user.email=t@example.invalid", "tag", "-a", "inner", "-m", `token=${TOKEN}`, base]);
  await fx.gitLocal(["-c", "user.name=T", "-c", "user.email=t@example.invalid", "tag", "-a", "outer", "-m", "干净的外层", "inner"]);
  const failure = await scanNewRef("refs/tags/v1", await fx.gitLocal(["rev-parse", object]));
  expect(failure, object).toContain("github-pat");
  expect(failure, object).not.toContain(TOKEN);
});

it("一次推两个新分支，前一个干净，后一个里的密钥照样要拦", async () => {
  const clean = await fx.commitFile("ok.txt", "干净内容\n", "clean commit");
  const dirty = await fx.commitFile("s.txt", `token=${TOKEN}\n`, "secret commit");
  expect(
    await scanUpdates([newRef("refs/heads/feat/a", clean), newRef("refs/heads/feat/b", dirty)]),
  ).toContain("github-pat");
});

/** 远端 main 的历史里早有密钥，本地在它后面又有一个干净提交。 */
async function publishLegacySecret(): Promise<{ readonly legacySha: string; readonly cleanSha: string }> {
  const legacySha = await fx.commitFile("legacy.txt", `legacy=${TOKEN}\n`, "legacy remote commit");
  await fx.gitLocal(["push", "-q", "origin", "main"]);
  return { legacySha, cleanSha: await fx.commitFile("feature.txt", "新分支上的干净改动\n", "clean feature") };
}

it("新分支只查远端还没有的提交：远端已有的历史不重复拦", async () => {
  const { cleanSha } = await publishLegacySecret();
  expect(await scanNewRef("refs/heads/feat/clean-new", cleanSha)).toBeNull();
});

it("新分支只查远端还没有的提交：自带的问题照拦", async () => {
  await publishLegacySecret();
  const dirtySha = await fx.commitFile("dirty.txt", "包含 fake-private-codename-xyz99\n", "dirty feature");
  const dirty = await scanNewRef("refs/heads/feat/dirty-new", dirtySha);
  expect(dirty).toContain("fake-private-codename");
  expect(dirty).not.toContain("fake-private-codename-xyz99");
});

it("删分支不扫", async () => {
  const { legacySha } = await publishLegacySecret();
  expect(
    await scanUpdates([
      { localRef: "(delete)", localSha: ZERO_SHA, remoteRef: "refs/heads/main", remoteSha: legacySha },
    ]),
  ).toBeNull();
});

it("本机 PATH 里已有 git 替身时，测试的隔离环境仍指向真 git（#40）", async () => {
  const hostShimDir = join(fx.tempDir, "host-shim-bin");
  await mkdir(hostShimDir);
  await writeExecutableScript(
    join(hostShimDir, "git"),
    `#!/usr/bin/env bash\n# ${GIT_PUSH_SHIM_SCRIPT}\nexit 127\n`,
  );
  const isolated = await createIsolatedToolBin({
    dir: join(fx.tempDir, "isolated-from-polluted-host"),
    hostEnv: { PATH: [hostShimDir, process.env["PATH"] ?? ""].join(delimiter) },
    includeGit: true,
  });
  expect(isolated.realGitPath).toBe(fx.realGitPath);
});
