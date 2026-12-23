// 公开主干上已有的原话不算泄露：在测试进程里跑，测全怎么挑远端、什么算公开、缓存里留了什么。
// 夹具不联网：远端网址是编的，远端引用用 git update-ref 造。经真替身的代表在 outbound-github.owner-quote.acceptance.e2e.test.ts 里。
import { mkdirSync } from "node:fs";
import { join } from "node:path";
import { afterAll, beforeAll, expect, it } from "vitest";
import { cleanupGuardTempDirs } from "../../testing/real-program-guard/guard-workspace.ts";
import {
  CLEAN_LINES,
  EXPECTED_PUBLIC_MAIN_SELF_CHECK,
  GH_REPOS,
  N,
  Q,
  Q_THEN_N,
  Q_VARIANTS,
  ghSlug,
  httpsUrl,
  leaksInFiles,
  makeGhRepo,
  scpUrl,
  selfCheckPublicMainFixture,
  snapshotFiles,
  sshUrl,
  writtenFilesSince,
  type PlantedConversations,
  type RemoteSpec,
} from "../owner-quote/owner-quote-public-main-test-fixture.ts";
import { blocked, openPublicMainGuard, passed, type QuoteGuard } from "./outbound-quote-test-fixture.ts";

let guard: QuoteGuard<PlantedConversations>;

const ORIGIN_WITH_Q: RemoteSpec = { name: "origin", url: httpsUrl(GH_REPOS.httpsQ), mainHasQ: true };
const ORIGIN_WITHOUT_Q: RemoteSpec = { ...ORIGIN_WITH_Q, mainHasQ: false };

const REPOS = {
  solo: { remotes: [ORIGIN_WITH_Q] },
  multi: {
    remotes: [
      ORIGIN_WITH_Q,
      { name: "mirror", url: scpUrl(GH_REPOS.scpQ), mainHasQ: true },
      { name: "mirror2", url: sshUrl(GH_REPOS.sshUrlQ), mainHasQ: true },
      { name: "upstream", url: httpsUrl(GH_REPOS.otherClean), mainHasQ: false },
    ],
  },
  unpushed: { remotes: [ORIGIN_WITHOUT_Q], localMainHasQ: true },
  "branch-only": { remotes: [{ ...ORIGIN_WITHOUT_Q, extraBranchesWithQ: ["docs-draft"] }] },
} as const;

const repoDir = (name: string): string => join(guard.tempDir, name);
const createWithQ = (command: "issue" | "pr", target: string): readonly string[] =>
  [command, "create", "-R", ghSlug(target), "--title", "发版记录", "--body", `按要求：${Q}。`];

beforeAll(async () => {
  guard = await openPublicMainGuard();
  await Promise.all(Object.entries(REPOS).map(([name, spec]) => makeGhRepo(guard.git, repoDir(name), spec)));
  mkdirSync(repoDir("not-a-repo"));
});

afterAll(cleanupGuardTempDirs);

it("夹具自检：对话里挑出 Q、N 两句、判得对", () => {
  expect(selfCheckPublicMainFixture(guard.home.conversationFile)).toEqual(EXPECTED_PUBLIC_MAIN_SELF_CHECK);
});

it("只有 origin 时不带 -R：origin/main 上有的句子换列表符、反引号、标点都放行，正文和文件一样", async () => {
  const cwd = repoDir("solo");
  for (const { label, text } of Q_VARIANTS) {
    for (const command of ["issue", "pr"]) {
      const args = [command, "create", "--title", "发版记录", "--body", text];
      const res = await guard.check(args, { cwd });
      expect(res.outcome, `${command} ${label}：${res.stderr}`).toEqual(passed(args));
    }
  }
  const file = await guard.writeText("issue-body.md", [CLEAN_LINES[0], ...Q_VARIANTS.map((v) => v.text), CLEAN_LINES[1]].join("\n"));
  for (const args of [["issue", "edit", "5", "--body-file", file], ["issue", "comment", "7", "--body", `按要求：${Q}。`]]) {
    const res = await guard.check(args, { cwd });
    expect(res.outcome, res.stderr).toEqual(passed(args));
  }
});

