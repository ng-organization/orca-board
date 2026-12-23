import { chmod, readFile, writeFile } from "node:fs/promises";
import { join, resolve } from "node:path";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { createGuardTempDir, removeGuardTempDir } from "../../testing/real-program-guard/guard-workspace.ts";
import {
  DEFAULT_VISIBILITY_TIMEOUT_MS,
  checkPrivateGitHubPushTarget,
  isVerifiedPrivateRepoResponse,
  parseGitHubRemoteRepo,
  type GhVisibilityRunner,
} from "./private-repo.ts";

const REMOTE = "git@github.com:Acme/Ops-Private.git";
const CANONICAL = "github.com/acme/ops-private";
const PRIVATE_ANSWER = {
  visibility: "PRIVATE",
  nameWithOwner: "Acme/Ops-Private",
  url: "https://github.com/Acme/Ops-Private",
};

let tempDir: string;
let ghPath: string;

beforeEach(async () => {
  tempDir = await createGuardTempDir("orca-private-repo-unit-");
  ghPath = join(tempDir, "gh");
  await writeFile(ghPath, "#!/bin/sh\nexit 0\n", "utf8");
  await chmod(ghPath, 0o755);
});

afterEach(async () => {
  await removeGuardTempDir(tempDir);
});

it.each([
  REMOTE,
  "ssh://git@github.com/Acme/Ops-Private.git",
  "https://github.com/Acme/Ops-Private.git",
  "https://github.com/Acme/Ops-Private",
])("认得出 GitHub 远端：%s", (url) => {
  expect(parseGitHubRemoteRepo(url)?.canonical).toBe(CANONICAL);
});

it.each([
  "",
  "acme/ops-private",
  "relative/bare.git",
  "/tmp/ops-private.git",
  "file:///tmp/ops-private.git",
  "http://github.com/acme/ops-private.git",
  "git@git.example.invalid:acme/ops-private.git",
  "ssh://git@git.example.invalid/acme/ops-private.git",
  "https://git.example.invalid/acme/ops-private.git",
  "https://github.com.example.invalid/acme/ops-private.git",
  "ssh://git@github.com:2222/acme/ops-private.git",
  "https://github.com:8443/acme/ops-private.git",
  "https://user@github.com/acme/ops-private.git",
  "git@github.com:acme/ops-private/extra.git",
  "https://github.com/acme/ops-private/extra",
  "https://github.com/acme/ops-private?x=1",
  "https://github.com/acme/ops-private#x",
])("不认的远端：%j", (url) => {
  expect(parseGitHubRemoteRepo(url)).toBeNull();
});

function verify(answer: string): ReturnType<typeof isVerifiedPrivateRepoResponse> {
  const target = parseGitHubRemoteRepo(REMOTE);
  if (target === null) throw new Error("样本远端应当认得出");
  return isVerifiedPrivateRepoResponse(answer, target);
}

it("回答里可见性、仓库名、网址都对得上才算私有，大小写不计较", () => {
  expect(verify(JSON.stringify(PRIVATE_ANSWER))).toEqual({ isPrivate: true, repo: CANONICAL });
});

interface WrongAnswer {
  readonly label: string;
  readonly change: Readonly<Record<string, string | undefined>>;
  readonly reason: string;
}

it.each<WrongAnswer>([
  { label: "公开", change: { visibility: "PUBLIC" }, reason: "仓库可见性为 PUBLIC" },
  { label: "内部", change: { visibility: "INTERNAL" }, reason: "仓库可见性为 INTERNAL" },
  { label: "可见性认不出", change: { visibility: "SECRET_TIER" }, reason: "gh 输出校验失败" },
  { label: "可见性大小写不对", change: { visibility: "private" }, reason: "gh 输出校验失败" },
  { label: "缺可见性", change: { visibility: undefined }, reason: "gh 输出校验失败" },
  { label: "缺仓库名", change: { nameWithOwner: undefined }, reason: "gh 输出校验失败" },
  { label: "缺网址", change: { url: undefined }, reason: "gh 输出校验失败" },
  { label: "只有仓库名对不上", change: { nameWithOwner: "Acme/Other" }, reason: "仓库名与推送目标不一致" },
  { label: "只有账号对不上", change: { nameWithOwner: "Other/Ops-Private" }, reason: "仓库名与推送目标不一致" },
  { label: "只有网址里的仓库对不上", change: { url: "https://github.com/Acme/Other" }, reason: "仓库地址或主机与推送目标不一致" },
  { label: "只有网址里的主机对不上", change: { url: "https://git.example.invalid/Acme/Ops-Private" }, reason: "仓库地址或主机与推送目标不一致" },
  { label: "网址认不出", change: { url: "not a url" }, reason: "仓库地址或主机与推送目标不一致" },
])("不算私有：$label", ({ change, reason }) => {
  const outcome = verify(JSON.stringify({ ...PRIVATE_ANSWER, ...change }));
  expect(outcome.isPrivate).toBe(false);
  expect(outcome).toHaveProperty("reason", expect.stringContaining(reason));
});

