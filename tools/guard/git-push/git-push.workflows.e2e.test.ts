import { execFileSync } from "node:child_process";
import { mkdir, readFile, stat } from "node:fs/promises";
import type { IncomingMessage, ServerResponse } from "node:http";
import { createServer as createHttpsServer } from "node:https";
import { connect as netConnect, createServer as createNetServer } from "node:net";
import { join } from "node:path";
import { afterEach, beforeEach, expect, it, onTestFinished } from "vitest";
import { findRealGhBinary } from "../../check-outbound-github.ts";
import { writeFakeGitConfig } from "../../testing/fixtures/fake-git-home.ts";
import { buildFakeGitHubToken, runRealGit, writeExecutableScript } from "../../testing/fixtures/guard-runner.ts";
import {
  closeServer,
  createInstalledShimFixture,
  listenOnLoopback,
  refusalProblems,
  runGitCommand,
} from "./git-push-shim-test-fixture.ts";
import { createGitPushFixture, type GitPushFixture } from "./git-push-test-fixture.ts";

// 平常机器的样子：配了真 git，但没有夹具默认设的这两个隔离变量；HOME 仍是假的。
const ORDINARY_ENV = { GIT_CONFIG_GLOBAL: undefined, GIT_CONFIG_NOSYSTEM: undefined } as const;

let fx: GitPushFixture;

beforeEach(async () => {
  fx = await createGitPushFixture();
});

afterEach(async () => {
  await fx.cleanup();
});

const MOCK_GH_GRAPHQL_BODY = JSON.stringify({
  data: {
    repository: {
      id: "R1", name: "demo", owner: { login: "acme" },
      url: "https://github.com/acme/demo", sshUrl: "git@github.com:acme/demo.git",
      defaultBranchRef: { name: "main" }, viewerPermission: "READ",
      isPrivate: false, hasIssuesEnabled: true, isArchived: false, isEmpty: false,
      pullRequest: {
        number: 1, title: "PR 1", state: "OPEN",
        headRefName: "feat/pr1", headRepositoryOwner: { login: "acme" },
        headRepository: { name: "demo", owner: { login: "acme" } },
        headRef: { name: "feat/pr1" },
        isCrossRepository: false, maintainerCanModify: true,
      },
    },
  },
});

function handleMockGitHubRequest(bareRepoDir: string, req: IncomingMessage, res: ServerResponse): void {
  const reqUrl = req.url ?? "/";
  if (reqUrl.startsWith("/acme/demo.git/")) {
    const rel = reqUrl.slice("/acme/demo.git/".length).split("?")[0] ?? "";
    void readFile(join(bareRepoDir, rel)).then(
      (buf) => { res.statusCode = 200; res.end(buf); },
      (err: unknown) => { res.statusCode = 404; res.end(err instanceof Error ? err.message : "not found"); },
    );
    return;
  }
  req.resume();
  req.on("end", () => {
    res.setHeader("content-type", "application/json");
    res.end(MOCK_GH_GRAPHQL_BODY);
  });
}

async function startLocalGitHubMock(dir: string, bareRepoDir: string): Promise<{
  readonly certPath: string;
  readonly proxyUrl: string;
  readonly close: () => Promise<void>;
}> {
  const keyPath = join(dir, "mock-gh.key");
  const certPath = join(dir, "mock-gh.crt");
  execFileSync("/usr/bin/openssl", [
    "req", "-x509", "-newkey", "rsa:2048", "-nodes", "-days", "1",
    "-keyout", keyPath, "-out", certPath,
    "-subj", "/CN=api.github.com",
    "-addext", "subjectAltName=DNS:api.github.com,DNS:github.com",
  ], { stdio: "ignore" });
  const [key, cert] = await Promise.all([readFile(keyPath), readFile(certPath)]);
  const httpsServer = createHttpsServer({ key, cert }, (req, res) => {
    handleMockGitHubRequest(bareRepoDir, req, res);
  });
  const tlsPort = await listenOnLoopback(httpsServer);
  const proxyServer = createNetServer((sock) => {
    sock.on("error", () => undefined);
    sock.once("data", () => {
      sock.write("HTTP/1.1 200 Connection Established\r\n\r\n");
      const up = netConnect(tlsPort, "127.0.0.1");
      up.on("error", () => undefined);
      sock.pipe(up);
      up.pipe(sock);
    });
  });
  const proxyPort = await listenOnLoopback(proxyServer);
  return {
    certPath,
    proxyUrl: `http://127.0.0.1:${String(proxyPort)}`,
    close: async () => {
      await closeServer(proxyServer);
      await closeServer(httpsServer);
    },
  };
}

