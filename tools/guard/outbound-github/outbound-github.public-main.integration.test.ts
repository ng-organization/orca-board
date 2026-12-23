// 公开主干上已有的原话不算泄露：在测试进程里直接调检查函数，测全怎么挑远端、什么算公开、缓存里留了什么。
// 夹具不联网：远端网址是编的，远端引用用 git update-ref 造。经真替身的代表在 outbound-github.owner-quote.acceptance.e2e.test.ts 里。
import { mkdirSync } from "node:fs";
import { join } from "node:path";
import { afterAll, beforeAll, expect, it } from "vitest";
import { cleanupGuardTempDirs } from "../../testing/fixtures/guard-workspace.ts";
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
import { ALLOWED, denied, openPublicMainGuard, type QuoteGuard } from "./outbound-quote-test-fixture.ts";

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
const issueWithQ = (target: string): readonly string[] => ["issue", "create", "-R", ghSlug(target), "--title", "发版记录", "--body", `按要求：${Q}。`];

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
    const res = await guard.check(["issue", "create", "--title", "发版记录", "--body", text], { cwd });
    expect(res.outcome, `${label}：${res.output}`).toEqual(ALLOWED);
  }
  const file = await guard.writeText("issue-body.md", [CLEAN_LINES[0], ...Q_VARIANTS.map((v) => v.text), CLEAN_LINES[1]].join("\n"));
  const res = await guard.check(["issue", "edit", "5", "--body-file", file], { cwd });
  expect(res.outcome, res.output).toEqual(ALLOWED);
});

it.each([
  { label: "https 写法的远端，main 有这句", target: GH_REPOS.httpsQ, outcome: ALLOWED },
  { label: "git@ 写法的远端，main 有这句", target: GH_REPOS.scpQ, outcome: ALLOWED },
  { label: "ssh:// 写法的远端，main 有这句", target: GH_REPOS.sshUrlQ, outcome: ALLOWED },
  { label: "有远端，但它的 main 没有这句", target: GH_REPOS.otherClean, outcome: denied("原话") },
  { label: "没有远端指向它", target: GH_REPOS.unknown, outcome: denied("原话") },
])("几个远端里照 -R 挑：$label", async ({ target, outcome }) => {
  const res = await guard.check(issueWithQ(target), { cwd: repoDir("multi") });
  expect(res.outcome, res.output).toEqual(outcome);
});

it.each([
  { label: "只在本地没推的提交里", repo: "unpushed" },
  { label: "只在远端的非 main 分支上", repo: "branch-only" },
  { label: "当前目录不是 git 仓库", repo: "not-a-repo" },
])("$label：照拦；同一条命令在 origin/main 有这句的仓库里放行", async ({ repo }) => {
  const args = issueWithQ(GH_REPOS.httpsQ);
  const here = await guard.check(args, { cwd: repoDir(repo) });
  expect(here.outcome, here.output).toEqual(denied("原话"));
  const control = await guard.check(args, { cwd: repoDir("solo") });
  expect(control.outcome, control.output).toEqual(ALLOWED);
});

it.each([
  { label: "没进任何仓库的原话（中间夹着公开的短词组）", line: N },
  { label: "一行里前半公开、后半没公开", line: Q_THEN_N },
])("$label：照拦，点出是第 2 行", async ({ line }) => {
  const file = await guard.writeText("body.md", [CLEAN_LINES[0], line, CLEAN_LINES[1]].join("\n"));
  const res = await guard.check(["issue", "comment", "7", "--body-file", file], { cwd: repoDir("solo") });
  expect(res.outcome, res.output).toEqual(denied("原话"));
  expect(res.output.match(/第\s*\d+(?:\s*[-–~至到]\s*\d+)?\s*行/gu)).toEqual(["第 2 行"]);
});

it("新仓库、新缓存目录里扣掉公开段以后，写下的文件里没有原话、公开文件的文字和文件名、仓库路径", async () => {
  const cwd = repoDir("fresh");
  await makeGhRepo(guard.git, cwd, { remotes: [ORIGIN_WITH_Q] });
  const freshCache = join(guard.tempDir, "fresh-xdg-cache");
  mkdirSync(freshCache);
  const before = snapshotFiles(guard.tempDir);
  const res = await guard.check(issueWithQ(GH_REPOS.httpsQ), { cwd, env: { XDG_CACHE_HOME: freshCache } });
  expect(res.outcome, res.output).toEqual(ALLOWED);
  const written = writtenFilesSince(guard.tempDir, before);
  expect(written.map((f) => f.rel).filter((rel) => rel.endsWith("public-main.sqlite"))).toHaveLength(1);
  expect(leaksInFiles(written, [cwd, guard.home.conversationFile, guard.home.homeDir])).toEqual([]);
});
