// 只拿主干去问也问不出来（断网、没权限、超时）：照旧查全部历史，告诉推的人 git 的真报错，不带网址里的登录名和口令。
//
// 远端是本机的 git http-backend，两种坏法：一开始就坏；先答到 git 报出 expected 'acknowledgments'，再问时才坏。
// 这几种情形 git 自己走不到钩子就失败，所以直接跑替身注入的 pre-push 钩子。登录名、口令、密钥、私人词、原话都是编的。
import { join, resolve } from "node:path";
import { afterEach, beforeEach, expect, it } from "vitest";
import { spawnCommand } from "../../testing/fixtures/guard-runner.ts";
import { plantConversations } from "../owner-quote/owner-quote-public-main-test-fixture.ts";
import { createGitPushFixture, type GitPushFixture } from "../git-push/git-push-test-fixture.ts";
import { PRIVATE_WORD, QUOTE_IN_MESSAGE, SECRET, ZERO_SHA, commitClean, commitLeaks, unnamedCommits } from "./remote-history-test-fixture.ts";
import {
  TRIGGERS,
  createManualTimeLimit,
  openHttpRemote,
  stopBackgroundUpkeep,
  type AskRepo,
  type Breakage,
  type HttpRemote,
  type ManualTimeLimit,
} from "./remote-history-ask-main-test-fixture.ts";

const PRE_PUSH_HOOK = resolve(import.meta.dirname, "..", "..", "git-push-hooks", "pre-push");

// 登录名、口令里都有 %40（@）：不管照抄、解码还是换一种写法打出来，编的那一截都会在。
const USER_MARK = "zq7login";
const PASSWORD_MARK = "zq7pass";
const USER = `${USER_MARK}%40corp`;
const LOGIN = [USER, `${PASSWORD_MARK}%40one`].join(":");
/** 口令里有换行（%0a）：git 会把整条网址连同口令原样写进报错。 */
const LOGIN_WITH_NEWLINE = [USER, `${PASSWORD_MARK}%40one%0atwo`].join(":");

let fx: GitPushFixture;
let repo: AskRepo;
let timeLimit: ManualTimeLimit;
let env: Record<string, string | undefined>;
let remote: HttpRemote | undefined;

beforeEach(async () => {
  fx = await createGitPushFixture();
  repo = { tool: { realGitPath: fx.realGitPath, env: fx.baseEnv }, dir: fx.localRepo, remote: fx.remoteRepo };
  timeLimit = await createManualTimeLimit(fx.tempDir);
  env = {
    ...fx.baseEnv,
    ...plantConversations({ tempDir: fx.tempDir, homeDir: join(fx.tempDir, "fake-home") }).env,
    ORCA_BOARD_NODE_BIN: timeLimit.nodeBin,
  };
  await stopBackgroundUpkeep(repo);
  await TRIGGERS[0].plant(repo);
});

afterEach(async () => {
  await remote?.close();
  remote = undefined;
  await fx.cleanup();
});

type RunResult = Awaited<ReturnType<typeof spawnCommand>>;

/** 远端照给的坏法坏掉，直接跑钩子推新分支 topic。 */
async function runHook(breakage: Breakage, when: "start" | "after-error", login: string): Promise<RunResult> {
  remote = await openHttpRemote(repo, { breakage, when, onSilent: timeLimit.expire });
  const url = remote.withLogin(login);
  await fx.gitLocal(["remote", "set-url", "origin", url]);
  const head = await fx.gitLocal(["rev-parse", "HEAD"]);
  return spawnCommand({
    bin: PRE_PUSH_HOOK,
    args: ["origin", url],
    cwd: repo.dir,
    env,
    stdin: `refs/heads/topic ${head} refs/heads/topic ${ZERO_SHA}\n`,
  });
}

/** 推的人看到的：说没说查全部历史、说没说真原因、有没有赖到共同历史上、漏没漏登录名和口令。 */
function describeNotice(res: RunResult, realCause: RegExp): unknown {
  const output = `${res.stderr}\n${res.stdout}`;
  return {
    fullScan: res.stderr.includes("全部历史"),
    saysRealCause: realCause.test(res.stderr),
    blamesHistory: /没有共同/u.test(output),
    leaked: [USER_MARK, PASSWORD_MARK].filter((mark) => output.includes(mark)),
  };
}

const HONEST = { fullScan: true, saysRealCause: true, blamesHistory: false, leaked: [] };

const FAILURES = [
  { label: "断网", breakage: "offline", realCause: /Failed to connect|Couldn't connect|Connection refused/u },
  { label: "没权限", breakage: "unauthorized", realCause: /Authentication failed/u },
  // 超时是检查自己掐断的，git 没有报错可抄：要明说超时，不能还是「可能是断网、没权限、超时」那串猜测。
  { label: "超时", breakage: "silent", realCause: /^(?!.*没权限).*(?:超时|时限)/mu },
] as const;

const WHEN = [
  { moment: "一开始就问不到", when: "start" },
  { moment: "先报了那句错、再问时才问不到", when: "after-error" },
] as const;

it.each(FAILURES.flatMap((failure) => WHEN.map((moment) => ({ ...failure, ...moment }))))(
  "第 3 条：$label（$moment）——照旧查全部历史、拦下旧提交，说的是真报错，不带登录名和口令",
  async ({ breakage, when, realCause }) => {
    const leaks = await commitLeaks(repo.tool, repo.dir, [SECRET, PRIVATE_WORD, QUOTE_IN_MESSAGE]);
    await fx.gitLocal(["push", "-q", "origin", "main"]);
    await commitClean(repo.tool, repo.dir);
    const res = await runHook(breakage, when, LOGIN);
    expect({ allowed: res.code === 0, unnamed: unnamedCommits(res, leaks), ...Object(describeNotice(res, realCause)) }, res.stderr).toEqual({
      allowed: false,
      unnamed: [],
      ...HONEST,
    });
  },
);

it.each([
  { label: "网址里只有登录名，git 报错会带上它", login: USER, realCause: /could not read Password/u },
  { label: "口令里有换行，git 报错会带上整条网址", login: LOGIN_WITH_NEWLINE, realCause: /newline|cannot be parsed/u },
])("第 3 条：$label——历史干净就放行，说真报错，登录名和口令洗掉", async ({ login, realCause }) => {
  await commitClean(repo.tool, repo.dir);
  const res = await runHook("unauthorized", "start", login);
  expect({ allowed: res.code === 0, ...Object(describeNotice(res, realCause)) }, res.stderr).toEqual({ allowed: true, ...HONEST });
});