it.each([
  { label: "https 写法的远端，main 有这句", command: "issue", target: GH_REPOS.httpsQ, isPublic: true },
  { label: "git@ 写法的远端，main 有这句", command: "pr", target: GH_REPOS.scpQ, isPublic: true },
  { label: "ssh:// 写法的远端，main 有这句", command: "issue", target: GH_REPOS.sshUrlQ, isPublic: true },
  { label: "有远端，但它的 main 没有这句", command: "issue", target: GH_REPOS.otherClean, isPublic: false },
  { label: "没有远端指向它", command: "issue", target: GH_REPOS.unknown, isPublic: false },
] as const)("几个远端里照 -R 挑：$command create，$label", async ({ command, target, isPublic }) => {
  const args = createWithQ(command, target);
  const res = await guard.check(args, { cwd: repoDir("multi") });
  expect(res.outcome, res.stderr).toEqual(isPublic ? passed(args) : blocked("原话"));
});

it.each([
  { label: "只在本地没推的提交里", repo: "unpushed" },
  { label: "只在远端的非 main 分支上", repo: "branch-only" },
  { label: "当前目录不是 git 仓库", repo: "not-a-repo" },
])("$label：照拦；同一条命令在 origin/main 有这句的仓库里放行", async ({ repo }) => {
  const args = createWithQ("issue", GH_REPOS.httpsQ);
  const here = await guard.check(args, { cwd: repoDir(repo) });
  expect(here.outcome, here.stderr).toEqual(blocked("原话"));
  const control = await guard.check(args, { cwd: repoDir("solo") });
  expect(control.outcome, control.stderr).toEqual(passed(args));
});

it.each([
  { label: "没进任何仓库的原话（中间夹着公开的短词组），工单评论", line: N, args: ["issue", "comment", "7"] },
  { label: "没进任何仓库的原话（中间夹着公开的短词组），PR 正文", line: N, args: ["pr", "create", "--title", "值班约定"], inline: true },
  { label: "一行里前半公开、后半没公开，工单正文", line: Q_THEN_N, args: ["issue", "create", "--title", "发版记录"] },
])("$label：照拦，点出是第 2 行", async ({ line, args, inline }) => {
  const text = [CLEAN_LINES[0], line, CLEAN_LINES[1]].join("\n");
  const body = inline === true ? ["--body", text] : ["--body-file", await guard.writeText("body.md", text)];
  const res = await guard.check([...args, ...body], { cwd: repoDir("solo") });
  expect(res.outcome, res.stderr).toEqual(blocked("原话"));
  expect(res.stderr.match(/第\s*\d+(?:\s*[-–~至到]\s*\d+)?\s*行/gu)).toEqual(["第 2 行"]);
});

it("新仓库、新缓存目录里扣掉公开段以后，写下的文件里没有原话、公开文件的文字和文件名、仓库路径", async () => {
  const cwd = repoDir("fresh");
  await makeGhRepo(guard.git, cwd, { remotes: [ORIGIN_WITH_Q] });
  const freshCache = join(guard.tempDir, "fresh-xdg-cache");
  mkdirSync(freshCache);
  const before = snapshotFiles(guard.tempDir);
  const args = createWithQ("issue", GH_REPOS.httpsQ);
  const res = await guard.check(args, { cwd, env: { XDG_CACHE_HOME: freshCache } });
  expect(res.outcome, res.stderr).toEqual(passed(args));
  const written = writtenFilesSince(guard.tempDir, before).filter((f) => f.rel !== "real-gh-calls.log");
  expect(written.map((f) => f.rel).filter((rel) => rel.endsWith("public-main.sqlite"))).toHaveLength(1);
  expect(leaksInFiles(written, [cwd, guard.home.conversationFile, guard.home.homeDir])).toEqual([]);
});