it("装好的替身排在 PATH 首位：真 gh 经替身执行 repo clone 与 pr checkout 成功", async () => {
  const realGh = await findRealGhBinary({ env: process.env });
  const installed = await createInstalledShimFixture(realGh ?? undefined);
  const { installer, homeDir, ghShim, localRepo, remoteRepo, realGitPath, baseEnv } = installed;
  onTestFinished(installer.cleanup);
  const git = (repo: string, args: readonly string[]): Promise<string> =>
    runRealGit(realGitPath, repo, args, baseEnv);
  const mockGh = await startLocalGitHubMock(installer.tempDir, remoteRepo);
  try {
    await git(localRepo, ["checkout", "-q", "-b", "feat/pr1"]);
    await installer.commitLocal("pr1.txt", "clean pr content\n", "pr 1 commit");
    await git(localRepo, ["push", "-q", "origin", "HEAD:refs/heads/feat/pr1", "HEAD:refs/pull/1/head"]);
    await git(remoteRepo, ["update-server-info"]);
    await writeFakeGitConfig(
      homeDir,
      `[user]\n  name = Test\n  email = test@example.invalid\n[http]\n  sslCAInfo = ${mockGh.certPath}\n`,
    );
    const ghConfigDir = join(homeDir, ".config", "gh");
    await mkdir(ghConfigDir, { recursive: true });
    const env = {
      GH_CONFIG_DIR: ghConfigDir,
      GH_TOKEN: "gho_offline_mock_token",
      HTTPS_PROXY: mockGh.proxyUrl,
      SSL_CERT_FILE: mockGh.certPath,
    };
    const cloneTarget = join(installer.tempDir, "gh-cloned");
    const clone = await runGitCommand(installed, ["repo", "clone", "acme/demo", cloneTarget], {
      bin: ghShim,
      cwd: installer.tempDir,
      env,
    });
    expect(clone.code, `gh repo clone 经替身失败：${clone.stderr}`).toBe(0);
    await expect(stat(join(cloneTarget, "README.md"))).resolves.toBeDefined();

    const checkout = await runGitCommand(installed, ["pr", "checkout", "1"], {
      bin: ghShim,
      cwd: cloneTarget,
      env,
    });
    expect(checkout.code, `gh pr checkout 经替身失败：${checkout.stderr}`).toBe(0);
    await expect(stat(join(cloneTarget, "pr1.txt"))).resolves.toBeDefined();
  } finally {
    await mockGh.close();
  }
});

interface DailyCase {
  readonly args: readonly string[];
  readonly env?: Readonly<Record<string, string>>;
  /** 证明命令真的原样跑到了（git 把进度写在 stderr）；没东西可看的不写，只比退出码。 */
  readonly shows?: { readonly stdout: RegExp } | { readonly stderr: RegExp };
}

it.each<{ readonly name: string; readonly cases: readonly DailyCase[] }>([
  {
    name: "status、diff --no-ext-diff、log --no-textconv、fetch（GIT_TERMINAL_PROMPT=0）",
    cases: [
      { args: ["status", "-sb"], shows: { stdout: /^## main\.\.\.origin\/main \[ahead 2\]$/mu } },
      { args: ["diff", "--no-ext-diff", "HEAD~1"], shows: { stdout: /^\+line2$/mu } },
      { args: ["log", "--no-textconv", "-1", "--oneline"], shows: { stdout: /second commit/u } },
      { args: ["fetch", "--prune", "origin"], env: { GIT_TERMINAL_PROMPT: "0" } },
    ],
  },
  {
    name: "commit --amend（GIT_EDITOR=:）、rebase -i（GIT_SEQUENCE_EDITOR=:）、switch、push -u",
    cases: [
      { args: ["commit", "--amend", "--allow-empty"], env: { EDITOR: "vim", GIT_EDITOR: ":" }, shows: { stdout: /second commit/u } },
      { args: ["rebase", "-i", "HEAD~2"], env: { EDITOR: "vim", GIT_SEQUENCE_EDITOR: ":" }, shows: { stderr: /Successfully rebased/u } },
      { args: ["switch", "-c", "feat/daily"], shows: { stderr: /'feat\/daily'/u } },
      { args: ["push", "-u", "origin", "feat/daily"], shows: { stdout: /feat\/daily/u } },
    ],
  },
])("日常命令经替身全通：$name", async ({ cases }) => {
  await writeFakeGitConfig(
    join(fx.tempDir, "fake-home"),
    "[user]\n  name = Test\n  email = test@example.invalid\n",
  );
  await fx.commitFile("a.txt", "line1\n", "first commit");
  await fx.commitFile("b.txt", "line2\n", "second commit");
  for (const { args, env, shows } of cases) {
    const res = await runGitCommand(fx, args, { env: { ...ORDINARY_ENV, ...env } });
    expect(res, `日常命令应成功：git ${args.join(" ")}\n${res.stderr}`).toMatchObject({
      code: 0,
      ...Object.fromEntries(Object.entries(shows ?? {}).map(([stream, text]) => [stream, expect.stringMatching(text)])),
    });
  }
});

it("带白名单 -c credential.helper 的推送照样扫描密钥", async () => {
  // 装好的环境一定配了真 gh；这里配一个临时目录下的，系统 gh 的凭据助手仍应放行。
  const pinnedGh = join(fx.tempDir, "gh");
  await writeExecutableScript(pinnedGh, "#!/bin/sh\nexit 0\n");
  const fakeToken = buildFakeGitHubToken();
  await fx.commitFile("sec.txt", `token=${fakeToken}\n`, "add secret");
  const res = await runGitCommand(fx, [
    "-c",
    "credential.helper=",
    "-c",
    'credential.helper=!"/usr/bin/gh" auth git-credential',
    "push",
    "origin",
    "main",
  ], { env: { ...ORDINARY_ENV, ORCA_BOARD_REAL_GH: pinnedGh } });
  expect(refusalProblems(res, ["github-pat"], [fakeToken])).toEqual([]);
});
