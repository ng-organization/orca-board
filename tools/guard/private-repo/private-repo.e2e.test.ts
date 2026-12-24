// 私有仓库分流接到真推送、真 gh 替身上的代表（决定第 106 条）；网址写法和可见性回答的枚举在 private-repo.test.ts。
import { mkdir } from "node:fs/promises";
import { delimiter, join } from "node:path";
import { afterEach, beforeEach, expect, it } from "vitest";
import { buildFakeGitHubToken, spawnCommand, writeExecutableScript } from "../../testing/fixtures/guard-runner.ts";
import { OUTBOUND_GH_SCRIPT } from "../outbound-github/outbound-gh-test-fixture.ts";
import { QUOTE, plantOwnerQuoteHome } from "../owner-quote/owner-quote-shim-test-fixture.ts";
import {
  PRIVATE_REPO,
  PRIVATE_SSH_URL,
  PRIVATE_URL,
  PRIVATE_WORD,
  PUBLIC_REPO,
  PUBLIC_URL,
  createPrivateRepoFixture,
  type PrivateRepoFixture,
  type RunResult,
} from "./private-repo-test-fixture.ts";

const PRIVATE_LINE = `巡检机器：${PRIVATE_WORD}\n`;
const PRIVATE_RULE = "规则 fake-private-codename（";
const PUSH_ORIGIN = ["push", "origin", "main"] as const;

let p: PrivateRepoFixture;

beforeEach(async () => {
  p = await createPrivateRepoFixture();
});

afterEach(async () => {
  await p.fx.cleanup();
});

async function expectPushed(res: RunResult, bare: string, sha: string): Promise<void> {
  expect(res.code, res.stderr).toBe(0);
  expect(await p.headOf(bare)).toBe(sha);
}

/** 拦下：退出码非 0、远端没变、点出规则，且不回显原值。 */
async function expectBlocked(
  res: RunResult,
  expected: { readonly bare: string; readonly head: string; readonly reason: string; readonly raw: string },
): Promise<void> {
  const text = `${res.stdout}${res.stderr}`;
  expect(res.code, text).not.toBe(0);
  expect(await p.headOf(expected.bare)).toBe(expected.head);
  expect(text).toContain(expected.reason);
  expect(text).not.toContain(expected.raw);
}

function visibilityQuery(repo: string): readonly string[] {
  return ["repo", "view", `github.com/${repo}`, "--json", "visibility,nameWithOwner,url"];
}

it("推往确认是私有的仓库：文件和提交说明带私人词都放行，按远端名推、直接写网址推、ssh:// 网址都一样", async () => {
  const byName = await p.fx.commitFile("ops.md", PRIVATE_LINE, `换机器\n\n今天换到 ${PRIVATE_WORD}`);
  await expectPushed(await p.push(PUSH_ORIGIN), p.privateBare, byName);

  const byUrl = await p.fx.commitFile("ops.md", `${PRIVATE_LINE}又换回 ${PRIVATE_WORD}\n`, "再换");
  await expectPushed(await p.push(["push", PRIVATE_URL, "main"]), p.privateBare, byUrl);

  await p.fx.gitLocal(["remote", "set-url", "origin", PRIVATE_SSH_URL]);
  const bySsh = await p.fx.commitFile("log.md", PRIVATE_LINE, "记一笔");
  await expectPushed(await p.push(PUSH_ORIGIN), p.privateBare, bySsh);
  expect(await p.ghCalls()).toEqual(Array(3).fill(visibilityQuery(PRIVATE_REPO)));
});

it("推往确认是私有的仓库：密钥和交办人原话照拦", async () => {
  const head = await p.headOf(p.privateBare);
  const token = buildFakeGitHubToken();
  await p.fx.commitFile("deploy.env", `TOKEN=${token}\n${PRIVATE_LINE}`, "部署配置");
  const secretPush = await p.push(PUSH_ORIGIN);
  await expectBlocked(secretPush, { bare: p.privateBare, head, reason: "规则 github-pat", raw: token });
  expect(secretPush.stderr).toContain("默认密钥规则");

  await p.fx.gitLocal(["reset", "-q", "--hard", head]);
  const homeDir = p.env["HOME"];
  if (homeDir === undefined) throw new Error("推送夹具没给 HOME");
  const home = plantOwnerQuoteHome({ tempDir: p.fx.tempDir, homeDir });
  await p.fx.commitFile("notes.md", `需求：${QUOTE.fileLine}\n${PRIVATE_LINE}`, "记需求");
  const quotePush = await p.push(PUSH_ORIGIN, { ...p.env, ...home.env });
  await expectBlocked(quotePush, { bare: p.privateBare, head, reason: "交办人原话", raw: QUOTE.fileLine });
});

/** 在远端现在的头上再提交一行私人词，返回「应当拦下」时要对上的几样。 */
async function commitPrivateLine(bare: string): Promise<Parameters<typeof expectBlocked>[1]> {
  const head = await p.headOf(bare);
  await p.fx.commitFile("ops.md", PRIVATE_LINE, "记巡检机器");
  return { bare, head, reason: PRIVATE_RULE, raw: PRIVATE_WORD };
}