it.each(["", "<!DOCTYPE html>502</html>", "[]", "null"])("不算私有：回答不成样子 %j", (answer) => {
  const outcome = verify(answer);
  expect(outcome.isPrivate).toBe(false);
  expect(outcome).toHaveProperty("reason", expect.stringContaining("gh 输出校验失败"));
});

function answeringGh(answer = JSON.stringify(PRIVATE_ANSWER)) {
  return vi.fn<GhVisibilityRunner>(() => Promise.resolve({ ok: true, stdout: answer }));
}

function checkTarget(params: {
  readonly runGh: GhVisibilityRunner;
  readonly remoteUrl?: string;
  readonly guardEnv?: Readonly<Record<string, string | undefined>>;
  readonly gitEnv?: Readonly<Record<string, string | undefined>>;
}): ReturnType<typeof checkPrivateGitHubPushTarget> {
  return checkPrivateGitHubPushTarget({
    remoteUrl: params.remoteUrl ?? REMOTE,
    guardEnv: params.guardEnv ?? { ORCA_BOARD_REAL_GH: ghPath },
    gitEnv: params.gitEnv ?? {},
    selfGhScriptPaths: [],
    runGh: params.runGh,
  });
}

it("用写死的 gh 去问，主机固定 github.com、环境里的 GH_HOST 盖不掉，超时短于 12 秒", async () => {
  const runGh = answeringGh();
  expect(await checkTarget({ runGh, gitEnv: { HOME: tempDir, GH_HOST: "evil.example.invalid" } })).toEqual({
    isPrivate: true,
    repo: CANONICAL,
  });
  expect(runGh).toHaveBeenCalledOnce();
  expect(runGh.mock.calls[0]?.[0]).toMatchObject({
    ghBin: ghPath,
    args: ["repo", "view", CANONICAL, "--json", "visibility,nameWithOwner,url"],
    env: { HOME: tempDir, GH_HOST: "github.com", GH_PROMPT_DISABLED: "1" },
    timeoutMs: DEFAULT_VISIBILITY_TIMEOUT_MS,
  });
  expect(DEFAULT_VISIBILITY_TIMEOUT_MS).toBeLessThan(12_000);
});

it("没写死 gh（PATH 里有也不用）、写死的 gh 别人可写、远端不是 GitHub：不去问，一律不算私有", async () => {
  const runGh = answeringGh();
  const unset = await checkTarget({ runGh, guardEnv: { PATH: tempDir } });
  const otherHost = await checkTarget({ runGh, remoteUrl: "git@git.example.invalid:acme/ops-private.git" });
  const localPath = await checkTarget({ runGh, remoteUrl: "/tmp/ops-private.git" });
  await chmod(ghPath, 0o777);
  const untrusted = await checkTarget({ runGh });

  expect([unset, otherHost, localPath, untrusted].map((r) => r.isPrivate)).toEqual([false, false, false, false]);
  expect(runGh).not.toHaveBeenCalled();
});

it("gh 没问成、答的是公开：不算私有，原因带出来", async () => {
  expect(await checkTarget({ runGh: () => Promise.resolve({ ok: false, reason: "连不上网" }) })).toEqual({
    isPrivate: false,
    reason: "连不上网",
  });
  const runGh = answeringGh(JSON.stringify({ ...PRIVATE_ANSWER, visibility: "PUBLIC" }));
  expect(await checkTarget({ runGh })).toEqual({ isPrivate: false, reason: "仓库可见性为 PUBLIC" });
});

it("docs/push-guard.md 写了推往私有仓库的规矩和扫描范围", async () => {
  const doc = await readFile(resolve(import.meta.dirname, "../../../docs/push-guard.md"), "utf8");
  expect(doc).toMatch(/私有仓库/u);
  expect(doc).toMatch(/新增行|新加的行|新增的行|整份文件|整个文件/u);
});