// 下面几条拆开写，一条里串太多次真推送在慢机器上贴着时限跑（#1700）。
it("推往公开仓库照拦私人词，判的是这次推的远端、不是 origin；干净提交推得上去", async () => {
  const head = await p.fx.commitFile("ops.md", "例行记录\n", "例行记录");
  await expectPushed(await p.push(["push", "pub", "main"]), p.publicBare, head);

  const blocked = await commitPrivateLine(p.publicBare);
  const res = await p.push(["push", "pub", "main"]);
  await expectBlocked(res, blocked);
  expect(res.stderr).toContain("仓库可见性为 PUBLIC");
  expect(await p.ghCalls()).toEqual(Array(2).fill(visibilityQuery(PUBLIC_REPO)));
});

it("直接写公开仓库网址推也照拦私人词", async () => {
  const blocked = await commitPrivateLine(p.publicBare);
  const res = await p.push(["push", PUBLIC_URL, "main"]);
  await expectBlocked(res, blocked);
  expect(res.stderr).toContain("仓库可见性为 PUBLIC");
  expect(await p.ghCalls()).toEqual([visibilityQuery(PUBLIC_REPO)]);
});

it("origin 用 pushurl 换到公开仓库也照拦私人词", async () => {
  const blocked = await commitPrivateLine(p.publicBare);
  // 拉取网址还是私有仓库，真正推去的是公开仓库
  await p.fx.gitLocal(["config", "remote.origin.pushurl", PUBLIC_URL]);
  await expectBlocked(await p.push(PUSH_ORIGIN), blocked);
  expect(await p.ghCalls()).toEqual([visibilityQuery(PUBLIC_REPO)]);
});

it("查不清是不是私有（没有 gh）时照拦私人词；干净提交推得上去", async () => {
  const noGhEnv = { ...p.env, PATH: [p.fx.shimDir, p.fx.toolBinDir].join(delimiter), ORCA_BOARD_REAL_GH: undefined };
  const head = await p.fx.commitFile("ops.md", "例行记录\n", "例行记录");
  await expectPushed(await p.push(PUSH_ORIGIN, noGhEnv), p.privateBare, head);

  const blocked = await commitPrivateLine(p.privateBare);
  const noGh = await p.push(PUSH_ORIGIN, noGhEnv);
  await expectBlocked(noGh, blocked);
  expect(noGh.stderr).toContain("未设置可信的 ORCA_BOARD_REAL_GH");
});

it("查不清是不是私有（gh 失败）时照拦私人词", async () => {
  await p.breakGh();
  const blocked = await commitPrivateLine(p.privateBare);
  const ghFailed = await p.push(PUSH_ORIGIN);
  await expectBlocked(ghFailed, blocked);
  expect(ghFailed.stderr).toContain("gh 退出码 1");
});

it("查不清是不是私有（远端不是 GitHub）时照拦私人词", async () => {
  await p.breakGh();
  const blocked = await commitPrivateLine(p.privateBare);
  await p.fx.gitLocal(["remote", "set-url", "origin", p.privateBare]);
  const notGitHub = await p.push(PUSH_ORIGIN);
  await expectBlocked(notGitHub, blocked);
  expect(notGitHub.stderr).toContain("推送目标不是受支持的 github.com 远端");
});

it("gh 替身不分流：往私有仓库发带私人词的评论照拦、真 gh 零调用；干净评论原样交给真 gh", async () => {
  const shimDir = join(p.fx.tempDir, "gh-shim-bin");
  await mkdir(shimDir);
  const ghShim = join(shimDir, "gh");
  const env = { ...p.env, PATH: [shimDir, p.fakeGhDir, p.fx.toolBinDir].join(delimiter) };
  await writeExecutableScript(
    ghShim,
    `#!/bin/bash\nexec env ORCA_BOARD_GH_SHIM="$0" "${process.execPath}" "${OUTBOUND_GH_SCRIPT}" "$@"\n`,
  );
  const comment = (...args: readonly string[]): Promise<RunResult> =>
    spawnCommand({ bin: ghShim, args: ["issue", "comment", "5", ...args], cwd: p.fx.localRepo, env });
  const commentCalls = async (): Promise<string[][]> => (await p.ghCalls()).filter((call) => call[0] === "issue");

  for (const repoArgs of [["-R", PRIVATE_REPO], []]) {
    const res = await comment(...repoArgs, "--body", PRIVATE_LINE);
    expect(res.code, res.stderr).not.toBe(0);
    expect(res.stderr).toContain(PRIVATE_RULE);
    expect(res.stderr).not.toContain(PRIVATE_WORD);
  }
  expect(await commentCalls()).toEqual([]);

  const clean = await comment("-R", PRIVATE_REPO, "--body", "例行记录已更新");
  expect(clean.code, clean.stderr).toBe(0);
  expect(await commentCalls()).toEqual([["issue", "comment", "5", "-R", PRIVATE_REPO, "--body", "例行记录已更新"]]);
});
